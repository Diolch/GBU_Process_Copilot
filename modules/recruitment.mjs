// 报名与录取
//
// 依据 12 卡与 21 卡 C/D/F 三节。三条最容易做错的地方，都在这里用数据库和事务处理：
//   1. 名额口径：报过名 ≠ 占了位。剩余 = 名额 − 已录取 − 有效调剂预留。
//   2. 两轮录取：第一志愿优先，不按跨志愿的全局时间挤掉第一志愿者。
//   3. 预览必须先落库再确认：报名、资格、岗位容量任何一项变了，旧预览即失效。
//
// 互斥（同一活动最多一个有效录取身份）靠两处保证：写入前查另一身份，
// 以及数据库上的部分唯一索引 ux_one_seat。前者给提示，后者防并发。

import { ensure, nowIso } from '../core/db.mjs';
import { notifyUser, notifyUsers } from '../core/notify.mjs';
import { hasRole } from './applications.mjs';
import { parseSchoolTime, formatSchoolTime, DEFAULT_TZ_OFFSET } from './school-time.mjs';

const HOUR = 3600_000;

function loadActivity(db, activityId) {
  const act = db.one('SELECT * FROM activities WHERE id = ?', activityId);
  ensure(act, '活动不存在', 404, 'ACTIVITY_NOT_FOUND');
  return act;
}

function isManager(db, act, actor) {
  return act.owner_id === actor.id || hasRole(db, actor.id, 'admin');
}

function schoolOffset(db) {
  const v = db.rule('school.timezone_offset');
  return typeof v === 'string' && v ? v : DEFAULT_TZ_OFFSET;
}

/** 报名截止：按报名身份（worker / participant）分别读规则，活动开始前 N 小时。
 *  N 来自规则，未确认（非非负整数）时该类报名不设限制。 */
export function enrollmentDeadline(db, act, kind = 'participant') {
  const hours = kind === 'worker'
    ? db.rule('enrollment.worker_close_hours_before_start')
    : db.rule('enrollment.participant_close_hours_before_start');
  if (!Number.isInteger(hours) || hours < 0) return null;
  const startMs = parseSchoolTime(act.start_at);
  if (Number.isNaN(startMs)) return null;
  return startMs - hours * HOUR;
}

export function effectiveEnrollmentDeadline(db, act, kind = 'participant') {
  const configured = enrollmentDeadline(db, act, kind);
  const end = parseSchoolTime(act.end_at, schoolOffset(db));
  return Number.isFinite(end) ? Math.min(configured ?? end, end) : configured;
}

function deadlineLabel(kind) {
  return kind === 'worker' ? '工作人员报名' : '参与者报名';
}

function assertOpenForEnroll(db, act, kind = 'participant') {
  ensure(act.status === 'published', `活动当前状态是「${act.status}」，不能报名`, 409, 'NOT_OPEN');
  const deadline = effectiveEnrollmentDeadline(db, act, kind);
  if (deadline !== null && Date.now() >= deadline) {
    ensure(false, `${deadlineLabel(kind)}已于 ${formatSchoolTime(new Date(deadline).toISOString(), schoolOffset(db))} 截止`, 409, 'ENROLL_CLOSED');
  }
}

function assertPostOfActivity(db, activityId, postId, label) {
  if (postId === null || postId === undefined) return null;
  const post = db.one('SELECT * FROM posts WHERE id = ? AND activity_id = ?', postId, activityId);
  ensure(post, `${label}不属于本活动`, 400, 'POST_NOT_IN_ACTIVITY');
  return post;
}

/** 该生在本活动已占的录取身份（工作人员或参与者）。 */
function admittedSeat(db, activityId, studentId, excludeEnrollmentId = null) {
  return db.one(
    `SELECT id, kind, admitted_post_id FROM enrollments
      WHERE activity_id = ? AND student_id = ? AND status = 'admitted' AND id <> COALESCE(?, -1)`,
    activityId, studentId, excludeEnrollmentId
  );
}

// ── 名额口径 ────────────────────────────────────────────────────────────

/** 单个岗位：名额、已录取、有效预留、剩余。预留按未过期的 pending 邀请计。 */
export function postStats(db, activityId, postId, at = nowIso()) {
  const post = db.one('SELECT id, name, capacity, preset_minutes FROM posts WHERE id = ? AND activity_id = ?', postId, activityId);
  if (!post) return null;
  const admitted = db.one(
    `SELECT COUNT(*) AS n FROM enrollments WHERE activity_id = ? AND kind = 'worker' AND status = 'admitted'
      AND (admitted_post_id = ? OR second_admitted_post_id = ?)`,
    activityId, postId, postId
  ).n;
  const reserved = db.one(
    `SELECT COUNT(*) AS n FROM invitations i JOIN enrollments e ON e.id = i.enrollment_id
      WHERE e.activity_id = ? AND i.post_id = ? AND i.status = 'pending' AND i.deadline > ?`,
    activityId, postId, at
  ).n;
  return {
    postId, name: post.name, presetMinutes: post.preset_minutes,
    capacity: post.capacity, admitted, reserved, remaining: post.capacity - admitted - reserved
  };
}

