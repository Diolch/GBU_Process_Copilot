// 调剂邀请
//
// 依据 12-4 与 21-E。这是整套系统里唯一「学生的同意是必要环节」的录取路径：
// 常规两轮录取由负责人公布，调剂必须学生自己接受，不能用已读、不能代点。
//
// 四条硬规则，全部落在事务里：
//   1. 只向本活动「未录取的工作人员候补」发邀请，不改动已录取岗位，不强制转参与者。
//   2. 邀请期间预留一个岗位名额，计入容量占用——所以别人算剩余时看得到它被占着。
//   3. 截止时间必填，且不得晚于该岗位工作开始。
//   4. 拒绝、撤销、到期、活动取消都释放预留；拒绝与撤销后学生仍回到原候补排序。
//
// 未回应不等于接受：到期即 expired，不做默认接受。

import { ensure, nowIso } from '../core/db.mjs';
import { notifyUser } from '../core/notify.mjs';
import { hasRole } from './applications.mjs';
import { postStats } from './recruitment.mjs';
import { toUtcIso, parseSchoolTime, formatSchoolTime, DEFAULT_TZ_OFFSET } from './school-time.mjs';

function schoolOffset(db) {
  const v = db.rule('school.timezone_offset');
  return typeof v === 'string' && v ? v : DEFAULT_TZ_OFFSET;
}

function loadActivity(db, activityId) {
  const act = db.one('SELECT * FROM activities WHERE id = ?', activityId);
  ensure(act, '活动不存在', 404, 'ACTIVITY_NOT_FOUND');
  return act;
}

function isManager(db, act, actor) {
  return act.owner_id === actor.id || hasRole(db, actor.id, 'admin');
}

/** 岗位工作开始的绝对时刻：有单列的作业开始就按它算，否则退回活动开始时间。 */
export function postStartAt(db, act, post) {
  const offset = schoolOffset(db);
  if (!post.work_start) return parseSchoolTime(act.start_at);
  const day = formatSchoolTime(act.start_at, offset).slice(0, 10);
  return parseSchoolTime(`${day}T${post.work_start}`, offset);
}

/** 惰性过期：读取或写入前先把到期的待答邀请置为过期并释放预留。不用定时器。 */
export function expireInvitations(db, activityId = null) {
  const at = nowIso();
  if (activityId === null) {
    return db.run(
      "UPDATE invitations SET status = 'expired', responded_at = ? WHERE status = 'pending' AND deadline <= ?",
      at, at
    ).changes;
  }
  return db.run(
    `UPDATE invitations SET status = 'expired', responded_at = ?
      WHERE status = 'pending' AND deadline <= ?
        AND enrollment_id IN (SELECT id FROM enrollments WHERE activity_id = ?)`,
    at, at, activityId
  ).changes;
}

/** 学生看到的邀请内容：岗位、职责、能力要求、工作时段、期限（21-E）。 */
function invitationPayload(db, inv, offset) {
  const e = db.one('SELECT * FROM enrollments WHERE id = ?', inv.enrollment_id);
  const act = loadActivity(db, e.activity_id);
  const post = db.one('SELECT * FROM posts WHERE id = ?', inv.post_id);
  return {
    invitationId: inv.id,
    enrollmentId: inv.enrollment_id,
    activityId: act.id,
    activityTitle: act.title,
    place: act.place,
    placeNote: act.place_note,
    activityStartText: formatSchoolTime(act.start_at, offset),
    postId: post?.id ?? null,
    postName: post?.name ?? null,
    duties: post?.duties ?? null,
    requirements: post?.requirements ?? null,
    presetMinutes: post?.preset_minutes ?? null,
    workStart: post?.work_start ?? null,
    workEnd: post?.work_end ?? null,
    deadline: inv.deadline,
    deadlineText: formatSchoolTime(inv.deadline, offset),
    status: inv.status,
    version: inv.version
  };
}

/**
 * 发出调剂邀请。
 * 只能对未录取的工作人员候补发；必须有剩余名额；截止时间不得晚于岗位工作开始。
 */
