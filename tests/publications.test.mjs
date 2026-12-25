// 活动发布与发布后管理测试
// 重点：该锁的锁住（发布后内容不能直接改）、该留的留出（场地时间窄通道）、
//       取消的后果如实发生（作废录取 + 站内消息）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../core/db.mjs';
import { ensureRules } from '../modules/rules-default.mjs';
import {
  publishActivity, adjustSchedule, publicView, groupLinkFor, setActivityStatus,
  setGroupLink, normalizePlace, toPublicPayload, approvedVersion, conflictReport,
  scheduleHistory, requestAdjustmentHelp
} from '../modules/publications.mjs';
import { startRevision, submitRevision, cancelRevision } from '../modules/applications.mjs';
import { toUtcIso } from '../modules/school-time.mjs';

const AT = '2026-12-11T00:00:00.000Z';
const HOUR = 3600_000;

/** 生成「距今 n 小时」的北京时间串，供取消时限与调整时间使用。 */
function localIn(hours) {
  const d = new Date(Date.now() + hours * HOUR + 8 * HOUR);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

function makePayload(over = {}) {
  const start = over.start_at ?? localIn(72);
  const end = over.end_at ?? localIn(75);
  return {
    title: '校园绿化带除草与养护',
    category: null,
    contact_phone: '13800000000',
    background: '绿化带杂草过高，影响通行与观感。',
    content: '分三组清理 A/B/C 三段的杂草并清运。',
    process: '08:45 集合签到 → 09:00 分组作业 → 11:30 签退 → 11:45 解散。',
    start_at: start,
    end_at: end,
    place: 'B205',
    place_note: '东门进，三楼左转',
    guide_teacher_id: 5,
    participant_capacity: 30,
    posts: [
      { name: '现场引导', duties: '引导参与者、维持秩序', requirements: null, capacity: 2, preset_minutes: 180, work_start: '08:45', work_end: '11:45' },
      { name: '物资搬运', duties: '搬运与清点除草工具', requirements: '能搬 10kg', capacity: 1, preset_minutes: 240, work_start: '08:30', work_end: '12:00' }
    ],
    materials: '手套 30 副、编织袋 50 个，预算 200 元',
    safety: '避开车辆通行时段，设一名安全员。',
    outcomes: '完成三段绿化带清理，形成作业记录。',
    ...over
  };
}

function makeApproved(db, payload = makePayload(), stage = 'approved') {
  db.run(
    "INSERT INTO applications(id, owner_id, title, current_stage, version, created_at, updated_at) VALUES(1,1,'绿化养护',?,3,?,?)",
    stage, AT, AT
  );
  db.run(
    'INSERT INTO application_versions(id, application_id, version, payload, submitted_by, submitted_at) VALUES(1,1,1,?,1,?)',
    JSON.stringify(payload), AT
  );
  db.run("INSERT INTO review_steps(application_id, stage, version_id, reviewer_id, status) VALUES(1,'first',1,2,'passed')");
  db.run("INSERT INTO review_steps(application_id, stage, version_id, reviewer_id, status) VALUES(1,'office',1,NULL,'passed')");
}

function setup(payload, stage) {
  const db = openDb(':memory:');
  ensureRules(db, AT);
  const u = (id, no, name) => db.run(
    'INSERT INTO users(id, student_no, name, password_hash, created_at) VALUES(?,?,?,?,?)', id, no, name, 'x', AT);
  u(1, '20240001', '负责人');
  u(2, '20240002', '一级审核老师');
  u(3, '20240003', '学工老师');
  u(4, '20240004', '管理员');
  u(5, '20240005', '指导老师');
  u(6, '20240006', '学生甲');
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(1,'student',?)", AT);
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(2,'reviewer',?)", AT);
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(3,'office',?)", AT);
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(4,'admin',?)", AT);
  makeApproved(db, payload, stage);
  db.run("UPDATE users SET role_type = 'teacher' WHERE id IN (2,3,5)");
  return db;
}

const owner = { id: 1, name: '负责人' };
const office = { id: 3, name: '学工老师' };

/** 模拟「两级审核都通过」：把最新 pending 的关置 passed，再补一条学工 passed。 */
function passAll(db, applicationId) {
  const step = db.one(
    "SELECT * FROM review_steps WHERE application_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1", applicationId);
  db.run("UPDATE review_steps SET status = 'passed', decided_at = ? WHERE id = ?", AT, step.id);
  db.run(
    "INSERT INTO review_steps(application_id, stage, version_id, reviewer_id, status) VALUES(?, 'office', ?, NULL, 'passed')",
    applicationId, step.version_id
  );
  db.run("UPDATE applications SET current_stage = 'approved', version = version + 1 WHERE id = ?", applicationId);
}

test('只有全部审核通过的申请才能发布', () => {
  const db = setup(undefined, 'office');
  assert.throws(() => publishActivity(db, owner, { applicationId: 1 }),
    /学工审核中.*只有审核通过或符合免审条件才能发布/s);
  db.close();
});

test('已终止的申请不能发布', () => {
  const db = setup(undefined, 'terminated');
  assert.throws(() => publishActivity(db, owner, { applicationId: 1 }), /已终止/);
  db.close();
});

test('发布成功：活动行、岗位、快照、申请状态一并落库', () => {
  const db = setup();
  const r = publishActivity(db, owner, { applicationId: 1 });
  const act = db.one('SELECT * FROM activities WHERE id = ?', r.activityId);
  assert.equal(act.status, 'published');
  assert.equal(act.place, 'B205');
  assert.equal(act.place_note, '东门进，三楼左转');
  assert.equal(act.guide_teacher_id, 5, '指导老师必须写进活动行');
  assert.ok(act.place_key);
  assert.equal(db.all('SELECT * FROM posts WHERE activity_id = ?', r.activityId).length, 2);
  assert.equal(db.one('SELECT current_stage FROM applications WHERE id = 1').current_stage, 'published');
  db.close();
});

test('时间按北京时间解析并统一存 UTC', () => {
  const db = setup(makePayload({ start_at: '2026-12-20T09:00', end_at: '2026-12-20T12:00' }));
  const r = publishActivity(db, owner, { applicationId: 1 });
  const act = db.one('SELECT start_at, end_at FROM activities WHERE id = ?', r.activityId);
  assert.equal(act.start_at, '2026-12-20T01:00:00.000Z');
  assert.equal(act.end_at, '2026-12-20T04:00:00.000Z');
  db.close();
});

test('公开快照不含联系电话与预算', () => {
  const db = setup();
  const r = publishActivity(db, owner, { applicationId: 1 });
  const body = JSON.parse(db.one('SELECT public_payload FROM publications WHERE activity_id = ?', r.activityId).public_payload);
  assert.equal(body.contact_phone, undefined);
  assert.equal(body.materials, undefined);
  assert.equal(body.guide_teacher_id, undefined, '指导老师的系统 id 不进公开快照');
  assert.ok(body.safety);
  const view = publicView(db, r.activityId);
  const text = JSON.stringify(view);
  assert.equal(text.includes('13800000000'), false);
  assert.equal(text.includes('预算 200'), false);
  assert.equal(view.placeNote, '东门进，三楼左转', '场地注释学生可见');
  assert.equal(view.ownerName, '负责人', '活动详情显示负责人姓名');
  db.close();
});

test('岗位缺劳动时不能发布，且指出是哪个岗位', () => {
  const db = setup(makePayload({
    posts: [
      { name: '现场引导', duties: '引导', capacity: 2, preset_minutes: 180 },
      { name: '物资搬运', duties: '搬东西', capacity: 1, preset_minutes: null }
    ]
  }));
  assert.throws(() => publishActivity(db, owner, { applicationId: 1 }), /物资搬运/);
  db.close();
});

test('同场地时间重叠时发布放行，但给出冲突报告', () => {
  const db = setup(makePayload({ start_at: '2026-12-20T09:00', end_at: '2026-12-20T12:00' }));
  publishActivity(db, owner, { applicationId: 1 });

  db.run("INSERT INTO applications(id, owner_id, title, current_stage, version, created_at, updated_at) VALUES(2,1,'第二场','approved',3,?,?)", AT, AT);
  db.run('INSERT INTO application_versions(id, application_id, version, payload, submitted_by, submitted_at) VALUES(2,2,1,?,1,?)',
    JSON.stringify(makePayload({ title: '第二场活动', place: 'B205', start_at: '2026-12-20T10:00', end_at: '2026-12-20T11:00' })), AT);
  db.run("INSERT INTO review_steps(application_id, stage, version_id, reviewer_id, status) VALUES(2,'office',2,NULL,'passed')");

  const r = publishActivity(db, owner, { applicationId: 2 });
  assert.ok(r.activityId);
  assert.equal(r.conflicts.length, 1, '应报出一场冲突');
  assert.ok(r.warnings.some((w) => w.includes('冲突报告')));
  db.close();
});

test('冲突报告含对方负责人与联系方式，供审核员协调', () => {
  const db = setup(makePayload({ start_at: '2026-12-20T09:00', end_at: '2026-12-20T12:00' }));
  publishActivity(db, owner, { applicationId: 1 });
  const rep = conflictReport(db, { place: 'B205', startAt: '2026-12-20T10:00', endAt: '2026-12-20T11:00' });
  assert.equal(rep.conflicts.length, 1);
  assert.equal(rep.conflicts[0].ownerName, '负责人');
  assert.equal(rep.conflicts[0].ownerPhone, '13800000000');
  assert.equal(rep.conflicts[0].guideTeacherName, '指导老师');
  assert.ok(rep.note.includes('需分别联系'));
  db.close();
});

test('场地写法有空白与全角差异时仍判为同一场地', () => {
  assert.equal(normalizePlace('B205'), normalizePlace(' B 2 0 5 '));
  assert.equal(normalizePlace('Ｂ２０５'), normalizePlace('B205'), '全角编号视为同一个');
  const db = setup(makePayload({ start_at: '2026-12-20T09:00', end_at: '2026-12-20T12:00' }));
  publishActivity(db, owner, { applicationId: 1 });
  db.run("INSERT INTO applications(id, owner_id, title, current_stage, version, created_at, updated_at) VALUES(2,1,'第二场','approved',3,?,?)", AT, AT);
  db.run('INSERT INTO application_versions(id, application_id, version, payload, submitted_by, submitted_at) VALUES(2,2,1,?,1,?)',
    JSON.stringify(makePayload({ title: '第二场', place: 'B - 205', start_at: '2026-12-20T10:00', end_at: '2026-12-20T11:00' })), AT);
  db.run("INSERT INTO review_steps(application_id, stage, version_id, reviewer_id, status) VALUES(2,'office',2,NULL,'passed')");
  const r = publishActivity(db, owner, { applicationId: 2 });
  assert.equal(r.conflicts.length, 1);
  db.close();
});

test('场地格式未确认时不校验格式，只要求非空', () => {
  const db = setup(makePayload({ place: '校外·市图书馆报告厅' }));
  const r = publishActivity(db, owner, { applicationId: 1 });
  assert.ok(r.activityId, '校外地点也必须能发布');
  db.close();
});

test('已发布的活动不能重复发布（内容已锁定）', () => {
  const db = setup();
  publishActivity(db, owner, { applicationId: 1 });
  assert.throws(() => publishActivity(db, owner, { applicationId: 1 }), /内容已锁定/);
  db.close();
});

test('非负责人且非管理员不能发布', () => {
  const db = setup();
  assert.throws(() => publishActivity(db, office, { applicationId: 1 }), /只有申请人本人可以发布/);
  db.close();
});

test('未设置群入口可以发布，但必须给出提示', () => {
  const db = setup();
  const r = publishActivity(db, owner, { applicationId: 1 });
  assert.equal(r.warnings.filter((w) => w.includes('群入口')).length, 2);
  db.close();
});

test('群入口链接必须带 http 协议，防注入', () => {
  const db = setup();
  assert.throws(() => publishActivity(db, owner, {
    applicationId: 1, groupLinks: { participant: { url: 'javascript:alert(1)' } }
  }), /必须以 http/);
  db.close();
});

test('群入口只在录取后可见，且按身份分别下发', () => {
  const db = setup();
  const r = publishActivity(db, owner, {
    applicationId: 1,
    groupLinks: { participant: { url: 'https://example.com/p' }, worker: { url: 'https://example.com/w' } }
  });
  assert.equal(groupLinkFor(db, r.activityId, null), null);
  assert.equal(groupLinkFor(db, r.activityId, 'participant').url, 'https://example.com/p');
  assert.equal(groupLinkFor(db, r.activityId, 'worker').url, 'https://example.com/w');
  db.close();
});

test('发布后可以补设群入口（不算内容修改）', () => {
  const db = setup();
  const r = publishActivity(db, owner, { applicationId: 1 });
  setGroupLink(db, owner, { activityId: r.activityId, kind: 'participant', url: 'https://example.com/p' });
  assert.equal(groupLinkFor(db, r.activityId, 'participant').url, 'https://example.com/p');
  db.close();
});

// ── 修改流程 ────────────────────────────────────────────────────────────

test('发起修改：申请转「修改中」，已发布活动暂停展示', () => {
  const db = setup();
  const r = publishActivity(db, owner, { applicationId: 1 });
  const rev = startRevision(db, owner, { applicationId: 1, expectedVersion: 4 });
  assert.equal(rev.stage, 'revising');
  assert.equal(rev.activitySuspended, true);
  assert.equal(db.one('SELECT status FROM activities WHERE id = ?', r.activityId).status, 'suspended',
    '未通过审核的版本不能处于已发布状态');
  db.close();
});

test('提交修改稿：从第一关重新审，一级审核人沿用上次那位', () => {
  const db = setup();
  publishActivity(db, owner, { applicationId: 1 });
  startRevision(db, owner, { applicationId: 1, expectedVersion: 4 });
  const sub = submitRevision(db, owner, { applicationId: 1, payload: makePayload({ background: '改过的背景' }), expectedVersion: 5 });
  assert.equal(sub.stage, 'first');
  assert.equal(sub.version, 2);
  const step = db.one("SELECT * FROM review_steps WHERE application_id=1 AND status='pending'");
  assert.equal(step.stage, 'first');
  assert.equal(step.reviewer_id, 2);
  db.close();
});

test('修改后重新发布：内容替换，发布版本递增，绑定新通过的方案版本', () => {
  const db = setup();
  const r1 = publishActivity(db, owner, { applicationId: 1 });
  startRevision(db, owner, { applicationId: 1, expectedVersion: 4 });
  submitRevision(db, owner, { applicationId: 1, payload: makePayload({ background: '改过的背景' }), expectedVersion: 5 });
  passAll(db, 1);

  const r2 = publishActivity(db, owner, { applicationId: 1 });
  assert.equal(r2.republished, true);
  assert.equal(r2.publicationVersion, 2);
  assert.equal(r2.activityId, r1.activityId, '还是同一个活动，不新建');
  assert.equal(publicView(db, r1.activityId).background, '改过的背景');
  const latest = db.one('SELECT * FROM publications WHERE activity_id = ? ORDER BY version DESC LIMIT 1', r1.activityId);
  const newVersion = db.one('SELECT id FROM application_versions WHERE application_id=1 AND version=2');
  assert.equal(latest.approved_version_id, newVersion.id, '发布必须绑定新通过的版本');
  assert.equal(db.one('SELECT status FROM activities WHERE id = ?', r1.activityId).status, 'published');
  db.close();
});

test('修改后重新发布且时间地点变化：只告知新安排，不标状态', () => {
  const db = setup(makePayload({ start_at: localIn(72), end_at: localIn(75) }));
  const r1 = publishActivity(db, owner, { applicationId: 1 });
  db.run("INSERT INTO enrollments(activity_id, student_id, kind, status, submitted_at, effective_at) VALUES(?,6,'participant','admitted','t','t')", r1.activityId);

  startRevision(db, owner, { applicationId: 1, expectedVersion: 4 });
  submitRevision(db, owner, {
    applicationId: 1,
    payload: makePayload({ place: 'B301', place_note: '改到三楼', start_at: localIn(96), end_at: localIn(99) }),
    expectedVersion: 5
  });
  passAll(db, 1);
  const r2 = publishActivity(db, owner, { applicationId: 1 });

  assert.equal(r2.notifiedStudents, 1);
  const msg = db.one("SELECT * FROM messages WHERE recipient_id = 6 AND event_key LIKE 'activity.republish%'");
  assert.ok(msg.body.includes('B301'), '必须告知新地点');
  assert.ok(msg.body.includes('改到三楼'));
  assert.equal(msg.body.includes('修改中'), false, '不给学生标状态');
  assert.equal(msg.title.includes('修改'), false);
  db.close();
});

test('修改后重新发布但时间地点没变：不发通知', () => {
  const db = setup(makePayload({ start_at: localIn(72), end_at: localIn(75) }));
  const r1 = publishActivity(db, owner, { applicationId: 1 });
  db.run("INSERT INTO enrollments(activity_id, student_id, kind, status, submitted_at, effective_at) VALUES(?,6,'participant','admitted','t','t')", r1.activityId);

  startRevision(db, owner, { applicationId: 1, expectedVersion: 4 });
  submitRevision(db, owner, { applicationId: 1, payload: makePayload({ background: '只改背景文案' }), expectedVersion: 5 });
  passAll(db, 1);
  const r2 = publishActivity(db, owner, { applicationId: 1 });
  assert.equal(r2.notifiedStudents, 0);
  assert.equal(db.one('SELECT COUNT(*) AS n FROM messages WHERE recipient_id = 6').n, 0);
  db.close();
});

test('场地格式规则一旦配置就生效（入口保留）', () => {
  const db = setup(makePayload({ place: '图书馆前广场' }));
  // 规则此时未确认、值为空 → 不校验，校外/自由写法可发布
  db.run("UPDATE rules SET value = ?, status = 'confirmed' WHERE key = 'place.code_pattern'",
    JSON.stringify('^[A-Z]\\d{3}$'));
  assert.throws(() => publishActivity(db, owner, { applicationId: 1 }), /不符合学校规定的格式/);
  db.close();
});

test('修改稿若改变岗位结构，重新发布被拒绝', () => {
  const db = setup();
  publishActivity(db, owner, { applicationId: 1 });
  startRevision(db, owner, { applicationId: 1, expectedVersion: 4 });
  const changed = makePayload();
  changed.posts = [{ ...changed.posts[0], capacity: 5 }, changed.posts[1]];
  submitRevision(db, owner, { applicationId: 1, payload: changed, expectedVersion: 5 });
  passAll(db, 1);
  assert.throws(() => publishActivity(db, owner, { applicationId: 1 }), /岗位设置与首次发布时不一致/);
  db.close();
});

test('放弃修改：活动恢复到修改前的已发布状态', () => {
  const db = setup();
  const r = publishActivity(db, owner, { applicationId: 1 });
  startRevision(db, owner, { applicationId: 1, expectedVersion: 4 });
  const back = cancelRevision(db, owner, { applicationId: 1, expectedVersion: 5 });
  assert.equal(back.stage, 'published');
  assert.equal(db.one('SELECT status FROM activities WHERE id = ?', r.activityId).status, 'published');
  assert.equal(publicView(db, r.activityId).background, '绿化带杂草过高，影响通行与观感。');
  db.close();
});

// ── 场地时间窄通道 ──────────────────────────────────────────────────────

test('没有指导老师时，须由管理员协调同意才能调整', () => {
  const db = setup();
  const r = publishActivity(db, owner, { applicationId: 1 });
  db.run('UPDATE activities SET guide_teacher_id = NULL WHERE id = ?', r.activityId);

  // 普通老师不能代替管理员作为同意人
  assert.throws(() => adjustSchedule(db, owner, {
    activityId: r.activityId, place: 'B301', reason: '场地被占',
    approvedByTeacherId: 2, approvedAt: AT, expectedVersion: 1
  }), /须由管理员协调同意/);

  // 管理员可以
  const res = adjustSchedule(db, owner, {
    activityId: r.activityId, place: 'B301', reason: '场地被占',
    approvedByTeacherId: 4, approvedAt: AT, expectedVersion: 1
  });
  assert.equal(res.seq, 1);
  assert.equal(publicView(db, r.activityId).place, 'B301');
  db.close();
});

test('没有指导老师时，负责人可以把协调请求转给管理员', () => {
  const db = setup();
  const r = publishActivity(db, owner, { applicationId: 1 });
  db.run('UPDATE activities SET guide_teacher_id = NULL WHERE id = ?', r.activityId);
  const res = requestAdjustmentHelp(db, owner, {
    activityId: r.activityId, note: '原场地被临时占用，需要换到 B301'
  });
  assert.equal(res.notifiedAdmins, 1);
  const msg = db.one('SELECT * FROM messages WHERE recipient_id = 4');
  assert.ok(msg.title.includes('需要你协调'));
  assert.ok(msg.body.includes('需要换到 B301'));
  assert.equal(db.one("SELECT status FROM activities WHERE id = ?", r.activityId).status, 'published',
    '求助只发消息，不改状态');
  db.close();
});

test('已有指导老师时不必转给管理员', () => {
  const db = setup();
  const r = publishActivity(db, owner, { applicationId: 1 });
  assert.throws(() => requestAdjustmentHelp(db, owner, {
    activityId: r.activityId, note: '换个场地'
  }), /已有指导老师/);
  db.close();
});

test('被记为同意的人会收到消息（冒名填写会被本人看到）', () => {
  const db = setup();
  const r = publishActivity(db, owner, { applicationId: 1 });
  adjustSchedule(db, owner, {
    activityId: r.activityId, place: 'B301', reason: '场地被占',
    approvedByTeacherId: 5, approvedAt: AT, expectedVersion: 1
  });
  const msg = db.one('SELECT * FROM messages WHERE recipient_id = 5');
  assert.ok(msg.title.includes('你被记录为同意'));
  assert.ok(msg.body.includes('若你并未同意'));
  db.close();
});

test('同意的必须是本活动指定的指导老师', () => {
  const db = setup();
  const r = publishActivity(db, owner, { applicationId: 1 });
  assert.throws(() => adjustSchedule(db, owner, {
    activityId: r.activityId, place: 'B301', reason: '场地被占',
    approvedByTeacherId: 2, approvedAt: AT, expectedVersion: 1
  }), /必须是本活动指定的指导老师/);
  db.close();
});

test('调整成功：活动更新、留痕、通知已录取学生', () => {
  const db = setup();
  const r = publishActivity(db, owner, { applicationId: 1 });
  db.run("INSERT INTO enrollments(activity_id, student_id, kind, status, submitted_at, effective_at) VALUES(?,6,'participant','admitted','t','t')", r.activityId);

  const res = adjustSchedule(db, owner, {
    activityId: r.activityId, place: 'B301', placeNote: '改到三楼', reason: '原场地临时被占用',
    approvedByTeacherId: 5, approvedAt: AT, expectedVersion: 1
  });
  assert.equal(res.seq, 1);
  assert.equal(res.remaining, 1);
  assert.equal(res.notifiedStudents, 1);

  const act = db.one('SELECT * FROM activities WHERE id = ?', r.activityId);
  assert.equal(act.place, 'B301');
  assert.equal(act.version, 2);
  assert.equal(publicView(db, r.activityId).place, 'B301', '报名页必须看到新场地');

  const hist = scheduleHistory(db, r.activityId);
  assert.equal(hist.length, 1);
  assert.equal(hist[0].teacher_name, '指导老师');
  assert.equal(hist[0].reason, '原场地临时被占用');
  assert.equal(db.one('SELECT COUNT(*) AS n FROM messages WHERE recipient_id = 6').n, 1);
  db.close();
});

test('调整次数用尽后拒绝，并指明只能取消后重新申请', () => {
  const db = setup();
  const r = publishActivity(db, owner, { applicationId: 1 });
  for (let i = 1; i <= 2; i += 1) {
    adjustSchedule(db, owner, {
      activityId: r.activityId, place: `B30${i}`, reason: `第 ${i} 次调整`,
      approvedByTeacherId: 5, approvedAt: AT, expectedVersion: i
    });
  }
  assert.throws(() => adjustSchedule(db, owner, {
    activityId: r.activityId, place: 'B309', reason: '第三次',
    approvedByTeacherId: 5, approvedAt: AT, expectedVersion: 3
  }), /次数已用尽/);
  db.close();
});

test('调整必须填写原因与老师同意时刻', () => {
  const db = setup();
  const r = publishActivity(db, owner, { applicationId: 1 });
  assert.throws(() => adjustSchedule(db, owner, {
    activityId: r.activityId, place: 'B301', approvedByTeacherId: 5, approvedAt: AT, expectedVersion: 1
  }), /必须填写调整原因/);
  assert.throws(() => adjustSchedule(db, owner, {
    activityId: r.activityId, place: 'B301', reason: 'x', approvedByTeacherId: 5, expectedVersion: 1
  }), /同意的时刻/);
  db.close();
});

// ── 取消 ────────────────────────────────────────────────────────────────

test('超过取消时限后不能取消（最晚提前 24 小时）', () => {
  const db = setup(makePayload({ start_at: localIn(12), end_at: localIn(15) }));
  const r = publishActivity(db, owner, { applicationId: 1 });
  assert.throws(() => setActivityStatus(db, owner, {
    activityId: r.activityId, status: 'cancelled', reason: '人不够', expectedVersion: 1
  }), /已超过取消时限/);
  db.close();
});

test('时限内取消：作废全部录取并给受影响学生发站内消息', () => {
  const db = setup(makePayload({ start_at: localIn(72), end_at: localIn(75) }));
  const r = publishActivity(db, owner, { applicationId: 1 });
  db.run("INSERT INTO enrollments(activity_id, student_id, kind, status, submitted_at, effective_at) VALUES(?,6,'participant','admitted','t','t')", r.activityId);

  const res = setActivityStatus(db, owner, {
    activityId: r.activityId, status: 'cancelled', reason: '场地被征用', expectedVersion: 1
  });
  assert.equal(res.voided, 1);
  assert.equal(res.notifiedStudents, 1);
  assert.equal(db.one('SELECT status FROM enrollments WHERE activity_id = ?', r.activityId).status, 'voided');
  const msg = db.one('SELECT * FROM messages WHERE recipient_id = 6');
  assert.ok(msg.title.includes('活动已取消'));
  assert.ok(msg.body.includes('场地被征用'));
  assert.equal(msg.read_at, null);
  db.close();
});

test('重复取消不会重复发消息（同一事件只投递一次）', () => {
  const db = setup(makePayload({ start_at: localIn(72), end_at: localIn(75) }));
  const r = publishActivity(db, owner, { applicationId: 1 });
  db.run("INSERT INTO enrollments(activity_id, student_id, kind, status, submitted_at, effective_at) VALUES(?,6,'participant','admitted','t','t')", r.activityId);
  setActivityStatus(db, owner, { activityId: r.activityId, status: 'cancelled', reason: 'A', expectedVersion: 1 });
  assert.throws(() => setActivityStatus(db, owner, {
    activityId: r.activityId, status: 'cancelled', reason: 'B', expectedVersion: 2
  }), /不能变更/);
  assert.equal(db.one('SELECT COUNT(*) AS n FROM messages WHERE recipient_id = 6').n, 1);
  db.close();
});

test('取消必须填原因', () => {
  const db = setup(makePayload({ start_at: localIn(72), end_at: localIn(75) }));
  const r = publishActivity(db, owner, { applicationId: 1 });
  assert.throws(() => setActivityStatus(db, owner, {
    activityId: r.activityId, status: 'cancelled', expectedVersion: 1
  }), /必须填写原因/);
  db.close();
});

test('取的是审核通过的那个版本，不是最新版本', () => {
  const db = setup();
  db.run('INSERT INTO application_versions(id, application_id, version, payload, submitted_by, submitted_at) VALUES(9,1,2,?,1,?)',
    JSON.stringify(makePayload({ title: '未审核的新版本' })), AT);
  const v = approvedVersion(db, 1);
  assert.equal(v.version_no, 1);
  db.close();
});

test('公开快照的白名单不会把内部字段漏出去', () => {
  const p = toPublicPayload(makePayload({ extra_internal: '内部备注' }));
  assert.equal(p.extra_internal, undefined);
  assert.equal(p.contact_phone, undefined);
  assert.equal(p.materials, undefined);
  assert.equal(p.guide_teacher_id, undefined);
  assert.equal(p.posts.length, 2);
});

test('时间工具：本地串按北京时间解析，带 Z 的原样接受', () => {
  assert.equal(toUtcIso('2026-12-20T09:00'), '2026-12-20T01:00:00.000Z');
  assert.equal(toUtcIso('2026-12-20 09:00'), '2026-12-20T01:00:00.000Z');
  assert.equal(toUtcIso('2026-12-20T01:00:00.000Z'), '2026-12-20T01:00:00.000Z');
  assert.equal(toUtcIso('无意义'), null);
});