/** 活动层面：工作人员各岗 + 参与者名额与候补数。 */
export function activityStats(db, activityId, at = nowIso()) {
  const act = loadActivity(db, activityId);
  const posts = db.all('SELECT id FROM posts WHERE activity_id = ? ORDER BY id', activityId)
    .map((p) => postStats(db, activityId, p.id, at));
  const participantAdmitted = db.one(
    "SELECT COUNT(*) AS n FROM enrollments WHERE activity_id = ? AND kind = 'participant' AND status = 'admitted'",
    activityId
  ).n;
  const participantWaitlisted = db.one(
    "SELECT COUNT(*) AS n FROM enrollments WHERE activity_id = ? AND kind = 'participant' AND status = 'waitlisted'",
    activityId
  ).n;
  const workerAdmitted = db.one(
    "SELECT COUNT(*) AS n FROM enrollments WHERE activity_id = ? AND kind = 'worker' AND status = 'admitted'",
    activityId
  ).n;
  const workerSeats = db.one(
    `SELECT COUNT(*) AS n FROM enrollments
      WHERE activity_id = ? AND kind = 'worker' AND status = 'admitted'
        AND (admitted_post_id IS NOT NULL OR second_admitted_post_id IS NOT NULL)`,
    activityId
  ).n + db.one(
    `SELECT COUNT(*) AS n FROM enrollments
      WHERE activity_id = ? AND kind = 'worker' AND status = 'admitted'
        AND admitted_post_id IS NOT NULL AND second_admitted_post_id IS NOT NULL`,
    activityId
  ).n;
  const workerApplied = workerSeats + db.one(
    "SELECT COUNT(*) AS n FROM enrollments WHERE activity_id = ? AND kind = 'worker' AND status IN ('pending','waitlisted')",
    activityId
  ).n;
  return {
    activityId,
    participantCapacity: act.participant_capacity,
    participantAdmitted,
    participantWaitlisted,
    participantRemaining: (act.participant_capacity ?? 0) - participantAdmitted,
    workerApplied,
    workerSeats,
    posts,
    deadline: {
      worker: enrollmentDeadline(db, act, 'worker'),
      participant: enrollmentDeadline(db, act, 'participant')
    }
  };
}

// ── 报名 ────────────────────────────────────────────────────────────────

/** 工作人员即时抢票：每次点击立即占用一个岗位；同一活动最多两个岗位。 */
export function applyWorker(db, actor, input) {
  const activityId = input?.activityId;
  const postId = input?.postId ?? input?.firstPostId;
  return db.tx(() => {
    const act = loadActivity(db, activityId);
    assertOpenForEnroll(db, act, 'worker');
    const post = assertPostOfActivity(db, activityId, Number(postId), '岗位');
    ensure(post, '请选择岗位');
    const seat = admittedSeat(db, activityId, actor.id);
    ensure(!seat || seat.kind === 'worker', '你已报名为参与者，不能同时报名工作人员', 409, 'SEAT_CONFLICT');

    const at = nowIso();
    const existing = db.one(
      "SELECT * FROM enrollments WHERE activity_id = ? AND student_id = ? AND kind = 'worker'",
      activityId, actor.id
    );
    if (existing?.status === 'admitted') {
      ensure(existing.admitted_post_id !== Number(postId) && existing.second_admitted_post_id !== Number(postId),
        '你已经报名这个岗位', 409, 'ALREADY_APPLIED');
      ensure(!existing.second_admitted_post_id, '同一活动最多报名两个工作岗位', 409, 'WORKER_LIMIT');
      const s = postStats(db, activityId, Number(postId), at);
      ensure(s.remaining > 0, `岗位「${s.name}」名额已满`, 409, 'CAPACITY_EXCEEDED');
      db.run(`UPDATE enrollments SET second_admitted_post_id = ?, version = version + 1 WHERE id = ?`, Number(postId), existing.id);
      db.audit({ actorId: actor.id, action: 'enroll.worker_second', targetType: 'enrollment', targetId: existing.id,
        detail: { activityId, postId: Number(postId) } });
      return { enrollmentId: existing.id, status: 'admitted', postId: Number(postId), second: true, effectiveAt: existing.effective_at };
    }
    ensure(!existing || ['withdrawn', 'rejected'].includes(existing.status), '报名记录已存在，请刷新后重试', 409, 'ALREADY_APPLIED');
    const s = postStats(db, activityId, Number(postId), at);
    ensure(s.remaining > 0, `岗位「${s.name}」名额已满`, 409, 'CAPACITY_EXCEEDED');
    let enrollmentId;
    if (existing) {
      db.run(`UPDATE enrollments SET first_post_id = ?, second_post_id = NULL, second_admitted_post_id = NULL, admitted_post_id = ?, status = 'admitted',
        eligibility = 'ok', queue_seq = NULL, effective_at = ?, version = version + 1 WHERE id = ?`,
      Number(postId), Number(postId), at, existing.id);
      enrollmentId = existing.id;
    } else {
      const r = db.run(`INSERT INTO enrollments(activity_id, student_id, kind, first_post_id, admitted_post_id,
        eligibility, status, submitted_at, effective_at) VALUES(?,?, 'worker', ?, ?, 'ok', 'admitted', ?, ?)`,
      activityId, actor.id, Number(postId), Number(postId), at, at);
      enrollmentId = Number(r.lastInsertRowid);
    }
    db.audit({ actorId: actor.id, action: 'enroll.worker', targetType: 'enrollment', targetId: enrollmentId,
      detail: { activityId, postId: Number(postId), realtime: true } });
    notifyUser(db, actor.id, { category: 'enrollment', eventKey: `enroll.worker_admitted:${enrollmentId}:${Number(postId)}`,
      title: `报名成功：${act.title}`, body: `岗位「${post.name}」已为你保留。`, link: `/activities/${activityId}` });
    return { enrollmentId, status: 'admitted', postId: Number(postId), second: false, effectiveAt: at };
  });
}

