// 活动发布与发布后管理
//
// 博士 2026-12-11 20:40 定下的口径（这一版据此重写）：
//   1. 发布的前提是「这一版审核通过」。因此活动在修改期间不能处于已发布状态。
//   2. 活动发布后原则上不允许任何修改。内容要改 → 原审核结论失效 → 走修改并重新审核。
//   3. 唯一的窄通道：场地与时间可调，每次须经该活动的指导老师同意，且限次数。
//   4. 场地按编号填（格式待学校定），另可加自由注释；注释随报名页展示。
//   5. 取消活动：最晚到开始前一天（24 小时）为止，之后不可取消；取消即作废全部录取并给受影响学生发站内消息。
//   6. 场地时间冲突不由系统硬判，系统出一份冲突报告给审核员，由审核员联系双方负责人协调。
//
// 术语：业务动作称「记录」；时长单位称「劳动时」。

import { ensure, nowIso } from '../core/db.mjs';
import { notifyUser, notifyUsers, enrolledStudentIds } from '../core/notify.mjs';
import { hasRole, validateGuideTeacher } from './applications.mjs';
import { saveQrFile } from './group-qr.mjs';
import { toUtcIso, parseSchoolTime, formatSchoolTime, DEFAULT_TZ_OFFSET } from './school-time.mjs';

/** 学生可见的白名单字段。用白名单而不是黑名单：新增内部字段不会被顺手泄露。 */
const PUBLIC_FIELDS = [
  'title', 'category', 'place', 'place_note', 'start_at', 'end_at', 'participant_capacity',
  'background', 'content', 'process', 'safety', 'posts'
];

const POST_PUBLIC_FIELDS = ['name', 'duties', 'requirements', 'capacity', 'preset_minutes', 'work_start', 'work_end'];

const STAGE_TEXT = {
  first: '一级审核中',
  office: '学工审核中',
  approved: '待发布',
  published: '已发布',
  revising: '修改中',
  returned_first: '一级打回待补正',
  returned_office: '学工打回待补正',
  terminated: '已终止',
  withdrawn: '已撤销'
};

const HOUR = 3600_000;

/**
 * 场地归一化：用于判断「是不是同一个地方」。
 * 处理：全角转半角、去空白、英文小写、统一破折号与间隔号。
 * 不处理同义不同写（B205 / B-205 / 二教B205）——那需要场地字典，格式也还没定。
 */
export function normalizePlace(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .normalize('NFKC')
    .replace(/\s+/g, '')
    .replace(/[·•・\-—_]/g, '')
    .toLowerCase();
}

function schoolOffset(db) {
  const v = db.rule('school.timezone_offset');
  return typeof v === 'string' && v ? v : DEFAULT_TZ_OFFSET;
}

function isManager(db, app, actor) {
  return app.owner_id === actor.id || hasRole(db, actor.id, 'admin');
}

/** 取「学工关通过」的那个版本——审核通过的是它，发布也只能用它。 */
export function approvedVersion(db, applicationId) {
  let row = db.one(
    `SELECT s.version_id, v.version AS version_no, v.payload, v.submitted_at
       FROM review_steps s
       JOIN application_versions v ON v.id = s.version_id
      WHERE s.application_id = ? AND s.stage = 'office' AND s.status = 'passed'
      ORDER BY s.id DESC LIMIT 1`,
    applicationId
  );
  const exempt = db.one(`SELECT detail FROM audit_log WHERE target_type='application' AND target_id=? AND action='application.review_exempt' ORDER BY id DESC LIMIT 1`, String(applicationId));
  if (exempt) {
    const versionId = JSON.parse(exempt.detail).versionId;
    const exemptVersion = db.one('SELECT id AS version_id, version AS version_no, payload, submitted_at FROM application_versions WHERE id=? AND application_id=?', versionId, applicationId);
    if (exemptVersion && (!row || exemptVersion.version_no > row.version_no)) row = exemptVersion;
  }
  if (!row) return null;
  return { ...row, payload: JSON.parse(row.payload) };
}

/** 公开快照：只保留白名单字段，岗位再按子字段白名单过滤。 */
export function toPublicPayload(payload) {
  const out = {};
  for (const k of PUBLIC_FIELDS) {
    if (k === 'posts') {
      out.posts = Array.isArray(payload?.posts)
        ? payload.posts.map((p) => {
            const post = {};
            for (const f of POST_PUBLIC_FIELDS) post[f] = p?.[f] ?? null;
            return post;
          })
        : [];
    } else {
      out[k] = payload?.[k] ?? null;
    }
  }
  return out;
}