export function sendInvitation(db, actor, input) {
  const { enrollmentId, postId, deadline, note = null } = input ?? {};
  return db.tx(() => {
    expireInvitations(db);

    const e = db.one('SELECT * FROM enrollments WHERE id = ?', enrollmentId);
    ensure(e, '报名记录不存在', 404, 'ENROLLMENT_NOT_FOUND');
    ensure(e.kind === 'worker', '调剂只针对工作人员报名；参与者按报名顺序录取，不走调剂', 400, 'NOT_WORKER');
    const act = loadActivity(db, e.activity_id);
    ensure(isManager(db, act, actor), '只有活动负责人可以提出调剂', 403, 'NOT_OWNER');
    ensure(e.status === 'waitlisted', '只能向尚未录取的候补工作人员提出调剂', 409, 'NOT_WAITLISTED');

    const post = db.one('SELECT * FROM posts WHERE id = ? AND activity_id = ?', postId, e.activity_id);
    ensure(post, '岗位不属于本活动', 400, 'POST_NOT_IN_ACTIVITY');

    const deadlineUtc = toUtcIso(deadline, schoolOffset(db));
    ensure(deadlineUtc, '必须设置明确的答复截止时间');
    ensure(parseSchoolTime(deadlineUtc) > Date.now(), '答复截止时间必须晚于当前时刻', 400, 'DEADLINE_PASSED');

    const limitMs = postStartAt(db, act, post);
    ensure(parseSchoolTime(deadlineUtc) <= limitMs,
      `答复截止时间不能晚于该岗位工作开始（${formatSchoolTime(new Date(limitMs).toISOString(), schoolOffset(db))}）`,
      400, 'DEADLINE_AFTER_WORK');

    const stats = postStats(db, e.activity_id, postId);
    ensure(stats.remaining > 0,
      `岗位「${stats.name}」已无名额可预留（名额 ${stats.capacity}，已录取 ${stats.admitted}，已预留 ${stats.reserved}）`,
      409, 'NO_CAPACITY');

    // 同人同活动已有待答邀请时，必须先撤销旧版再发新版
    const existing = db.one("SELECT id FROM invitations WHERE enrollment_id = ? AND status = 'pending'", enrollmentId);
    ensure(!existing, '该学生已有一份待确认的调剂。变更调剂须先撤销旧的，再重新提出。', 409, 'PENDING_EXISTS');

    const at = nowIso();
    const r = db.run(
      `INSERT INTO invitations(enrollment_id, post_id, deadline, status, created_by, created_at, note)
       VALUES(?,?,?, 'pending', ?,?,?)`,
      enrollmentId, postId, deadlineUtc, actor.id, at, note
    );
    const invitationId = Number(r.lastInsertRowid);

    notifyUser(db, e.student_id, {
      category: 'invitation',
      eventKey: `invite.sent:${invitationId}`,
      title: `岗位调剂待你确认：${act.title}`,
      body: `岗位「${post.name}」，请在 ${formatSchoolTime(deadlineUtc, schoolOffset(db))} 前于「我的报名」中选择接受或拒绝。未回应视为未接受。`,
      link: `/my/enrollments`
    });

    db.audit({
      actorId: actor.id, action: 'invitation.send', targetType: 'invitation', targetId: invitationId,
      detail: { enrollmentId, postId, deadline: deadlineUtc }
    });
    return { invitationId, status: 'pending', deadline: deadlineUtc, remainingAfterReserve: stats.remaining - 1 };
  });
}

/**
 * 学生答复。接受后再次校验邀请、身份与名额；原预留转为录取，不新增第二份占位。
 */
export function respondInvitation(db, actor, input) {
  const { invitationId, accept, expectedVersion } = input ?? {};
  return db.tx(() => {
    expireInvitations(db);

    const inv = db.one('SELECT * FROM invitations WHERE id = ?', invitationId);
    ensure(inv, '调剂不存在', 404, 'INVITATION_NOT_FOUND');
    const e = db.one('SELECT * FROM enrollments WHERE id = ?', inv.enrollment_id);
    ensure(e && e.student_id === actor.id, '只能答复发给自己的调剂', 403, 'NOT_OWNER');

    if (inv.status === 'pending') {
      ensure(inv.deadline > nowIso(), '该调剂已过期，不能答复', 409, 'INVITATION_EXPIRED');
    }
    if (expectedVersion !== undefined) {
      ensure(inv.version === expectedVersion, '调剂已更新，请刷新后重试', 409, 'VERSION_CONFLICT');
    }
    if (inv.status !== 'pending') {
      // 重复答复同一结果时返回原结果，不重复处理
      if (inv.status === 'accepted' && accept) return { invitationId, status: 'accepted', alreadyHandled: true };
      if (inv.status === 'declined' && !accept) return { invitationId, status: 'declined', alreadyHandled: true };
      ensure(false, `该调剂已${inv.status === 'revoked' ? '被撤销' : inv.status === 'expired' ? '过期' : '处理过'}，不能再次答复`, 409, 'INVALID_STATUS');
    }

    const act = loadActivity(db, e.activity_id);
    const at = nowIso();

    if (!accept) {
      db.run("UPDATE invitations SET status = 'declined', responded_at = ?, version = version + 1 WHERE id = ?", at, invitationId);
      // 仍回到原候补：effective_at 未变，排序依据保留
      db.audit({
        actorId: actor.id, action: 'invitation.decline', targetType: 'invitation', targetId: invitationId,
        detail: { enrollmentId: e.id }
      });
      return { invitationId, status: 'declined', releasedReserve: true };
    }

    // 已占另一身份时：不静默双录，也不自动取消原身份；邀请失效并释放预留
    const otherSeat = db.one(
      "SELECT id, kind FROM enrollments WHERE activity_id = ? AND student_id = ? AND status = 'admitted' AND id <> ?",
      e.activity_id, e.student_id, e.id
    );
    if (otherSeat) {
      db.run("UPDATE invitations SET status = 'revoked', responded_at = ?, version = version + 1 WHERE id = ?", at, invitationId);
      db.audit({
        actorId: actor.id, action: 'invitation.invalid_seat', targetType: 'invitation', targetId: invitationId,
        detail: { enrollmentId: e.id, conflictKind: otherSeat.kind }
      });
      return {
        invitationId, status: 'revoked', accepted: false, reason: 'seat_conflict',
        message: otherSeat.kind === 'participant'
          ? '你已占本活动参与者名额，不能同时接受工作人员调剂。请先按退出流程处理参与者身份。'
          : '你已占本活动其他录取身份，不能重复占位。'
      };
    }

    const stats = postStats(db, e.activity_id, inv.post_id, at);
    ensure(stats, '岗位不存在', 409, 'POST_GONE');
    ensure(stats.admitted + 1 <= stats.capacity,
      `岗位「${stats.name}」名额已满，无法接受该邀请。请联系活动负责人。`, 409, 'CAPACITY_EXCEEDED');
    ensure(e.status === 'waitlisted', '该报名已不处于可录取状态', 409, 'INVALID_STATUS');

    db.run("UPDATE invitations SET status = 'accepted', responded_at = ?, version = version + 1 WHERE id = ?", at, invitationId);
    db.run(
      `UPDATE enrollments SET status = 'admitted', admitted_post_id = ?, admit_round = 3, queue_seq = NULL,
              version = version + 1 WHERE id = ?`,
      inv.post_id, e.id
    );

    notifyUser(db, e.student_id, {
      category: 'enrollment',
      eventKey: `invite.accepted:${invitationId}`,
      title: `已接受调剂：${act.title}`,
      body: '岗位已确定，请查看活动安排与工作人员群入口。',
      link: `/activities/${act.id}`
    });
    db.audit({
      actorId: actor.id, action: 'invitation.accept', targetType: 'invitation', targetId: invitationId,
      detail: { enrollmentId: e.id, postId: inv.post_id }
    });
    return { invitationId, status: 'accepted', accepted: true, enrollmentId: e.id, postId: inv.post_id };
  });
}