/* 旧志愿字段仍保留用于历史报名；新入口不再调用旧的志愿录取流程。 */
/* legacy applyWorker implementation moved below for historical tests. */
export function applyWorkerLegacy(db, actor, input) {
  const { activityId, firstPostId, secondPostId = null, experience = null } = input ?? {};
  return db.tx(() => {
    const act = loadActivity(db, activityId);
    assertOpenForEnroll(db, act, 'worker');

    const first = assertPostOfActivity(db, activityId, firstPostId, '第一志愿');
    ensure(first, '第一志愿为必选');
    if (secondPostId !== null && secondPostId !== undefined) {
      assertPostOfActivity(db, activityId, secondPostId, '第二志愿');
      ensure(secondPostId !== firstPostId, '第二志愿必须与第一志愿不同', 400, 'SAME_POST');
    }

    const seat = admittedSeat(db, activityId, actor.id);
    ensure(!seat, seat?.kind === 'participant'
      ? '你已被录取为本活动参与者，不能同时报名工作人员。请先退出参与者录取。'
      : '你已被录取为本活动工作人员，无需重复报名。', 409, 'SEAT_CONFLICT');

    const existing = db.one(
      "SELECT * FROM enrollments WHERE activity_id = ? AND student_id = ? AND kind = 'worker'",
      activityId, actor.id
    );
    if (existing) {
      ensure(['withdrawn', 'rejected'].includes(existing.status),
        '你已经报名过本活动的工作人员，如需调整请使用「修改志愿」', 409, 'ALREADY_APPLIED');
    }

    const at = nowIso();
    let enrollmentId;
    if (existing) {
      db.run(
        `UPDATE enrollments SET first_post_id = ?, second_post_id = ?, experience = ?, status = 'pending',
                eligibility = 'pending', eligibility_note = NULL, effective_at = ?, version = version + 1
          WHERE id = ?`,
        firstPostId, secondPostId ?? null, experience, at, existing.id
      );
      enrollmentId = existing.id;
    } else {
      const r = db.run(
        `INSERT INTO enrollments(activity_id, student_id, kind, first_post_id, second_post_id, experience,
                                 status, submitted_at, effective_at)
         VALUES(?,?, 'worker', ?,?,?, 'pending', ?,?)`,
        activityId, actor.id, firstPostId, secondPostId ?? null, experience, at, at
      );
      enrollmentId = Number(r.lastInsertRowid);
    }

    db.audit({
      actorId: actor.id, action: 'enroll.worker', targetType: 'enrollment', targetId: enrollmentId,
      detail: { activityId, firstPostId, secondPostId: secondPostId ?? null }
    });
    return { enrollmentId, status: 'pending', effectiveAt: at };
  });
}

/** 参与者报名：有名额即录取，满额进候补（按报名时间排序）。 */
export function applyParticipant(db, actor, input) {
  const { activityId } = input ?? {};
  return db.tx(() => {
    const act = loadActivity(db, activityId);
    assertOpenForEnroll(db, act, 'participant');
    ensure((act.participant_capacity ?? 0) > 0, '本活动未开放参与者报名', 409, 'NOT_APPLICABLE');

    const seat = admittedSeat(db, activityId, actor.id);
    ensure(!seat, seat?.kind === 'worker'
      ? '你已被录取为本活动工作人员，不能同时占参与者名额。请先退出工作人员录取。'
      : '你已被录取为本活动参与者，无需重复报名。', 409, 'SEAT_CONFLICT');

    const existing = db.one(
      "SELECT * FROM enrollments WHERE activity_id = ? AND student_id = ? AND kind = 'participant'",
      activityId, actor.id
    );
    if (existing) {
      ensure(['withdrawn', 'rejected'].includes(existing.status),
        '你已经报名过本活动的参与者', 409, 'ALREADY_APPLIED');
    }

    const admitted = db.one(
    "SELECT COUNT(*) AS n FROM enrollments WHERE activity_id = ? AND kind = 'participant' AND status = 'admitted'",
    activityId
  ).n;
  ensure(admitted < act.participant_capacity, '参与者名额已满', 409, 'CAPACITY_EXCEEDED');
  const at = nowIso();

    let enrollmentId;
    if (existing) {
      db.run(
        `UPDATE enrollments SET status = 'admitted', queue_seq = NULL, effective_at = ?, eligibility_note = NULL,
                version = version + 1 WHERE id = ?`,
        at, existing.id
      );
      enrollmentId = existing.id;
    } else {
      const r = db.run(
        `INSERT INTO enrollments(activity_id, student_id, kind, status, queue_seq, submitted_at, effective_at)
         VALUES(?,?, 'participant', 'admitted', NULL, ?,?)`,
        activityId, actor.id, at, at
      );
      enrollmentId = Number(r.lastInsertRowid);
    }

    // 即时抢票不保留工作人员候补记录；参与者成功后另一身份若仍有旧候补，作废它。
    {
      const workerWait = db.one(
        "SELECT * FROM enrollments WHERE activity_id = ? AND student_id = ? AND kind = 'worker' AND status IN ('pending','waitlisted')",
        activityId, actor.id
      );
      if (workerWait) {
        db.run(
          "UPDATE enrollments SET status = 'withdrawn', eligibility_note = ?, version = version + 1 WHERE id = ?",
          '已占参与者名额，工作人员候补资格失效', workerWait.id
        );
      }
    }

    notifyUser(db, actor.id, {
      category: 'enrollment',
      eventKey: `enroll.participant_admitted:${enrollmentId}`,
      title: `报名成功：${act.title}`,
      body: `${formatSchoolTime(act.start_at, schoolOffset(db))} · ${act.place}`,
      link: `/activities/${activityId}`
    });

    db.audit({
      actorId: actor.id, action: 'enroll.participant', targetType: 'enrollment', targetId: enrollmentId,
      detail: { activityId, admitted: true, realtime: true }
    });
    return { enrollmentId, status: 'admitted' };
  });
}

