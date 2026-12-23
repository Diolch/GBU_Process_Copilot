// 演示数据
//
// 两条硬约束：
//   1. 只在 demo 环境执行。正式库绝不允许灌演示数据——这类事故不会报错，
//      只会让真实数据里混进一批虚构学号，事后无法区分。
//   2. 只在库为空时执行。已有用户时直接跳过，避免二次启动把数据冲掉或重复。
//
// 所有账号共用同一个初始密码。must_change 由 rules.security.force_password_change 决定：
// 演示阶段不强制改密（博士 2026-12-14），正式上线前可以打开。

import { hashPassword } from './passwords.mjs';
import { toPublicPayload } from '../modules/publications.mjs';
import { toUtcIso } from '../modules/school-time.mjs';
import { nowIso } from './db.mjs';

export const DEMO_PASSWORD = process.env.SEED_PASSWORD || 'GBU@2026';

/** 距今 n 天后的北京时间日期串（YYYY-MM-DD）。 */
function dayAfter(days) {
  const d = new Date(Date.now() + days * 86_400_000 + 8 * 3_600_000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

// 账号三类：admin（管理员）、teacher（老师，九位工号）、student（学生，八位学号）。
// 老师自带审核：张老师一级审核（reviewer）、李老师学工审核（office）——对应「老师自带审核功能」。
// 学生添加年级/性别，供名册导入格式（姓名/学号/年级/班级/性别）对齐演示。
const PEOPLE = [
  {
    no: '202400001', name: '管理员', roleType: 'admin', roles: ['admin'],
    email: 'admin@gbu.edu.cn', wechat: 'gbu_admin', note: '工作日 9:00–17:30；账号与名册问题找他'
  },
  {
    no: '202400002', name: '张老师', roleType: 'teacher', roles: ['reviewer'],
    email: 'zhang@ gbu.edu.cn'.replace(' ', ''), wechat: 'zhang_gbu', note: '工作日 14:00–17:00 回复；一级审核'
  },
  {
    no: '202400003', name: '李老师', roleType: 'teacher', roles: ['reviewer', 'office'],
    email: 'li@gbu.edu.cn', wechat: 'li_gbu', note: '学工办，工作日 9:00–12:00；学工审核'
  },
  // 他名下已有一场发布的活动（见下方 seed），所以同时具备负责人身份
  { no: '20240004', name: '陈知远', roleType: 'student', roles: ['student', 'owner'], className: '数学 1 班', grade: '2024级', gender: '男' },
  { no: '20240005', name: '林秋白', roleType: 'student', roles: ['student'], className: '数学 1 班', grade: '2024级', gender: '女' },
  { no: '20240006', name: '周予安', roleType: 'student', roles: ['student'], className: '数学 2 班', grade: '2024级', gender: '男' },
  { no: '20240007', name: '许照', roleType: 'student', roles: ['student'], className: '物理 1 班', grade: '2024级', gender: '男' },
  { no: '20240008', name: '邓意', roleType: 'student', roles: ['student'], className: '物理 1 班', grade: '2024级', gender: '女' },
  { no: '20240009', name: '沈砚清', roleType: 'student', roles: ['student'], className: '化学 1 班', grade: '2024级', gender: '女' },
  { no: '20240010', name: '顾行舟', roleType: 'student', roles: ['student'], className: '化学 1 班', grade: '2024级', gender: '男' }
];

export function seedDemo(db, { password = DEMO_PASSWORD } = {}) {
  const existing = db.one('SELECT COUNT(*) AS n FROM users').n;
  if (existing > 0) {
    return { seeded: false, reason: '库中已有用户，跳过演示数据' };
  }

  return db.tx(() => {
    const at = nowIso();
    const hash = hashPassword(password);
    const idByName = new Map();

    for (const p of PEOPLE) {
      const r = db.run(
        `INSERT INTO users(student_no, name, class_name, password_hash, must_change,
                           role_type, grade, gender,
                           work_email, work_wechat, contact_note, created_at)
         VALUES(?,?,?,?,0,?,?,?,?,?,?,?)`,
        p.no, p.name, p.className ?? null, hash,
        p.roleType ?? 'student', p.grade ?? null, p.gender ?? null,
        p.email ?? null, p.wechat ?? null, p.note ?? null, at
      );
      const id = Number(r.lastInsertRowid);
      idByName.set(p.name, id);
      for (const role of p.roles) {
        db.run('INSERT INTO user_roles(user_id, role, granted_at) VALUES(?,?,?)', id, role, at);
      }
    }

    const ownerId = idByName.get('陈知远');
    const reviewerId = idByName.get('张老师');
    const officeId = idByName.get('李老师');

    // 一场已经发布、正在招募的活动，供「活动 → 报名 → 我的报名」链路演示
    const startLocal = `${dayAfter(5)}T09:00`;
    const endLocal = `${dayAfter(5)}T12:00`;
    const payload = {
      title: '校园绿化带除草与养护',
      category: 'campus_labor',
      contact_phone: '13800000000',
      background: '东侧绿化带杂草过高，影响通行视线，也压住了新栽的灌木。',
      content: '分三组清理 A/B/C 三段，清除杂草与枯枝，清运至垃圾集中点，最后统一浇水。',
      process: '08:45 集合签到 → 09:00 分组作业 → 11:30 回收工具、签退 → 11:45 解散。',
      start_at: startLocal,
      end_at: endLocal,
      place: 'B205',
      place_note: '东门进，三楼左转，从消防通道下到绿化带',
      guide_teacher_id: reviewerId,
      participant_capacity: 20,
      posts: [
        { name: '现场引导', duties: '引导参与者到达作业区、维持秩序、清点人数', requirements: null, capacity: 2, preset_minutes: 180, work_start: '08:45', work_end: '11:45' },
        { name: '物资搬运', duties: '搬运与清点除草工具、编织袋，结束后归位', requirements: '能搬运 10 公斤左右物品', capacity: 1, preset_minutes: 240, work_start: '08:30', work_end: '12:00' }
      ],
      materials: '手套 30 副、编织袋 50 个，预算约 200 元',
      safety: '避开车辆通行时段；作业区内设一名安全员；备急救包。',
      outcomes: '完成三段绿化带清理，形成作业前后对比照片与记录。'
    };

    const app = db.run(
      `INSERT INTO applications(owner_id, title, category_code, current_stage, version, created_at, updated_at)
       VALUES(?,?,?, 'approved', 3, ?, ?)`,
      ownerId, payload.title, payload.category, at, at
    );
    const applicationId = Number(app.lastInsertRowid);

    const ver = db.run(
      `INSERT INTO application_versions(application_id, version, payload, submitted_by, submitted_at)
       VALUES(?, 1, ?, ?, ?)`,
      applicationId, JSON.stringify(payload), ownerId, at
    );
    const versionId = Number(ver.lastInsertRowid);

    db.run("INSERT INTO review_steps(application_id, stage, version_id, reviewer_id, status, decided_at) VALUES(?, 'first', ?, ?, 'passed', ?)",
      applicationId, versionId, reviewerId, at);
    db.run("INSERT INTO review_steps(application_id, stage, version_id, reviewer_id, status, decided_at) VALUES(?, 'office', ?, ?, 'passed', ?)",
      applicationId, versionId, officeId, at);

    const startUtc = toUtcIso(startLocal);
    const endUtc = toUtcIso(endLocal);
    const act = db.run(
      `INSERT INTO activities(application_id, owner_id, title, category_code, content, place, place_key, place_note,
                              start_at, end_at, participant_capacity, status, version)
       VALUES(?,?,?,?,?,?,?,?,?,?,?, 'published', 1)`,
      applicationId, ownerId, payload.title, payload.category, payload.content, payload.place, 'b205', payload.place_note,
      startUtc, endUtc, payload.participant_capacity
    );
    const activityId = Number(act.lastInsertRowid);

    for (const p of payload.posts) {
      db.run(
        `INSERT INTO posts(activity_id, name, duties, requirements, capacity, work_start, work_end, preset_minutes)
         VALUES(?,?,?,?,?,?,?,?)`,
        activityId, p.name, p.duties, p.requirements, p.capacity, p.work_start, p.work_end, p.preset_minutes
      );
    }

    const snapshot = toPublicPayload(payload);
    snapshot.start_at = startUtc;
    snapshot.end_at = endUtc;
    db.run(
      `INSERT INTO publications(activity_id, version, approved_version_id, public_payload, published_by, published_at)
       VALUES(?, 1, ?, ?, ?, ?)`,
      activityId, versionId, JSON.stringify(snapshot), ownerId, at
    );
    db.run(
      "UPDATE applications SET current_stage = 'published', version = version + 1, updated_at = ? WHERE id = ?",
      at, applicationId
    );

    // 两条工作人员报名，供演示「资格核对 → 生成预览 → 公布」。
    // 故意都不核对资格：进「我的负责」第一眼就该看到该做的事，而不是一份已经算好的名单。
    const postIds = db.all('SELECT id, name FROM posts WHERE activity_id = ? ORDER BY id', activityId);
    const enrolDemo = (studentName, firstIdx, secondIdx, minutesAgo) => {
      const sid = idByName.get(studentName);
      if (!sid || postIds.length === 0) return;
      db.run(
        `INSERT INTO enrollments(activity_id, student_id, kind, first_post_id, second_post_id,
                                 eligibility, status, submitted_at, effective_at, version)
         VALUES(?,?, 'worker', ?, ?, 'pending', 'pending', ?, ?, 1)`,
        activityId, sid,
        postIds[firstIdx]?.id ?? null,
        secondIdx === null ? null : (postIds[secondIdx]?.id ?? null),
        at, new Date(Date.parse(at) - minutesAgo * 60_000).toISOString()
      );
    };
    enrolDemo('林秋白', 0, 1, 30);
    enrolDemo('周予安', 0, null, 10);

    return {
      seeded: true,
      activityId,
      accounts: PEOPLE.map((p) => ({ studentNo: p.no, name: p.name, roles: p.roles })),
      password
    };
  });
}

// ── 签到测试活动 ──────────────────────────────────────────────────────
// 一场签到窗口正在进行、且已录取学生的活动，供「现场签到/签退」功能演示。
// 与 seedDemo 分开：seedDemo 只在库为空时执行一次，而线上沙箱数据库是持久复用的，
// 第二次部署起 seedDemo 就跳过了，签到测试活动若放在里面会永远不出现。
// 所以这里做成「幂等确保」——每次 demo 环境启动都调用：删掉旧的、按当前时间重建，
// 让签到/签退窗口始终覆盖「启动之后的一小段时间」，保证任何时刻部署都能立即演示。

const CHECKIN_TITLE = '【签到测试】现场签到演示';
const CHECKIN_STUDENTS = [
  { name: '林秋白', kind: 'worker' },
  { name: '许照', kind: 'worker' },
  { name: '邓意', kind: 'participant' }
];

/** 清理旧签到测试活动及其关联数据，返回被清理的活动 id（无则 null）。 */
function clearCheckinDemo(db) {
  const old = db.one('SELECT id FROM activities WHERE title = ?', CHECKIN_TITLE);
  if (!old) return null;
  db.run('DELETE FROM attendance_events WHERE activity_id = ?', old.id);
  db.run('DELETE FROM enrollments WHERE activity_id = ?', old.id);
  db.run("DELETE FROM audit_log WHERE action LIKE 'checkin.%' AND target_id = ?", old.id);
  db.run('DELETE FROM activities WHERE id = ?', old.id);
  db.run('DELETE FROM applications WHERE title = ?', CHECKIN_TITLE);
  return old.id;
}

/** 幂等创建签到测试活动：开始 = 现在 - 40 分钟，结束 = 现在 + 30 分钟。 */
export function ensureCheckinDemo(db) {
  const owner = db.one("SELECT id FROM users WHERE student_no = '20240004'");
  if (!owner) return { ok: false, reason: '找不到负责人账号 20240004' };

  const at = nowIso();
  try {
    db.tx(() => clearCheckinDemo(db));
  } catch (err) {
    if (err.errcode !== 787) throw err; // SQLITE_CONSTRAINT_FOREIGNKEY
    return { ok: false, reason: '旧签到演示活动仍有关联记录，已保留，不重建签到窗口' };
  }

  const ckStartUtc = new Date(Date.now() - 40 * 60 * 1000).toISOString();
  const ckEndUtc = new Date(Date.now() + 30 * 60 * 1000).toISOString();

  const ckApp = db.run(
    `INSERT INTO applications(owner_id, title, current_stage, version, created_at, updated_at)
     VALUES(?, ?, 'published', 1, ?, ?)`,
    owner.id, CHECKIN_TITLE, at, at
  );
  const ckActivityId = Number(db.run(
    `INSERT INTO activities(application_id, owner_id, title, content, place, place_key, place_note,
                            start_at, end_at, participant_capacity, status, version)
     VALUES(?, ?, ?, '用于测试扫码签到与签退流程。', 'B205', 'b205-checkin', null,
            ?, ?, 20, 'published', 1)`,
    Number(ckApp.lastInsertRowid), owner.id, CHECKIN_TITLE, ckStartUtc, ckEndUtc
  ).lastInsertRowid);

  for (const s of CHECKIN_STUDENTS) {
    const u = db.one('SELECT id FROM users WHERE name = ?', s.name);
    if (!u) continue;
    db.run(
      `INSERT INTO enrollments(activity_id, student_id, kind, eligibility, status, submitted_at, effective_at, version)
       VALUES(?, ?, ?, 'ok', 'admitted', ?, ?, 1)`,
      ckActivityId, u.id, s.kind, at, at
    );
  }

  return { ok: true, activityId: ckActivityId };
}