/** 查同时段同场地的其他活动。半开区间 [start, end)，端点相接不算重叠。 */
export function findPlaceConflicts(db, { placeKey, startUtc, endUtc, excludeActivityId = null }, offset) {
  const rows = db.all(
    `SELECT id, title, place, start_at, end_at, status
       FROM activities
      WHERE place_key = ?
        AND status <> 'cancelled'
        AND start_at < ?
        AND end_at > ?`,
    placeKey, endUtc, startUtc
  );
  return rows
    .filter((r) => r.id !== excludeActivityId)
    .map((r) => ({
      ...r,
      start_text: formatSchoolTime(r.start_at, offset),
      end_text: formatSchoolTime(r.end_at, offset)
    }));
}

/**
 * 冲突报告：给审核员用，含双方负责人与指导老师的联系方式。
 * 权限由调用层保证——只对具备审核身份的人返回联系方式。
 */
export function conflictReport(db, { place, startAt, endAt, excludeActivityId = null, excludeApplicationId = null }) {
  const offset = schoolOffset(db);
  const startUtc = toUtcIso(startAt, offset);
  const endUtc = toUtcIso(endAt, offset);
  if (!startUtc || !endUtc) return { conflicts: [], note: '时间无法识别，未能生成冲突报告' };

  const placeKey = normalizePlace(place);
  if (!placeKey) return { conflicts: [], note: '未填写场地，未能生成冲突报告' };

  const rows = db.all(
    `SELECT a.id, a.application_id, a.title, a.place, a.place_note, a.start_at, a.end_at,
            u.name AS owner_name, g.name AS guide_name
       FROM activities a
       JOIN users u ON u.id = a.owner_id
       LEFT JOIN users g ON g.id = a.guide_teacher_id
      WHERE a.place_key = ? AND a.status <> 'cancelled'
        AND a.start_at < ? AND a.end_at > ?`,
    placeKey, endUtc, startUtc
  );

  const conflicts = rows
    .filter((r) => r.id !== excludeActivityId && r.application_id !== excludeApplicationId)
    .map((r) => {
      const v = db.one(
        'SELECT payload FROM application_versions WHERE application_id = ? ORDER BY version DESC LIMIT 1',
        r.application_id
      );
      let phone = null;
      try { phone = JSON.parse(v?.payload ?? '{}').contact_phone ?? null; } catch { /* 快照损坏时不给电话 */ }
      return {
        activityId: r.id,
        title: r.title,
        place: r.place,
        placeNote: r.place_note,
        startText: formatSchoolTime(r.start_at, offset),
        endText: formatSchoolTime(r.end_at, offset),
        ownerName: r.owner_name,
        ownerPhone: phone,
        guideTeacherName: r.guide_name
      };
    });

  return {
    conflicts,
    note: conflicts.length === 0
      ? '该时段该场地暂无其他活动。'
      : `有 ${conflicts.length} 场活动与此冲突，需分别联系对方负责人协调时间或场地。`
  };
}