function nextQueueSeq(db, activityId, kind) {
  const row = db.one(
    'SELECT COALESCE(MAX(queue_seq), 0) AS n FROM enrollments WHERE activity_id = ? AND kind = ?',
    activityId, kind
  );
  return (row?.n ?? 0) + 1;
}

/** 修改志愿：以最后一次提交时间重新排序（12-2）。 */
export function updateVolunteers(db, actor, input) {
  const { enrollmentId, firstPostId, secondPostId = null, experience = null, expectedVersion } = input ?? {};
  return db.tx(() => {
    const e = db.one('SELECT * FROM enrollments WHERE id = ?', enrollmentId);
    ensure(e, '报名记录不存在', 404, 'ENROLLMENT_NOT_FOUND');
    ensure(e.student_id === actor.id, '只能修改自己的报名', 403, 'NOT_OWNER');
    ensure(e.kind === 'worker', '参与者报名没有志愿');
    ensure(e.version === expectedVersion, '报名已被更新，请刷新后重试', 409, 'VERSION_CONFLICT');
    ensure(e.status === 'pending', '已录取或已进入候补的报名不能改志愿', 409, 'INVALID_STATUS');

    assertPostOfActivity(db, e.activity_id, firstPostId, '第一志愿');
    if (secondPostId !== null && secondPostId !== undefined) {
      assertPostOfActivity(db, e.activity_id, secondPostId, '第二志愿');
      ensure(secondPostId !== firstPostId, '第二志愿必须与第一志愿不同', 400, 'SAME_POST');
    }

    const at = nowIso();
    db.run(
      `UPDATE enrollments SET first_post_id = ?, second_post_id = ?, experience = ?, effective_at = ?,
              version = version + 1 WHERE id = ?`,
      firstPostId, secondPostId ?? null, experience, at, enrollmentId
    );
    db.audit({
      actorId: actor.id, action: 'enroll.update_volunteers', targetType: 'enrollment', targetId: enrollmentId,
      detail: { firstPostId, secondPostId: secondPostId ?? null }
    });
    return { enrollmentId, effectiveAt: at, version: e.version + 1 };
  });
}

/** 资格核对：符合 / 不符合（不符合必须写原因）。核对不等于录取。 */
export function setEligibility(db, actor, input) {
  const { enrollmentId, eligibility, note = null, expectedVersion } = input ?? {};
  ensure(['ok', 'no'].includes(eligibility), '资格状态只能是符合或不符合');
  return db.tx(() => {
    const e = db.one('SELECT * FROM enrollments WHERE id = ?', enrollmentId);
    ensure(e, '报名记录不存在', 404, 'ENROLLMENT_NOT_FOUND');
    const act = loadActivity(db, e.activity_id);
    ensure(isManager(db, act, actor), '只有活动负责人可以核对资格', 403, 'NOT_OWNER');
    ensure(e.kind === 'worker', '参与者报名不做资格核对');
    ensure(e.version === expectedVersion, '报名已被更新，请刷新后重试', 409, 'VERSION_CONFLICT');
    ensure(e.status === 'pending', '已录取的报名不能再改资格', 409, 'INVALID_STATUS');
    if (eligibility === 'no') ensure(typeof note === 'string' && note.trim(), '不符合必须写明原因');

    db.run(
      "UPDATE enrollments SET eligibility = ?, eligibility_note = ?, version = version + 1 WHERE id = ?",
      eligibility, eligibility === 'no' ? note.trim() : null, enrollmentId
    );
    db.audit({
      actorId: actor.id, action: 'enroll.eligibility', targetType: 'enrollment', targetId: enrollmentId,
      detail: { eligibility, note: eligibility === 'no' ? note.trim() : null }
    });
    return { enrollmentId, eligibility, version: e.version + 1 };
  });
}