/** 负责人撤销邀请。释放预留，学生回到原候补排序。 */
export function revokeInvitation(db, actor, input) {
  const { invitationId, reason } = input ?? {};
  return db.tx(() => {
    const inv = db.one('SELECT * FROM invitations WHERE id = ?', invitationId);
    ensure(inv, '调剂不存在', 404, 'INVITATION_NOT_FOUND');
    const e = db.one('SELECT * FROM enrollments WHERE id = ?', inv.enrollment_id);
    const act = loadActivity(db, e.activity_id);
    ensure(isManager(db, act, actor), '只有活动负责人可以撤销邀请', 403, 'NOT_OWNER');
    ensure(inv.status === 'pending', '只能撤销待答复的邀请', 409, 'INVALID_STATUS');
    ensure(typeof reason === 'string' && reason.trim(), '撤销邀请必须填写原因');

    const at = nowIso();
    db.run("UPDATE invitations SET status = 'revoked', responded_at = ?, version = version + 1 WHERE id = ?", at, invitationId);
    notifyUser(db, e.student_id, {
      category: 'invitation',
      eventKey: `invite.revoked:${invitationId}`,
      title: `调剂邀请已撤销：${act.title}`,
      body: `原因：${reason.trim()}。你仍在候补中，如有空位会再联系。`,
      link: `/my/enrollments`
    });
    db.audit({
      actorId: actor.id, action: 'invitation.revoke', targetType: 'invitation', targetId: invitationId,
      detail: { reason: reason.trim() }
    });
    return { invitationId, status: 'revoked', releasedReserve: true };
  });
}

/** 学生的待答邀请（含岗位职责、能力要求、时限）。 */
export function listForStudent(db, actor) {
  expireInvitations(db);
  const offset = schoolOffset(db);
  const rows = db.all(
    `SELECT i.* FROM invitations i
       JOIN enrollments e ON e.id = i.enrollment_id
      WHERE e.student_id = ? AND i.status = 'pending'
      ORDER BY i.deadline`,
    actor.id
  );
  return rows.map((inv) => invitationPayload(db, inv, offset));
}

/** 负责人看的邀请管理区：待答复、已接受、已拒绝、已撤销、已过期及失效原因。 */
export function listForActivity(db, actor, activityId) {
  const act = loadActivity(db, activityId);
  ensure(isManager(db, act, actor), '只能查看本人负责活动的邀请', 403, 'NOT_OWNER');
  expireInvitations(db, activityId);
  const offset = schoolOffset(db);
  const rows = db.all(
    `SELECT i.* FROM invitations i
       JOIN enrollments e ON e.id = i.enrollment_id
      WHERE e.activity_id = ?
      ORDER BY i.created_at DESC`,
    activityId
  );
  return rows.map((inv) => {
    const base = invitationPayload(db, inv, offset);
    const e = db.one('SELECT student_id FROM enrollments WHERE id = ?', inv.enrollment_id);
    const u = db.one('SELECT name, student_no FROM users WHERE id = ?', e.student_id);
    return { ...base, studentName: u?.name ?? null, studentNo: u?.student_no ?? null };
  });
}