function readGroupLinks(input) {
  const out = {};
  for (const kind of ['worker', 'participant']) {
    const raw = input?.groupLinks?.[kind];
    if (!raw) continue;
    const url = typeof raw.url === 'string' && raw.url.trim() ? raw.url.trim() : null;
    ensure(url === null || /^https?:\/\//i.test(url), `${kind === 'worker' ? '工作人员' : '参与者'}群入口链接必须以 http:// 或 https:// 开头`);
    const qr = Number.isInteger(raw.qrAttachmentId) ? raw.qrAttachmentId : null;
    ensure(qr !== null || url !== null, `${kind === 'worker' ? '工作人员' : '参与者'}群入口：二维码与链接至少填一个`);
    out[kind] = { url, qrAttachmentId: qr, note: typeof raw.note === 'string' ? raw.note.trim() || null : null };
  }
  return out;
}

export function setGroupLink(db, actor, input) {
  const { activityId, kind } = input ?? {};
  ensure(['worker', 'participant'].includes(kind), '群入口类型只能是工作人员或参与者');
  return db.tx(() => {
    const act = db.one('SELECT * FROM activities WHERE id = ?', activityId);
    ensure(act, '活动不存在', 404, 'ACTIVITY_NOT_FOUND');
    ensure(isManager(db, { owner_id: act.owner_id }, actor), '只有活动负责人可以设置群入口', 403, 'NOT_OWNER');
    ensure(act.status === 'published', `活动当前状态是「${act.status}」，不能修改群入口`, 409, 'INVALID_STATUS');
    const links = readGroupLinks({ groupLinks: { [kind]: input } });
    const v = links[kind];
    const at = nowIso();
    db.run(
      `INSERT INTO group_links(activity_id, kind, qr_attachment_id, url, note, updated_by, updated_at)
       VALUES(?,?,?,?,?,?,?)
       ON CONFLICT(activity_id, kind) DO UPDATE SET
         qr_attachment_id = excluded.qr_attachment_id,
         url = excluded.url,
         note = excluded.note,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at`,
      activityId, kind, v.qrAttachmentId, v.url, v.note, actor.id, at
    );
    db.audit({ actorId: actor.id, action: 'activity.group_link', targetType: 'activity', targetId: activityId, detail: { kind } });
    return { activityId, kind, updatedAt: at };
  });
}

function validatePublishable(db, payload, offset) {
  ensure(typeof payload.place === 'string' && payload.place.trim(), '活动场地未填写，不能发布');

  // 场地格式：学校还没定，所以格式规则未确认时不校验，只校验非空。
  const pattern = db.rule('place.code_pattern');
  if (typeof pattern === 'string' && pattern) {
    ensure(new RegExp(pattern).test(payload.place.trim()),
      `场地编号「${payload.place.trim()}」不符合学校规定的格式`, 400, 'PLACE_FORMAT');
  }

  const startUtc = toUtcIso(payload.start_at, offset);
  const endUtc = toUtcIso(payload.end_at, offset);
  ensure(startUtc, '开始时间无法识别，不能发布');
  ensure(endUtc, '结束时间无法识别，不能发布');
  ensure(parseSchoolTime(endUtc) > parseSchoolTime(startUtc), '结束时间必须晚于开始时间');

  const posts = Array.isArray(payload.posts) ? payload.posts : [];
  ensure(posts.length > 0, '至少需要一个劳动岗位才能发布');
  const missing = posts.filter((p) => !Number.isInteger(p.preset_minutes) || p.preset_minutes <= 0);
  ensure(
    missing.length === 0,
    `以下岗位没有可用的劳动时，发布后无法计算劳动时：${missing.map((p) => p.name ?? '(未命名)').join('、')}`,
    409, 'POST_MINUTES_MISSING'
  );
  ensure(Number.isInteger(payload.participant_capacity) && payload.participant_capacity > 0,
    '参与者名额未填写，不能发布');

  const minimumMinutes = db.rule('activity.publish_minimum_lead_minutes');
  if (Number.isInteger(minimumMinutes) && minimumMinutes >= 0) {
    const enrollmentHours = db.rule('enrollment.close_hours_before_start');
    const startMs = parseSchoolTime(startUtc, offset);
    const deadlineMs = Number.isInteger(enrollmentHours) && enrollmentHours >= 0
      ? startMs - enrollmentHours * 3600_000
      : parseSchoolTime(endUtc, offset);
    const remainingMinutes = (deadlineMs - Date.now()) / 60_000;
    ensure(remainingMinutes >= minimumMinutes,
      `距离报名截止仅剩 ${Math.max(0, Math.floor(remainingMinutes))} 分钟，少于发布所需的最短提前量 ${minimumMinutes} 分钟，暂不能发布`,
      409, 'PUBLISH_TOO_LATE');
  }

  return { startUtc, endUtc, posts };
}

/** 重新发布时，岗位结构必须与首次一致：已录取的人绑在岗位 id 上，改岗位会撕断这条线。 */
function assertPostStructureUnchanged(db, activityId, posts) {
  const existing = db.all(
    'SELECT name, capacity, preset_minutes FROM posts WHERE activity_id = ? ORDER BY name',
    activityId
  );
  const incoming = posts
    .map((p) => ({ name: p.name, capacity: p.capacity, preset_minutes: p.preset_minutes }))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));

  const same = existing.length === incoming.length && existing.every((e, i) => (
    e.name === incoming[i].name
    && e.capacity === incoming[i].capacity
    && e.preset_minutes === incoming[i].preset_minutes
  ));

  ensure(
    same,
    '岗位设置与首次发布时不一致（名称、人数或劳动时被改动）。已发布活动不接受岗位变更——'
    + '已录取的人绑在原岗位上，改岗位会让录取关系失效。如需变更岗位，请取消本次活动后重新申请。',
    409, 'POST_STRUCTURE_CHANGED'
  );
}

/**
 * 发布。首次发布与「修改后重新发布」走同一个函数：
 * 两者的共同点都是「这一版已通过两级审核」，区别只在活动行是否已存在。
 */