// ── 两轮分配预览 ────────────────────────────────────────────────────────

/** 生成时的输入摘要：岗位配置 + 全部报名行。任何一项变动都会让旧预览失效。 */
export function inputDigest(db, activityId) {
  const posts = db.all(
    'SELECT id, name, capacity, preset_minutes FROM posts WHERE activity_id = ? ORDER BY id', activityId);
  const rows = db.all(
    `SELECT id, student_id, kind, status, eligibility, first_post_id, second_post_id, effective_at, version
       FROM enrollments WHERE activity_id = ? ORDER BY id`, activityId);
  return JSON.stringify({ posts, rows });
}

const cmpEnroll = (a, b) => {
  const t = String(a.effective_at).localeCompare(String(b.effective_at));
  return t !== 0 ? t : a.id - b.id;
};

/**
 * 生成两轮分配预览。不占名额、不发消息、不改学生正式结果（21-C）。
 * 第一轮按第一志愿录满；第二轮只对仍有余位的岗位，从第二志愿补。
 */
export function generatePreview(db, actor, input) {
  const { activityId } = input ?? {};
  return db.tx(() => {
    const act = loadActivity(db, activityId);
    ensure(isManager(db, act, actor), '只有活动负责人可以生成分配预览', 403, 'NOT_OWNER');

    const posts = db.all('SELECT id, name, capacity FROM posts WHERE activity_id = ? ORDER BY id', activityId);
    const rows = db.all('SELECT * FROM enrollments WHERE activity_id = ? ORDER BY id', activityId);

    // 已占参与者名额的人不能同时被录为工作人员
    const participantSeats = new Set(
      rows.filter((r) => r.kind === 'participant' && r.status === 'admitted').map((r) => r.student_id)
    );
    const workerAdmitted = new Set(
      rows.filter((r) => r.kind === 'worker' && r.status === 'admitted').map((r) => r.student_id)
    );

    const candidates = rows
      .filter((r) => r.kind === 'worker' && r.status === 'pending' && r.eligibility === 'ok'
        && !participantSeats.has(r.student_id) && !workerAdmitted.has(r.student_id))
      .sort(cmpEnroll);

    const remaining = new Map(posts.map((p) => [p.id, p.capacity]));
    const assigned = [];
    const picked = new Set();

    for (const e of candidates) {
      if (!e.first_post_id) continue;
      const left = remaining.get(e.first_post_id) ?? 0;
      if (left > 0) {
        assigned.push({ enrollmentId: e.id, studentId: e.student_id, postId: e.first_post_id, round: 1, effectiveAt: e.effective_at });
        remaining.set(e.first_post_id, left - 1);
        picked.add(e.id);
      }
    }
    for (const e of candidates) {
      if (picked.has(e.id) || !e.second_post_id) continue;
      const left = remaining.get(e.second_post_id) ?? 0;
      if (left > 0) {
        assigned.push({ enrollmentId: e.id, studentId: e.student_id, postId: e.second_post_id, round: 2, effectiveAt: e.effective_at });
        remaining.set(e.second_post_id, left - 1);
        picked.add(e.id);
      }
    }

    const waitlisted = candidates
      .filter((e) => !picked.has(e.id))
      .map((e) => ({ enrollmentId: e.id, studentId: e.student_id, effectiveAt: e.effective_at }));

    const excluded = [];
    for (const r of rows) {
      if (r.kind !== 'worker' || r.status !== 'pending') continue;
      if (participantSeats.has(r.student_id)) {
        excluded.push({ enrollmentId: r.id, studentId: r.student_id, kind: 'conflict', reason: '该生已占本活动参与者名额' });
      } else if (workerAdmitted.has(r.student_id)) {
        excluded.push({ enrollmentId: r.id, studentId: r.student_id, kind: 'conflict', reason: '该生已是本活动工作人员' });
      } else if (r.eligibility === 'no') {
        excluded.push({ enrollmentId: r.id, studentId: r.student_id, kind: 'ineligible', reason: `资格不符：${r.eligibility_note ?? ''}` });
      } else if (r.eligibility !== 'ok') {
        excluded.push({ enrollmentId: r.id, studentId: r.student_id, kind: 'unchecked', reason: '资格尚未核对，不进入可公布名单' });
      }
    }

    const snapshot = {
      generatedAt: nowIso(),
      posts,
      assigned,
      waitlisted,
      excluded,
      summary: {
        postCount: posts.length,
        candidateCount: candidates.length,
        assignedCount: assigned.length,
        waitlistedCount: waitlisted.length,
        excludedCount: excluded.length
      }
    };

    const digest = inputDigest(db, activityId);
    db.run(
      "UPDATE allocation_previews SET status = 'superseded' WHERE activity_id = ? AND status = 'active' AND kind = 'regular'",
      activityId
    );
    const r = db.run(
      `INSERT INTO allocation_previews(activity_id, kind, snapshot, input_digest, status, created_by, created_at)
       VALUES(?, 'regular', ?, ?, 'active', ?, ?)`,
      activityId, JSON.stringify(snapshot), digest, actor.id, nowIso()
    );
    db.audit({
      actorId: actor.id, action: 'allocation.preview', targetType: 'activity', targetId: activityId,
      detail: snapshot.summary
    });
    return { previewId: Number(r.lastInsertRowid), snapshot };
  });
}

/**
 * 确认并公布。整批一次提交：任何一条容量或互斥冲突导致本批不生效。
 * 重复提交同一预览返回原结果，不重复占位（21-D）。
 */
export function confirmPreview(db, actor, input) {
  const { activityId, previewId } = input ?? {};
  return db.tx(() => {
    const act = loadActivity(db, activityId);
    ensure(isManager(db, act, actor), '只有活动负责人可以公布名单', 403, 'NOT_OWNER');

    const pv = db.one('SELECT * FROM allocation_previews WHERE id = ? AND activity_id = ?', previewId, activityId);
    ensure(pv, '预览不存在', 404, 'PREVIEW_NOT_FOUND');
    if (pv.status === 'confirmed') {
      return { previewId, alreadyConfirmed: true, ...JSON.parse(pv.snapshot).summary };
    }
    ensure(pv.status === 'active', '该预览已被新预览取代，请重新生成', 409, 'PREVIEW_SUPERSEDED');
    ensure(pv.input_digest === inputDigest(db, activityId),
      '预览生成后报名或资格有变化，名单已失效。请重新生成预览再公布。', 409, 'PREVIEW_STALE');

    const snap = JSON.parse(pv.snapshot);
    const at = nowIso();

    // 容量复核：已录取 + 本批分配，不得超过名额
    const perPost = new Map();
    for (const a of snap.assigned) perPost.set(a.postId, (perPost.get(a.postId) ?? 0) + 1);
    for (const [postId, add] of perPost) {
      const s = postStats(db, activityId, postId, at);
      ensure(s, '岗位不存在', 409, 'POST_GONE');
      ensure(s.admitted + add <= s.capacity,
        `岗位「${s.name}」名额不足：剩余 ${s.capacity - s.admitted}，本批拟录取 ${add}`, 409, 'CAPACITY_EXCEEDED');
    }

    // 互斥复核
    for (const a of snap.assigned) {
      const other = db.one(
        "SELECT id FROM enrollments WHERE activity_id = ? AND student_id = ? AND kind = 'participant' AND status = 'admitted'",
        activityId, a.studentId
      );
      ensure(!other, '有候选人已占参与者名额，本批不生效，请重新生成预览', 409, 'SEAT_CONFLICT');
    }

    for (const a of snap.assigned) {
      db.run(
        `UPDATE enrollments SET status = 'admitted', admitted_post_id = ?, admit_round = ?, queue_seq = NULL,
                version = version + 1 WHERE id = ? AND status = 'pending'`,
        a.postId, a.round, a.enrollmentId
      );
      notifyUser(db, a.studentId, {
        category: 'enrollment',
        eventKey: `enroll.worker_admitted:${a.enrollmentId}`,
        title: `已录取为工作人员：${act.title}`,
        body: `岗位已确定，请查看活动安排与工作人员群入口。`,
        link: `/activities/${activityId}`
      });
    }

    let seq = db.one('SELECT COALESCE(MAX(queue_seq),0) AS n FROM enrollments WHERE activity_id = ? AND kind = ?', activityId, 'worker').n;
    for (const w of snap.waitlisted) {
      seq += 1;
      db.run(
        "UPDATE enrollments SET status = 'waitlisted', queue_seq = ?, version = version + 1 WHERE id = ? AND status = 'pending'",
        seq, w.enrollmentId
      );
    }

    for (const x of snap.excluded) {
      db.run(
        "UPDATE enrollments SET status = 'rejected', eligibility_note = ?, version = version + 1 WHERE id = ? AND status = 'pending'",
        x.reason, x.enrollmentId
      );
    }

    db.run("UPDATE allocation_previews SET status = 'confirmed', confirmed_at = ? WHERE id = ?", at, previewId);
    db.audit({
      actorId: actor.id, action: 'allocation.confirm', targetType: 'activity', targetId: activityId,
      detail: { previewId, ...snap.summary }
    });

    return { previewId, alreadyConfirmed: false, ...snap.summary };
  });
}

// ── 退出与递补 ──────────────────────────────────────────────────────────

/** 把一条有效报名置为已退出，并按旧规则给候补顺位补位。调用方负责校验与开事务。 */
function withdrawCore(db, e, act, actor, extra = {}) {
  db.run("UPDATE enrollments SET status = 'withdrawn', version = version + 1 WHERE id = ?", e.id);
  db.audit({
    actorId: actor.id, action: 'enroll.withdraw', targetType: 'enrollment', targetId: e.id,
    detail: { activityId: e.activity_id, kind: e.kind, ...extra }
  });

  let backfilled = null;
  if (e.kind === 'participant' && e.status === 'admitted') {
    backfilled = backfillParticipant(db, e.activity_id, act);
  }
  // 工作人员也由系统补齐（博士 2026-12-14）：空出的岗位按候补顺位自动录取，
  // 不需要负责人一个个去发调剂。调剂只留给系统判不了的冲突。
  if (e.kind === 'worker' && e.status === 'admitted' && e.admitted_post_id) {
    backfilled = backfillWorker(db, e.activity_id, act, e.admitted_post_id, e.student_id);
  }

  return { enrollmentId: e.id, status: 'withdrawn', backfilled };
}