export function publishActivity(db, actor, input) {
  const { applicationId } = input ?? {};
  ensure(Number.isInteger(applicationId), '缺少申请编号');

  return db.tx(() => {
    const app = db.one('SELECT * FROM applications WHERE id = ?', applicationId);
    ensure(app, '申请不存在', 404, 'APPLICATION_NOT_FOUND');
    ensure(isManager(db, app, actor), '只有申请人本人可以发布', 403, 'NOT_OWNER');
    const existingAct = db.one('SELECT * FROM activities WHERE application_id = ?', applicationId);
    if (existingAct) {
      ensure(existingAct.status === 'suspended',
        existingAct.status === 'published'
          ? '活动已发布，内容已锁定。如需修改，请先发起「修改」并重新走审核。'
          : `活动当前状态是「${existingAct.status}」，不能发布。`,
        409, 'ALREADY_PUBLISHED');
    }

    ensure(
      app.current_stage === 'approved',
      `申请当前状态是「${STAGE_TEXT[app.current_stage] ?? app.current_stage}」，只有审核通过或符合免审条件才能发布`,
      409, 'NOT_APPROVED'
    );

    const approved = approvedVersion(db, applicationId);
    ensure(approved, '没有找到审核通过的方案版本，无法发布', 409, 'NO_APPROVED_VERSION');
    const payload = approved.payload;
    const offset = schoolOffset(db);
    const { startUtc, endUtc, posts } = validatePublishable(db, payload, offset);

    const placeKey = normalizePlace(payload.place);
    const placeNote = typeof payload.place_note === 'string' ? payload.place_note.trim() || null : null;
    const guideId = validateGuideTeacher(db, payload);

    const links = readGroupLinks(input);
    if (input?.qrChoices) {
      for (const kind of ['worker', 'participant']) {
        const choice = input.qrChoices[kind];
        ensure(choice === 'upload' || choice === 'none', `请选择${kind === 'worker' ? '工作人员' : '参与者'}群码：上传或不上传`);
        if (choice === 'upload') ensure(input.groupQrFiles?.[kind], `${kind === 'worker' ? '工作人员' : '参与者'}群码选择上传时必须提供图片`);
      }
    }
    const at = nowIso();
    const publicPayload = toPublicPayload(payload);
    publicPayload.start_at = startUtc;
    publicPayload.end_at = endUtc;

    let activityId;
    let publicationVersion;
    let republishNotified = 0;

    if (!existingAct) {
      const act = db.run(
        `INSERT INTO activities(application_id, owner_id, category_code, title, content, place, place_key,
                                place_note, guide_teacher_id, start_at, end_at, participant_capacity, status, version)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?, 'published', 1)`,
        applicationId, app.owner_id, app.category_code, payload.title ?? app.title,
        payload.content ?? null, payload.place.trim(), placeKey, placeNote, guideId, startUtc, endUtc,
        payload.participant_capacity
      );
      activityId = Number(act.lastInsertRowid);

      for (const p of posts) {
        db.run(
          `INSERT INTO posts(activity_id, name, duties, requirements, capacity, work_start, work_end, preset_minutes)
           VALUES(?,?,?,?,?,?,?,?)`,
          activityId, p.name, p.duties, p.requirements ?? null, p.capacity,
          p.work_start ?? null, p.work_end ?? null, p.preset_minutes
        );
      }
      publicationVersion = 1;
    } else {
      // 修改后重新发布：岗位结构必须没变；其余内容按新通过的版本替换
      activityId = existingAct.id;
      assertPostStructureUnchanged(db, activityId, posts);

      db.run(
        `UPDATE activities
            SET title = ?, content = ?, place = ?, place_key = ?, place_note = ?,
                guide_teacher_id = ?, start_at = ?, end_at = ?, participant_capacity = ?,
                status = 'published', version = version + 1
          WHERE id = ?`,
        payload.title ?? app.title, payload.content ?? null, payload.place.trim(), placeKey, placeNote,
        guideId, startUtc, endUtc, payload.participant_capacity, activityId
      );
      publicationVersion = (db.one('SELECT MAX(version) AS v FROM publications WHERE activity_id = ?', activityId).v ?? 0) + 1;

      // 时间或地点变了就把新安排告知已录取的人。
      // 消息里只说新时间和新地点，不写「修改中」之类的状态——博士 2026-12-12。
      const scheduleChanged = existingAct.place !== payload.place.trim()
        || existingAct.start_at !== startUtc
        || existingAct.end_at !== endUtc
        || (existingAct.place_note ?? null) !== placeNote;
      if (scheduleChanged) {
        republishNotified = notifyUsers(db, enrolledStudentIds(db, activityId), {
          category: 'activity',
          eventKey: `activity.republish:${activityId}:${publicationVersion}`,
          title: `活动安排有变化：${payload.title ?? app.title}`,
          body: `新的安排：${payload.place.trim()}${placeNote ? `（${placeNote}）` : ''}，`
            + `${formatSchoolTime(startUtc, offset)} – ${formatSchoolTime(endUtc, offset)}。`,
        });
      }
    }

    if (input?.qrChoices) {
      for (const kind of ['worker', 'participant']) {
        if (input.qrChoices[kind] !== 'upload') continue;
        const saved = saveQrFile(db, input.uploadRoot, { activityId, userId: actor.id, file: input.groupQrFiles[kind] });
        links[kind] = { url: null, qrAttachmentId: saved.id, note: null };
      }
    } else for (const [index, kind] of ['worker', 'participant'].entries()) {
      const stagedTargetId = applicationId * 2 + index;
      const staged = db.one(
        'SELECT id FROM attachments WHERE target_type = ? AND target_id = ? ORDER BY id DESC LIMIT 1',
        'activity_group_qr', stagedTargetId
      );
      if (staged) {
        db.run('UPDATE attachments SET target_id = ? WHERE id = ?', activityId, staged.id);
        links[kind] = { ...(links[kind] ?? { url: null, qrAttachmentId: null, note: null }), qrAttachmentId: staged.id };
      }
      const file = input?.groupQrFiles?.[kind];
      if (file) {
        const saved = saveQrFile(db, input.uploadRoot, { activityId, userId: actor.id, file });
        links[kind] = { ...(links[kind] ?? { url: null, qrAttachmentId: null, note: null }), qrAttachmentId: saved.id };
      }
    }

    db.run(
      `INSERT INTO publications(activity_id, version, approved_version_id, public_payload, published_by, published_at)
       VALUES(?,?,?,?,?,?)`,
      activityId, publicationVersion, approved.version_id, JSON.stringify(publicPayload), actor.id, at
    );

    for (const [kind, v] of Object.entries(links)) {
      db.run(
        `INSERT INTO group_links(activity_id, kind, qr_attachment_id, url, note, updated_by, updated_at)
         VALUES(?,?,?,?,?,?,?)
         ON CONFLICT(activity_id, kind) DO UPDATE SET
           qr_attachment_id = excluded.qr_attachment_id,
           url = excluded.url,
           note = excluded.note,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`,
        activityId, kind, v.qrAttachmentId, v.url, v.note, actor.id, at
      );
    }

    db.run(
      "UPDATE applications SET current_stage = 'published', version = version + 1, updated_at = ? WHERE id = ?",
      at, applicationId
    );
    db.audit({
      actorId: actor.id,
      action: existingAct ? 'activity.republish' : 'activity.publish',
      targetType: 'activity',
      targetId: activityId,
      detail: { applicationId, approvedVersion: approved.version_no, publicationVersion }
    });

    const warnings = collectLinkWarnings(links);
    const conflicts = findPlaceConflicts(db, { placeKey, startUtc, endUtc, excludeActivityId: activityId }, offset);
    if (conflicts.length > 0) {
      warnings.push(`本场地本时段另有 ${conflicts.length} 场活动，已生成冲突报告，请联系对方负责人协调。`);
    }

    return {
      activityId, publicationVersion, approvedVersion: approved.version_no,
      republished: !!existingAct, warnings, conflicts, notifiedStudents: republishNotified
    };
  });
}