/**
 * 退出报名/录取。参与者录取者退出后，按候补顺序自动递补一人并通知。
 * 递补时跳过已占另一身份的人，跳过依据留在备注里供本人查看（12-6）。
 */
export function withdrawEnrollment(db, actor, input) {
  const { enrollmentId, expectedVersion } = input ?? {};
  return db.tx(() => {
    const e = db.one('SELECT * FROM enrollments WHERE id = ?', enrollmentId);
    ensure(e, '报名记录不存在', 404, 'ENROLLMENT_NOT_FOUND');
    const act = loadActivity(db, e.activity_id);
    ensure(e.student_id === actor.id || isManager(db, act, actor), '只能退出自己的报名', 403, 'NOT_OWNER');
    if (expectedVersion !== undefined) {
      ensure(e.version === expectedVersion, '报名已被更新，请刷新后重试', 409, 'VERSION_CONFLICT');
    }
    ensure(['pending', 'admitted', 'waitlisted'].includes(e.status), '该报名已不处于有效状态', 409, 'INVALID_STATUS');

    return withdrawCore(db, e, act, actor);
  });
}

/**
 * 学生本人取消报名（博士 2026-12-24）：
 * 仅报名截止前可取消——工作人员按「工作人员报名截止」、参与者按「参与者报名截止」分别判定。
 * 取消后按未报名处理：名额立即释放，活动页与「我的报名」不再显示已报名，可重新报名；
 * 数据库保留一条 withdrawn 记录用于留底，重新报名时复用该行（applyWorker / applyParticipant 已支持）。
 */
export function cancelEnrollment(db, actor, input) {
  const { enrollmentId } = input ?? {};
  return db.tx(() => {
    const e = db.one('SELECT * FROM enrollments WHERE id = ?', enrollmentId);
    ensure(e, '报名记录不存在', 404, 'ENROLLMENT_NOT_FOUND');
    ensure(e.student_id === actor.id, '只能取消自己的报名', 403, 'NOT_OWNER');
    ensure(['pending', 'admitted', 'waitlisted'].includes(e.status),
      '该报名已不处于有效状态，无需取消', 409, 'INVALID_STATUS');
    const act = loadActivity(db, e.activity_id);

    const deadline = effectiveEnrollmentDeadline(db, act, e.kind);
    if (deadline !== null && Date.now() >= deadline) {
      ensure(false, `${deadlineLabel(e.kind)}已于 ${formatSchoolTime(new Date(deadline).toISOString(), schoolOffset(db))} 截止，不能再取消报名`, 409, 'ENROLL_CLOSED');
    }

    return withdrawCore(db, e, act, actor, { via: 'self_cancel' });
  });
}

function backfillParticipant(db, activityId, act) {
  for (;;) {
    const next = db.one(
      `SELECT * FROM enrollments WHERE activity_id = ? AND kind = 'participant' AND status = 'waitlisted'
        ORDER BY COALESCE(queue_seq, 999999), effective_at, id LIMIT 1`,
      activityId
    );
    if (!next) return null;

    const conflict = db.one(
      "SELECT 1 AS x FROM enrollments WHERE activity_id = ? AND student_id = ? AND kind = 'worker' AND status = 'admitted'",
      activityId, next.student_id
    );
    if (conflict) {
      db.run(
        "UPDATE enrollments SET status = 'withdrawn', eligibility_note = ?, version = version + 1 WHERE id = ?",
        '递补时发现已占工作人员名额，跳过', next.id
      );
      continue;
    }

    db.run(
      "UPDATE enrollments SET status = 'admitted', admit_round = 0, queue_seq = NULL, version = version + 1 WHERE id = ?",
      next.id
    );
    notifyUser(db, next.student_id, {
      category: 'enrollment',
      eventKey: `enroll.participant_backfill:${next.id}`,
      title: `你已递补为参与者：${act.title}`,
      body: `有人退出，按候补顺序轮到你。活动时间与地点请查看活动页。`,
      link: `/activities/${activityId}`
    });
    db.audit({
      actorId: null, action: 'enroll.backfill', targetType: 'enrollment', targetId: next.id,
      detail: { activityId }
    });
    return { enrollmentId: next.id, studentId: next.student_id };
  }
}

/**
 * 工作人员空岗补齐：只从「候补且资格符合」的报名里按顺位取一人，补到空出的岗位上。
 * 优先取第一志愿就是该岗位的人（他本来就要来这个岗），没有再退到第二志愿填了它的人。
 * 补上的人不算「第几轮录取」，admit_round 记 0，和参与者递补保持同一口径。
 */
function backfillWorker(db, activityId, act, postId, withdrewStudentId) {
  const pick = (column) => db.all(
    `SELECT * FROM enrollments
      WHERE activity_id = ? AND kind = 'worker' AND status = 'waitlisted'
        AND eligibility = 'ok' AND student_id <> ? AND ${column} = ?
      ORDER BY COALESCE(queue_seq, 999999), effective_at, id`,
    activityId, withdrewStudentId, postId
  ).find((row) => !db.one(
    "SELECT 1 AS x FROM enrollments WHERE activity_id = ? AND student_id = ? AND status = 'admitted'",
    activityId, row.student_id
  ));

  const next = pick('first_post_id') ?? pick('second_post_id');
  if (!next) return null;

  db.run(
    `UPDATE enrollments SET status = 'admitted', admitted_post_id = ?, admit_round = 0,
            queue_seq = NULL, version = version + 1 WHERE id = ?`,
    postId, next.id
  );
  const post = db.one('SELECT name FROM posts WHERE id = ?', postId);
  notifyUser(db, next.student_id, {
    category: 'enrollment',
    eventKey: `enroll.worker_backfill:${next.id}`,
    title: `你已递补为工作人员：${act.title}`,
    body: `岗位「${post?.name ?? '—'}」空出一个名额，按候补顺序轮到你。请查看活动安排。`,
    link: `/activities/${activityId}`
  });
  db.audit({
    actorId: null, action: 'enroll.worker_backfill', targetType: 'enrollment', targetId: next.id,
    detail: { activityId, postId }
  });
  return { enrollmentId: next.id, studentId: next.student_id, postId };
}

// ── 查询 ────────────────────────────────────────────────────────────────
/** 我的报名：按活动汇总身份、志愿、当前结果。 */
export function listMine(db, actor) {
  const rows = db.all(
    `SELECT e.*, a.title, a.place, a.place_note, a.start_at, a.end_at, a.status AS activity_status
       FROM enrollments e JOIN activities a ON a.id = e.activity_id
      WHERE e.student_id = ?
      ORDER BY a.start_at DESC`,
    actor.id
  );
  if (rows.length === 0) return [];
  const postIds = [...new Set(rows.flatMap((r) => [r.first_post_id, r.second_post_id, r.admitted_post_id, r.second_admitted_post_id]).filter(Boolean))];
  const posts = postIds.length === 0 ? [] : db.all(
    `SELECT id, name, duties, requirements, preset_minutes, work_start, work_end FROM posts WHERE id IN (${postIds.map(() => '?').join(',')})`,
    ...postIds
  );
  const byId = new Map(posts.map((p) => [p.id, p]));
  const offset = schoolOffset(db);
  return rows.map((r) => ({
    enrollmentId: r.id,
    activityId: r.activity_id,
    title: r.title,
    activityStatus: r.activity_status,
    kind: r.kind,
    status: r.status,
    effectiveAt: r.effective_at,
    queueSeq: r.queue_seq,
    admitRound: r.admit_round,
    firstPost: r.first_post_id ? byId.get(r.first_post_id) ?? null : null,
    secondPost: r.second_post_id ? byId.get(r.second_post_id) ?? null : null,
    secondAdmittedPost: r.second_admitted_post_id ? byId.get(r.second_admitted_post_id) ?? null : null,
    admittedPost: r.admitted_post_id ? byId.get(r.admitted_post_id) ?? null : null,
    eligibilityNote: r.eligibility_note,
    startText: formatSchoolTime(r.start_at, offset),
    endText: formatSchoolTime(r.end_at, offset),
    place: r.place,
    placeNote: r.place_note
  }));
}

/** 负责人看名单：默认按岗位分组。 */
export function listEnrollments(db, actor, activityId) {
  const act = loadActivity(db, activityId);
  ensure(isManager(db, act, actor), '只能查看本人负责活动的报名', 403, 'NOT_OWNER');
  const rows = db.all(
    `SELECT e.*, u.name, u.student_no, u.class_name
       FROM enrollments e JOIN users u ON u.id = e.student_id
      WHERE e.activity_id = ?
      ORDER BY e.kind, COALESCE(e.queue_seq, 0), e.effective_at, e.id`,
    activityId
  );
  return {
    activityId,
    stats: activityStats(db, activityId),
    workers: rows.filter((r) => r.kind === 'worker'),
    participants: rows.filter((r) => r.kind === 'participant')
  };
}

/** 查看一条报名详情（含能力说明），负责人或本人可看。 */
export function enrollmentDetail(db, actor, enrollmentId) {
  const e = db.one('SELECT * FROM enrollments WHERE id = ?', enrollmentId);
  ensure(e, '报名记录不存在', 404, 'ENROLLMENT_NOT_FOUND');
  const act = loadActivity(db, e.activity_id);
  ensure(e.student_id === actor.id || isManager(db, act, actor), '无权查看该报名', 403, 'NOT_OWNER');
  const posts = db.all('SELECT id, name, duties, requirements, preset_minutes, work_start, work_end FROM posts WHERE activity_id = ?', e.activity_id);
  const byId = new Map(posts.map((p) => [p.id, p]));
  return {
    ...e,
    firstPost: e.first_post_id ? byId.get(e.first_post_id) ?? null : null,
    secondPost: e.second_post_id ? byId.get(e.second_post_id) ?? null : null,
    admittedPost: e.admitted_post_id ? byId.get(e.admitted_post_id) ?? null : null
  };
}