function collectLinkWarnings(links) {
  const warnings = [];
  if (!links.participant) warnings.push('尚未设置参与者群入口：录取后学生看不到入群方式，可稍后补充。');
  if (!links.worker) warnings.push('尚未设置工作人员群入口：工作人员录取后看不到入群方式，可稍后补充。');
  return warnings;
}

/**
 * 场地/时间的窄通道调整。
 * 允许调整的前提：已发布、有指导老师、老师已同意、次数未用尽。
 * 不重走审核——这是博士明确留的唯一例外，所以每一次都要留痕并通知已录取的人。
 */
export function adjustSchedule(db, actor, input) {
  const {
    activityId, place, placeNote, startAt, endAt,
    reason, approvedByTeacherId, approvedAt, expectedVersion
  } = input ?? {};

  return db.tx(() => {
    const act = db.one('SELECT * FROM activities WHERE id = ?', activityId);
    ensure(act, '活动不存在', 404, 'ACTIVITY_NOT_FOUND');
    ensure(isManager(db, { owner_id: act.owner_id }, actor), '只有活动负责人可以申请调整', 403, 'NOT_OWNER');
    ensure(act.status === 'published', `活动当前状态是「${act.status}」，只有已发布的活动可以调整场地或时间`, 409, 'INVALID_STATUS');
    ensure(act.version === expectedVersion, '活动已被他人更新，请刷新后重试', 409, 'VERSION_CONFLICT');

    ensure(Number.isInteger(approvedByTeacherId), '必须记录同意的人');

    // 有指导老师 → 只能是他；没有指导老师 → 由管理员协调同意（博士 2026-12-12）
    if (act.guide_teacher_id) {
      ensure(approvedByTeacherId === act.guide_teacher_id,
        '同意的必须是本活动指定的指导老师。指导老师联系不上时，请先请管理员协调。',
        403, 'NOT_GUIDE_TEACHER');
    } else {
      ensure(hasRole(db, approvedByTeacherId, 'admin'),
        '本活动未指定指导老师，须由管理员协调同意后才能调整', 403, 'NEED_ADMIN_COORDINATION');
    }
    ensure(typeof reason === 'string' && reason.trim(), '必须填写调整原因');
    ensure(typeof approvedAt === 'string' && !Number.isNaN(Date.parse(approvedAt)),
      '必须如实填写老师同意的时刻', 400, 'APPROVAL_TIME_REQUIRED');

    const limit = db.rule('activity.schedule_adjust_limit');
    ensure(Number.isInteger(limit) && limit >= 0, '未配置调整次数上限，无法执行', 409, 'RULE_NOT_CONFIGURED');
    const used = db.one('SELECT COUNT(*) AS n FROM schedule_adjustments WHERE activity_id = ?', activityId).n;
    ensure(used < limit, `场地时间调整次数已用尽（上限 ${limit} 次）。如需再变，请取消活动后重新申请。`, 409, 'ADJUST_LIMIT_REACHED');

    const offset = schoolOffset(db);
    const nextPlace = typeof place === 'string' && place.trim() ? place.trim() : act.place;
    const nextNote = placeNote === undefined ? act.place_note : (typeof placeNote === 'string' ? placeNote.trim() || null : null);
    const nextStart = startAt ? toUtcIso(startAt, offset) : act.start_at;
    const nextEnd = endAt ? toUtcIso(endAt, offset) : act.end_at;
    ensure(nextStart && nextEnd, '时间无法识别');
    ensure(parseSchoolTime(nextEnd) > parseSchoolTime(nextStart), '结束时间必须晚于开始时间');
    ensure(parseSchoolTime(nextStart) > Date.now(), '活动开始时间已过，不能再调整');

    const pattern = db.rule('place.code_pattern');
    if (typeof pattern === 'string' && pattern) {
      ensure(new RegExp(pattern).test(nextPlace), `场地编号「${nextPlace}」不符合学校规定的格式`, 400, 'PLACE_FORMAT');
    }

    const placeKey = normalizePlace(nextPlace);
    const conflicts = findPlaceConflicts(db, { placeKey, startUtc: nextStart, endUtc: nextEnd, excludeActivityId: activityId }, offset);

    const at = nowIso();
    const seq = used + 1;
    db.run(
      `INSERT INTO schedule_adjustments(activity_id, seq, old_place, new_place, old_place_note, new_place_note,
                                        old_start_at, new_start_at, old_end_at, new_end_at,
                                        reason, approved_by_teacher_id, approved_at, operator_id, created_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      activityId, seq, act.place, nextPlace, act.place_note, nextNote,
      act.start_at, nextStart, act.end_at, nextEnd,
      reason.trim(), approvedByTeacherId, new Date(Date.parse(approvedAt)).toISOString(), actor.id, at
    );

    db.run(
      `UPDATE activities SET place = ?, place_key = ?, place_note = ?, start_at = ?, end_at = ?,
              version = version + 1 WHERE id = ?`,
      nextPlace, placeKey, nextNote, nextStart, nextEnd, activityId
    );

    // 发布快照同步出新版本：报名的学生看到的时间地点必须是新的
    const latest = db.one('SELECT * FROM publications WHERE activity_id = ? ORDER BY version DESC LIMIT 1', activityId);
    const body = JSON.parse(latest.public_payload);
    body.place = nextPlace;
    body.place_note = nextNote;
    body.start_at = nextStart;
    body.end_at = nextEnd;
    const nextPub = latest.version + 1;
    db.run(
      `INSERT INTO publications(activity_id, version, approved_version_id, public_payload, published_by, published_at)
       VALUES(?,?,?,?,?,?)`,
      activityId, nextPub, latest.approved_version_id, JSON.stringify(body), actor.id, at
    );

    const notified = notifyUsers(db, enrolledStudentIds(db, activityId), {
      category: 'activity',
      eventKey: `activity.schedule:${activityId}:${seq}`,
      title: `活动时间或地点有调整：${act.title}`,
      body: `新的安排：${nextPlace}${nextNote ? `（${nextNote}）` : ''}，`
        + `${formatSchoolTime(nextStart, offset)} – ${formatSchoolTime(nextEnd, offset)}。`,
    });

    // 被列为同意人的人会收到一条消息。系统无法验证老师是否真的口头同意，
    // 但冒名填写会被本人看到——这是目前能做到的最轻的防伪。
    notifyUser(db, approvedByTeacherId, {
      category: 'activity',
      eventKey: `activity.adjust_consent:${activityId}:${seq}`,
      title: `你被记录为同意这项调整：${act.title}`,
      body: `活动「${act.title}」的场地或时间调整为：${nextPlace}${nextNote ? `（${nextNote}）` : ''}，`
        + `${formatSchoolTime(nextStart, offset)} – ${formatSchoolTime(nextEnd, offset)}。`
        + '若你并未同意此次调整，请及时联系活动负责人或管理员核实。',
    });

    db.audit({
      actorId: actor.id, action: 'activity.adjust_schedule', targetType: 'activity', targetId: activityId,
      detail: { seq, reason: reason.trim(), approvedByTeacherId }
    });

    return {
      activityId, seq, remaining: limit - seq, publicationVersion: nextPub,
      conflicts, notifiedStudents: notified
    };
  });
}

/** 群入口：录取后才可见，按身份分别返回。 */
export function groupLinkFor(db, activityId, admittedKind) {
  if (admittedKind !== 'worker' && admittedKind !== 'participant') return null;
  const row = db.one(
    'SELECT kind, qr_attachment_id, url, note FROM group_links WHERE activity_id = ? AND kind = ?',
    activityId, admittedKind
  );
  if (!row) return null;
  return { kind: row.kind, qrAttachmentId: row.qr_attachment_id, url: row.url, note: row.note };
}

/** 学生可见的活动内容。不含联系电话与预算。 */
export function publicView(db, activityId) {
  const act = db.one('SELECT * FROM activities WHERE id = ?', activityId);
  if (!act) return null;
  const pub = db.one('SELECT * FROM publications WHERE activity_id = ? ORDER BY version DESC LIMIT 1', activityId);
  if (!pub) return null;

  const offset = schoolOffset(db);
  const body = JSON.parse(pub.public_payload);
  delete body.posts;
  delete body.place;
  delete body.place_note;
  delete body.start_at;
  delete body.end_at;

  return {
    ...body,
    activityId: act.id,
    status: act.status,
    publicationVersion: pub.version,
    publishedAt: pub.published_at,
    place: act.place,
    placeNote: act.place_note,
    startAt: act.start_at,
    endAt: act.end_at,
    startText: formatSchoolTime(act.start_at, offset),
    endText: formatSchoolTime(act.end_at, offset),
    adjustCount: db.one('SELECT COUNT(*) AS n FROM schedule_adjustments WHERE activity_id = ?', activityId).n,
    posts: db.all(
      `SELECT id, name, duties, requirements, capacity, preset_minutes, work_start, work_end
         FROM posts WHERE activity_id = ? ORDER BY id`,
      activityId
    ).map((p) => ({ ...p, requirements: p.requirements ?? null }))
  };
}

/**
 * 关闭或取消活动。
 * 取消有硬时限：最晚到开始前 24 小时，之后不允许取消（学生要来得及改安排）。
 * 取消即作废全部有效录取，并给受影响的学生发站内消息——这是博士 20:40 明确的后果。
 */
export function setActivityStatus(db, actor, input) {
  const { activityId, status, reason = null, expectedVersion } = input ?? {};
  ensure(['closed', 'cancelled'].includes(status), '未知的状态变更');

  return db.tx(() => {
    const act = db.one('SELECT * FROM activities WHERE id = ?', activityId);
    ensure(act, '活动不存在', 404, 'ACTIVITY_NOT_FOUND');
    ensure(isManager(db, { owner_id: act.owner_id }, actor), '只有活动负责人或管理员可以变更活动状态', 403, 'NOT_OWNER');
    ensure(act.version === expectedVersion, '活动已被他人更新，请刷新后重试', 409, 'VERSION_CONFLICT');
    ensure(act.status === 'published', `活动当前状态是「${act.status}」，不能变更`, 409, 'INVALID_STATUS');

    const at = nowIso();

    if (status === 'closed') {
      db.run("UPDATE activities SET status = 'closed', version = version + 1 WHERE id = ?", activityId);
      db.audit({ actorId: actor.id, action: 'activity.close', targetType: 'activity', targetId: activityId });
      return { activityId, status: 'closed', version: act.version + 1, voided: 0, notifiedStudents: 0 };
    }

    ensure(typeof reason === 'string' && reason.trim(), '取消活动必须填写原因');

    const deadlineHours = db.rule('activity.cancel_deadline_hours');
    ensure(Number.isInteger(deadlineHours) && deadlineHours >= 0, '未配置取消时限，无法执行', 409, 'RULE_NOT_CONFIGURED');
    const deadlineMs = parseSchoolTime(act.start_at) - deadlineHours * HOUR;
    ensure(Date.now() <= deadlineMs,
      `已超过取消时限：最晚须在活动开始前 ${deadlineHours} 小时取消，本活动开始时间为 ${formatSchoolTime(act.start_at, schoolOffset(db))}。`,
      409, 'CANCEL_DEADLINE_PASSED');

    const affected = enrolledStudentIds(db, activityId);

    db.run(
      "UPDATE enrollments SET status = 'voided', version = version + 1 WHERE activity_id = ? AND status IN ('admitted','waitlisted','pending')",
      activityId
    );
    // 活动取消后，待答复的调剂邀请一并失效并释放预留（21-E）
    db.run(
      `UPDATE invitations SET status = 'expired', responded_at = ?
        WHERE status = 'pending' AND enrollment_id IN (SELECT id FROM enrollments WHERE activity_id = ?)`,
      at, activityId
    );
    db.run("UPDATE activities SET status = 'cancelled', version = version + 1 WHERE id = ?", activityId);

    // 名单必须在作废之前取好：作废之后再查，一个也查不到
    const notified = notifyUsers(db, affected, {
      category: 'activity',
      eventKey: `activity.cancelled:${activityId}`,
      title: `活动已取消：${act.title}`,
      body: `原定 ${formatSchoolTime(act.start_at, schoolOffset(db))} 在 ${act.place} 的活动已取消。原因：${reason.trim()}。`
    });

    db.audit({
      actorId: actor.id, action: 'activity.cancel', targetType: 'activity', targetId: activityId,
      detail: { reason: reason.trim(), voided: affected.length }
    });

    return {
      activityId, status: 'cancelled', version: act.version + 1,
      voided: affected.length, notifiedStudents: notified
    };
  });
}

/**
 * 请求管理员协调：活动没有指导老师时，负责人用这一步把事交出去。
 * 只发站内消息、不改任何状态——博士 2026-12-12：不用标状态。
 * 管理员收到后，用 adjustSchedule 以自己为同意人完成调整。
 */
export function requestAdjustmentHelp(db, actor, input) {
  const { activityId, note } = input ?? {};
  return db.tx(() => {
    const act = db.one('SELECT * FROM activities WHERE id = ?', activityId);
    ensure(act, '活动不存在', 404, 'ACTIVITY_NOT_FOUND');
    ensure(isManager(db, { owner_id: act.owner_id }, actor), '只有活动负责人可以发起协调请求', 403, 'NOT_OWNER');
    ensure(act.status === 'published', `活动当前状态是「${act.status}」，只有已发布的活动需要协调`, 409, 'INVALID_STATUS');
    ensure(!act.guide_teacher_id, '本活动已有指导老师，请直接联系指导老师确认', 409, 'HAS_GUIDE_TEACHER');
    ensure(typeof note === 'string' && note.trim(), '请写明需要协调什么问题');

    const admins = db.all("SELECT user_id FROM user_roles WHERE role = 'admin'").map((r) => r.user_id);
    ensure(admins.length > 0, '系统里没有管理员账号，无法转交', 409, 'NO_ADMIN');

    const at = nowIso();
    const offset = schoolOffset(db);
    let notifiedAdmins = 0;
    for (const id of admins) {
      notifiedAdmins += notifyUser(db, id, {
        category: 'activity',
        eventKey: `activity.adjust_help:${activityId}:${Date.parse(at)}`,
        title: `需要你协调场地或时间：${act.title}`,
        body: `${actor.name ?? '活动负责人'}反映：${note.trim()}。`
          + '该活动未指定指导老师，调整场地或时间需由管理员同意。'
          + `当前安排：${act.place}，${formatSchoolTime(act.start_at, offset)} – ${formatSchoolTime(act.end_at, offset)}。`,
      });
    }

    db.audit({
      actorId: actor.id, action: 'activity.request_adjustment_help', targetType: 'activity',
      targetId: activityId, detail: { admins: admins.length, note: note.trim() }
    });
    return { activityId, notifiedAdmins };
  });
}

/** 调整历史：负责人与审核员都能看到改过几次、谁同意的。 */
export function scheduleHistory(db, activityId) {
  return db.all(
    `SELECT s.*, t.name AS teacher_name, o.name AS operator_name
       FROM schedule_adjustments s
       LEFT JOIN users t ON t.id = s.approved_by_teacher_id
       LEFT JOIN users o ON o.id = s.operator_id
      WHERE s.activity_id = ?
      ORDER BY s.seq`,
    activityId
  );
}

/** 我的活动列表（负责人视角）。 */
export function listMine(db, actor) {
  return db.all(
    `SELECT a.id, a.title, a.place, a.start_at, a.end_at, a.status, a.version,
            (SELECT MAX(version) FROM publications p WHERE p.activity_id = a.id) AS publication_version,
            (SELECT COUNT(*) FROM posts po WHERE po.activity_id = a.id) AS post_count,
            (SELECT COUNT(*) FROM schedule_adjustments s WHERE s.activity_id = a.id) AS adjust_count
       FROM activities a
      WHERE a.owner_id = ?
      ORDER BY a.start_at DESC`,
    actor.id
  );
}
