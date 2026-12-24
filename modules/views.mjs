// 接口视图装配
//
// 放在这一层的原因：路由只负责解析参数与返回，不该知道「剩余名额怎么算」「群入口谁能看」。
// 这些判断散进路由后，同一条规则会在多个接口里各写一遍，改一次要改好几处。

import { publicView, groupLinkFor } from './publications.mjs';
import { AppError, ensure, nowIso } from '../core/db.mjs';
import { validatePlanForm } from './plan-form.mjs';
import {
  submitApplication, listMine as listMyApplications, listPendingFor,
  withdraw as withdrawApplication, resubmit as resubmitApplication,
  restore as restoreApplication,
  startRevision, submitRevision, cancelRevision
} from './applications.mjs';
import { publishActivity, approvedVersion } from './publications.mjs';
import { summary as hoursSummary, ledgerOf, sourceDetails } from './hours.mjs';
import { hasRole, isTeacher } from './applications.mjs';
import {
  applyWorker, applyParticipant, postStats, activityStats, listMine as listMyEnrollments,
  effectiveEnrollmentDeadline, listEnrollments, setEligibility, generatePreview, confirmPreview,
  inputDigest
} from './recruitment.mjs';
import {
  listForStudent, listForActivity, sendInvitation, revokeInvitation, postStartAt
} from './invitations.mjs';
import { attendanceSummary } from './attendance.mjs';
import { checkinWindow, checkinState, notCheckedInCounts } from './checkin.mjs';
import {
  formatSchoolTime, formatSchoolRange, parseSchoolTime, toSchoolInput, DEFAULT_TZ_OFFSET
} from './school-time.mjs';
import { splitProcess, processHints } from './text-steps.mjs';
import { savePlanFile, validatePlanFile, withPoster, posterVersionRow, publicPosterRow } from './application-files.mjs';

function offsetOf(db) {
  const v = db.rule('school.timezone_offset');
  return typeof v === 'string' && v ? v : DEFAULT_TZ_OFFSET;
}

/** Published activities that have not ended, latest start first. */
export function listPublic(db) {
  const offset = offsetOf(db);
  const at = nowIso();
  const now = Date.parse(at);
  const rows = db.all(
    `SELECT id, title, place, place_note, start_at, end_at, category_code
       FROM activities WHERE status = 'published' AND end_at > ?
      ORDER BY start_at DESC, id DESC`,
    at
  );
  return rows.map((r) => {
    const stats = activityStats(db, r.id, at);
    const participantRemaining = Math.max(0, stats.participantRemaining);
    const workerRemaining = stats.posts.reduce((n, p) => n + Math.max(0, p.remaining), 0);
    const workerDeadline = effectiveEnrollmentDeadline(db, r, 'worker');
    const participantDeadline = effectiveEnrollmentDeadline(db, r, 'participant');
    const workerClosed = workerDeadline !== null && now >= workerDeadline;
    const participantClosed = participantDeadline !== null && now >= participantDeadline;
    const workerStopped = workerRemaining === 0 || workerClosed;
    const participantStopped = participantRemaining === 0 || participantClosed;
    const stopped = workerStopped && participantStopped;
    const nextDeadlines = [];
    if (!workerStopped && workerDeadline !== null) nextDeadlines.push(workerDeadline);
    if (!participantStopped && participantDeadline !== null) nextDeadlines.push(participantDeadline);
    const nextDeadline = nextDeadlines.length ? Math.min(...nextDeadlines) : null;
    return {
      activityId: r.id,
      posterUrl: publicPosterRow(db, r.id, at) ? `/api/activities/${r.id}/poster` : null,
      title: r.title,
      place: r.place,
      placeNote: r.place_note,
      startText: formatSchoolTime(r.start_at, offset),
      endText: formatSchoolTime(r.end_at, offset),
      endAt: r.end_at,
      timeText: formatSchoolRange(r.start_at, r.end_at, offset),
      categoryCode: r.category_code,
      ...enrollInfo(db, r.start_at, offset, r.end_at, now),
      recruitmentStopped: stopped,
      recruitmentStatus: stopped ? '停止招募' : '正在招募',
      workerRecruitmentStopped: workerStopped,
      participantRecruitmentStopped: participantStopped,
      recruitmentUntil: nextDeadline === null ? null : new Date(nextDeadline).toISOString(),
      recruitmentRemainingMinutes: stopped || nextDeadline === null ? null : Math.ceil((nextDeadline - now) / 60000),
      participant: {
        capacity: stats.participantCapacity,
        admitted: stats.participantAdmitted,
        remaining: participantRemaining
      },
      worker: {
        capacity: stats.posts.reduce((n, p) => n + p.capacity, 0),
        admitted: stats.workerSeats,
        remaining: workerRemaining
      }
    };
  });
}

/** 单一报名身份的截止信息（工作人员、参与者各读各的规则）。 */
function kindEnrollInfo(db, startAt, endAt, offset, now, kind) {
  const hours = kind === 'worker'
    ? db.rule('enrollment.worker_close_hours_before_start')
    : db.rule('enrollment.participant_close_hours_before_start');
  const deadline = effectiveEnrollmentDeadline(db, { start_at: startAt, end_at: endAt }, kind);
  if (deadline === null) {
    return { text: '不设报名截止（按活动开始时间为准）', hours: null, closed: false, deadline: null };
  }
  return {
    text: formatSchoolTime(new Date(deadline).toISOString(), offset),
    hours: Number.isInteger(hours) ? hours : null,
    closed: now >= deadline,
    deadline
  };
}

/**
 * 报名截止的对外说明。
 * 截止时点来自规则表：工作人员与参与者分别按各自规则计算，互不覆盖；
 * 旧字段保留为参与者口径的兼容值，按身份的判断用 workerEnroll* / participantEnroll*。
 */
function enrollInfo(db, startAt, offset, endAt, now = Date.now()) {
  const w = kindEnrollInfo(db, startAt, endAt, offset, now, 'worker');
  const p = kindEnrollInfo(db, startAt, endAt, offset, now, 'participant');
  return {
    enrollDeadlineText: p.text,
    enrollDeadlineHours: p.hours,
    enrollClosed: w.closed && p.closed,
    workerEnrollDeadlineText: w.text,
    workerEnrollDeadlineHours: w.hours,
    workerEnrollClosed: w.closed,
    participantEnrollDeadlineText: p.text,
    participantEnrollDeadlineHours: p.hours,
    participantEnrollClosed: p.closed
  };
}

/** 活动详情：公开内容 + 岗位剩余 + 本人报名状态 + 录取后才可见的群入口。 */
export function publicActivity(db, activityId, user) {
  const view = publicView(db, activityId);
  if (!view) return null;
  view.posterUrl = publicPosterRow(db, activityId) ? `/api/activities/${activityId}/poster` : null;

  // 岗位直接从库里取，不再拿公开快照去「按 id 合并」——
  // 快照里没有 id（公开白名单本来就不该暴露内部编号），合并结果就是一堆没有 postId 的行，
  // 前端志愿下拉的 value 变成 undefined，工作人员报名必然失败。这是实测出来的。
  view.posts = db.all(
    `SELECT id, name, duties, requirements, work_start, work_end, preset_minutes, capacity
       FROM posts WHERE activity_id = ? ORDER BY id`,
    activityId
  ).map((p) => {
    const s = postStats(db, activityId, p.id);
    return {
      postId: p.id,
      name: p.name,
      duties: p.duties,
      requirements: p.requirements ?? null,
      workStart: p.work_start,
      workEnd: p.work_end,
      presetMinutes: Number.isInteger(p.preset_minutes) ? p.preset_minutes : s.presetMinutes,
      capacity: p.capacity,
      admitted: s.admitted,
      reserved: s.reserved,
      remaining: s.remaining
    };
  });

  const stats = activityStats(db, activityId);
  const result = {
    ...view,
    ...enrollInfo(db, view.startAt, offsetOf(db), view.endAt),
    timeText: formatSchoolRange(view.startAt, view.endAt, offsetOf(db)),
    processSteps: splitProcess(view.process),
    participant: {
      capacity: stats.participantCapacity,
      admitted: stats.participantAdmitted,
      waitlisted: stats.participantWaitlisted,
      remaining: Math.max(0, stats.participantRemaining)
    },
    myEnrollments: [],
    groupLink: null
  };

  if (user) {
    // 已取消（withdrawn）的报名按未报名处理：活动页不再把它当成「你已报名」。
    const mine = db.all(
      'SELECT * FROM enrollments WHERE activity_id = ? AND student_id = ? ORDER BY id',
      activityId, user.id
    ).filter((row) => row.status !== 'withdrawn');
    result.myEnrollments = mine.map((row) => ({
      enrollmentId: row.id,
      kind: row.kind,
      status: row.status,
      queueSeq: row.queue_seq,
      admittedPostId: row.admitted_post_id,
      secondAdmittedPostId: row.second_admitted_post_id,
      firstPostId: row.first_post_id,
      secondPostId: row.second_post_id
    }));
    result.myEnrollment = result.myEnrollments[result.myEnrollments.length - 1] ?? null;
    const admitted = mine.find((row) => row.status === 'admitted');
    if (admitted) {
      result.groupLink = groupLinkFor(db, activityId, admitted.kind);
    }
  }
  return result;
}

/** 报名：kind=worker 需要志愿岗位，kind=participant 不需要。 */
export function applyToActivity(db, user, activityId, body) {
  if (body?.kind === 'worker') {
    return applyWorker(db, user, {
      activityId,
      postId: Number(body.postId ?? body.firstPostId)
    });
  }
  if (body?.kind === 'participant') {
    return applyParticipant(db, user, { activityId });
  }
  throw new AppError('BAD_KIND', '请选择报名类型：工作人员或参与者', 400);
}

/** 我的报名：在招募模块的结果上补群入口、签到状态与「取消报名」是否可用。 */
export function myEnrollments(db, user) {
  const offset = offsetOf(db);
  const now = Date.now();
  const activeStatuses = new Set(['pending', 'admitted', 'waitlisted']);
  // 已取消（withdrawn）按未报名处理：不出现在「我的报名」里。
  const items = listMyEnrollments(db, user).filter((it) => it.status !== 'withdrawn');
  return items.map((it) => {
    // 签到状态：该学生在这项活动里的现场签到/签退（source='web'）是否有有效记录。
    // 无论是否在时间窗内都展示状态，学生能在「我的报名」里看到自己签没签到。
    let checkin = { checkedIn: false, checkedOut: false };
    if (it.status === 'admitted') {
      const row = db.one(
        `SELECT
           SUM(CASE WHEN kind='check_in' THEN 1 ELSE 0 END) AS ins,
           SUM(CASE WHEN kind='check_out' THEN 1 ELSE 0 END) AS outs
         FROM attendance_events
         WHERE source='web' AND activity_id = ? AND student_id = ?
           AND superseded_by IS NULL AND status = 'valid'`,
        it.activityId, user.id
      );
      checkin = { checkedIn: (row?.ins ?? 0) > 0, checkedOut: (row?.outs ?? 0) > 0 };
    }
    // 取消报名：仅有效报名、且未过该身份（工作人员/参与者）的报名截止时间。
    const act = db.one(
      `SELECT start_at, end_at, checkin_open_before, checkin_open_after,
              checkout_open_before, checkout_open_after
         FROM activities WHERE id = ?`,
      it.activityId
    );
    const deadline = act ? effectiveEnrollmentDeadline(db, act, it.kind) : null;
    const cancelable = activeStatuses.has(it.status) && (deadline === null || now < deadline);
    // 签到状态何时展示：签到窗口已开始（开放签到后）。简化详情页据此决定是否显示签到/签退状态。
    const win = act ? checkinWindow(db, act) : null;
    const checkinStarted = !!win && now >= win.checkin[0];
    return {
      ...it,
      groupLink: it.status === 'admitted' ? groupLinkFor(db, it.activityId, it.kind) : null,
      checkin,
      checkinStarted,
      canCancel: cancelable,
      cancelDeadlineText: deadline === null ? null : formatSchoolTime(new Date(deadline).toISOString(), offset)
    };
  });
}

/** 我的待答邀请。 */
export function myInvitations(db, user) {
  return listForStudent(db, user);
}

// ── 学生端：劳动时、申请活动 ────────────────────────────────────────────

/** 我的劳动时：按来源汇总 + 统计明细。学生可看数量与类别（15 卡）。 */
export function myHours(db, user) {
  return {
    summary: hoursSummary(db, user.id),
    details: sourceDetails(db, user.id),
    ledger: ledgerOf(db, user.id, 50)
  };
}

/** 可被选为一级审核人的人。返回工作联系方式，供申请人事前沟通。 */
export function setOfficePermission(db, actor, { userId, enabled } = {}) {
  ensure(actor && db.one("SELECT 1 FROM users WHERE id = ? AND status = 'active'", actor.id)
    && hasRole(db, actor.id, 'admin'), '只有管理员可以调整学工权限', 403, 'NOT_ADMIN');
  ensure(Number.isInteger(userId) && userId > 0, '无效的账号编号', 400, 'INVALID_USER_ID');
  ensure(typeof enabled === 'boolean', 'enabled 必须为布尔值', 400, 'BAD_TYPE');
  return db.tx(() => {
    ensure(db.one('SELECT 1 FROM users WHERE id = ?', userId), '账号不存在', 404, 'USER_NOT_FOUND');
    ensure(isTeacher(db, userId), '只能调整教师账号的学工权限', 400, 'NOT_TEACHER');
    const before = hasRole(db, userId, 'office');
    const hadReviewer = hasRole(db, userId, 'reviewer');
    const at = nowIso();
    if (!hadReviewer) db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(?, 'reviewer', ?)", userId, at);
    if (enabled && !before) db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(?, 'office', ?)", userId, at);
    if (!enabled && before) db.run("DELETE FROM user_roles WHERE user_id = ? AND role = 'office'", userId);
    const changed = before !== enabled || !hadReviewer;
    if (changed) db.audit({ actorId: actor.id, action: 'user.office_permission', targetType: 'user', targetId: userId,
      detail: { before: { office: before, reviewer: hadReviewer }, after: { office: enabled, reviewer: true } } });
    return { userId, office: enabled, reviewer: true, changed };
  });
}

export function listReviewers(db) {
  return db.all(
    `SELECT DISTINCT u.id, u.name, u.student_no AS studentNo, u.work_email, u.work_wechat, u.contact_note, u.contact_public
       FROM users u
       LEFT JOIN user_roles r ON r.user_id = u.id
      WHERE (u.role_type = 'teacher' OR r.role = 'teacher') AND u.status = 'active'
      ORDER BY u.name`
  ).map((u) => ({
    id: u.id,
    name: u.name,
    studentNo: u.studentNo,
    title: '一级审核人',
    ...contactOf(u)
  }));
}

/**
 * 联系方式：本人设了 contact_public=0 就一律不下发，界面显示「未提供」。
 * 不用私人手机号，只用户自己填的工作邮箱／企业微信。
 */
function contactOf(u) {
  if (!u || u.contact_public === 0) return { email: null, wechat: null, note: null, hidden: true };
  return {
    email: u.work_email ?? null,
    wechat: u.work_wechat ?? null,
    office: u.work_office ?? null,
    note: u.contact_note ?? null,
    hidden: false
  };
}

/**
 * 可选为指导老师的在职人员。
 * 指导老师不是审核角色，不参与审批，只在活动需要调整场地时间时被征询同意。
 */
export function listTeachers(db) {
  return db.all(
    `SELECT DISTINCT u.id, u.name, u.student_no AS studentNo, u.work_email, u.work_wechat, u.contact_note, u.contact_public
       FROM users u
       LEFT JOIN user_roles r ON r.user_id = u.id
      WHERE (u.role_type = 'teacher' OR r.role = 'teacher') AND u.status = 'active'
      ORDER BY u.name`
  ).map((u) => ({ id: u.id, name: u.name, studentNo: u.studentNo, ...contactOf(u) }));
}

/**
 * 提交活动申请。
 * 负责人身份在「审核通过」时授予，而不是提交时——博士 2026-12-16：
 * 「学生账号在活动申请审核通过后才有 owner 权限」。
 * 授予动作在 applications.review 进入 approved 时执行（含 office/admin 免审直达 approved）。
 */
export function submitPlan(db, user, body) {
  const unitHours = db.rule('labor_time.unit_hours') ?? 0.5;
  const requiredOverrides = {
    'plan.required.materials': db.rule('plan.required.materials') === true,
    'plan.required.outcomes': db.rule('plan.required.outcomes') === true
  };
  const { errors, warnings, payload } = validatePlanForm(body?.payload ?? {}, { unitHours, requiredOverrides });
  if (errors.length > 0) {
    throw new AppError('PLAN_INVALID', errors.join('；'), 400);
  }

  const reviewerId = Number(body?.reviewerId);
  if (!['teacher', 'reviewer', 'office', 'admin'].some(role => hasRole(db, user.id, role))) {
    ensure(Number.isInteger(reviewerId) && reviewerId > 0, '请选择一级审核人');
  }

  const planFile = body?.planFile ?? null;
  validatePlanFile(planFile);
  const result = withPoster(db, body?.uploadRoot, body?.posterFile, (onVersion) => submitApplication(db, user, {
    onVersion,
    title: payload.title,
    categoryCode: body?.categoryCode ?? payload.category ?? null,
    payload,
    reviewerId,
    requestKey: body?.requestKey ?? null
  }));

  if (planFile) savePlanFile(db, body?.uploadRoot, {
    applicationId: result.applicationId, versionId: result.versionId, userId: user.id, file: planFile
  });

  // 群二维码在审核通过、发布前选择，不在申请提交阶段上传。

  // 草稿留着只会让人下次进来看到已提交的旧内容，提交成功即清
  dropDraftAfterSubmit(db, user);

  return { ...result, warnings };
}

/** 我的活动申请（申请人视角）。 */
export function myApplicationList(db, user) {
  return listMyApplications(db, user);
}

/** 待我审核。 */
export function pendingReviewList(db, user) {
  return listPendingFor(db, user);
}

/** 当前用户是否具备任一审核身份，供前端决定是否显示审核入口。 */
export function canReview(db, user) {
  return hasRole(db, user.id, 'reviewer') || hasRole(db, user.id, 'office');
}

// ── 申请详情（申请人查看／补正、审核员审阅、管理员查阅共用） ───────────
// 一条申请的所有视角都从这里出，避免「审核员看到的是最新版、申请人看到的是
// 被打回那版」这种两份数据对不上的问题。

const STAGE_LABEL = {
  first: '一级审核中',
  office: '学工审核中',
  approved: '全部通过，待发布',
  published: '已发布',
  revising: '修改中',
  returned_first: '一级打回，待补正',
  returned_office: '学工打回，待补正',
  terminated: '已终止',
  withdrawn: '已撤销'
};

export function applicationDetail(db, user, applicationId) {
  const app = db.one('SELECT * FROM applications WHERE id = ?', applicationId);
  if (!app) throw new AppError('APPLICATION_NOT_FOUND', '申请不存在', 404);

  const isOwner = app.owner_id === user.id;
  const isAssigned = !!db.one(
    'SELECT 1 FROM review_steps WHERE application_id = ? AND reviewer_id = ?', applicationId, user.id
  );
  const isStaff = hasRole(db, user.id, 'office') || hasRole(db, user.id, 'admin');
  ensure(isOwner || isAssigned || isStaff, '无权查看该申请', 403, 'FORBIDDEN');

  const pending = db.one(
    "SELECT * FROM review_steps WHERE application_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1",
    applicationId
  );

  // 审核员看到的必须是「待他处理的那一版」。若在看最新版，申请人刚提交的修改稿
  // 会顶掉正在被审的内容，两边各说各话。
  let verRow = null;
  if (!isOwner && pending) {
    verRow = db.one('SELECT * FROM application_versions WHERE id = ?', pending.version_id);
  }
  const latest = db.one(
    'SELECT * FROM application_versions WHERE application_id = ? ORDER BY version DESC LIMIT 1',
    applicationId
  );
  const shown = verRow ?? latest;
  const payload = shown ? JSON.parse(shown.payload) : null;
  const planAttachment = shown ? db.one(
    `SELECT id, file_name, mime, size, created_at FROM attachments
      WHERE target_type = 'application_version_plan' AND target_id = ? ORDER BY id DESC LIMIT 1`,
    shown.id
  ) : null;

  // 一级审核人联系方式：只给申请人，且只给「分配给他的那一位」
  const firstStep = db.one(
    "SELECT reviewer_id FROM review_steps WHERE application_id = ? AND stage = 'first' ORDER BY id DESC LIMIT 1",
    applicationId
  );
  const reviewerRow = firstStep?.reviewer_id
    ? db.one('SELECT id, name, work_email, work_wechat, contact_note, contact_public FROM users WHERE id = ?',
      firstStep.reviewer_id)
    : null;

  const owner = db.one('SELECT id, name, class_name, student_no FROM users WHERE id = ?', app.owner_id);
  const act = db.one('SELECT id, status, start_at, end_at, place FROM activities WHERE application_id = ?', applicationId);

  const steps = db.all(
    `SELECT s.id, s.stage, s.status, s.decided_at, s.reviewer_id, u.name AS reviewer_name
       FROM review_steps s LEFT JOIN users u ON u.id = s.reviewer_id
      WHERE s.application_id = ? ORDER BY s.id`,
    applicationId
  );
  const actions = db.all(
    `SELECT a.step_id, a.action, a.reason, a.at, u.name AS actor_name
       FROM review_actions a JOIN users u ON u.id = a.actor_id
      WHERE a.step_id IN (SELECT id FROM review_steps WHERE application_id = ?)
      ORDER BY a.id`,
    applicationId
  );

  const canAct = !!pending && (
    (pending.stage === 'first' && pending.reviewer_id === user.id)
    || (pending.stage === 'office' && hasRole(db, user.id, 'office'))
  );

  return {
    applicationId: app.id,
    title: app.title,
    stage: app.current_stage,
    stageLabel: STAGE_LABEL[app.current_stage] ?? app.current_stage,
    version: app.version,                    // 乐观锁用的行版本
    planVersion: shown?.version ?? null,     // 方案版本号
    planVersionId: shown?.id ?? null,
    posterUrl: posterVersionRow(db, shown?.id) ? `/api/applications/${applicationId}/poster` : null,
    planSubmittedAt: shown?.submitted_at ?? null,
    planAttachment: planAttachment ? {
      id: planAttachment.id, fileName: planAttachment.file_name, mime: planAttachment.mime,
      size: planAttachment.size, createdAt: planAttachment.created_at
    } : null,
    updatedAt: app.updated_at,
    isOwner,
    canAct,
    pendingStage: pending?.stage ?? null,
    canWithdraw: isOwner && ['first', 'office', 'returned_first', 'returned_office'].includes(app.current_stage),
    canResubmit: isOwner && ['returned_first', 'returned_office', 'withdrawn'].includes(app.current_stage),
    canRevision: isOwner && ['approved', 'published'].includes(app.current_stage),
    canRestore: isOwner && app.current_stage === 'withdrawn' && !!app.previous_stage,
    previousStageLabel: app.previous_stage ? (STAGE_LABEL[app.previous_stage] ?? app.previous_stage) : null,
    payload,
    processSteps: splitProcess(payload?.process),
    // 关键词核对结果：只作参考，界面必须标明可能误判，不能当成结论
    processHints: payload ? processHints(payload.process) : [],
    applicant: {
      id: owner?.id ?? null,
      name: owner?.name ?? null,
      className: owner?.class_name ?? null,
      studentNo: owner?.student_no ?? null,
      // 联系电话只给审核方，不给其他学生
      phone: (isOwner || canAct || isStaff) ? (payload?.contact_phone ?? null) : null
    },
    reviewer: reviewerRow ? { id: reviewerRow.id, name: reviewerRow.name, ...contactOf(reviewerRow) } : null,
    activity: act ? {
      activityId: act.id,
      status: act.status,
      timeText: formatSchoolRange(act.start_at, act.end_at, offsetOf(db)),
      ...enrollInfo(db, act.start_at, offsetOf(db)),
      reviseDeadlineText: reviseDeadlineText(db, act.start_at)
    } : null,
    plannedEnrollDeadlineText: payload?.start_at ? enrollInfo(db, payload.start_at, offsetOf(db)).enrollDeadlineText : null,
    plannedReviseDeadlineText: payload?.start_at ? reviseDeadlineText(db, payload.start_at) : null,
    history: steps.map((s) => ({
      stepId: s.id,
      stage: s.stage,
      status: s.status,
      decidedAt: s.decided_at,
      reviewerName: s.reviewer_name,
      actions: actions.filter((a) => a.step_id === s.id)
        .map((a) => ({ action: a.action, reason: a.reason, at: a.at, actorName: a.actor_name }))
    }))
  };
}

// ── 撤销与补正 ──────────────────────────────────────────────────────────

export function withdrawPlan(db, user, { applicationId, expectedVersion, reason }) {
  return withdrawApplication(db, user, { applicationId, expectedVersion, reason: reason ?? null });
}

/** 恢复撤回的申请：回到撤回时的状态。终止不可恢复。 */
export function restorePlan(db, user, { applicationId, expectedVersion }) {
  return restoreApplication(db, user, { applicationId, expectedVersion });
}

/**
 * 补正或撤回后重提：把原申请改完再交。
 * 走的是 applications.resubmit（回到被打回那一关），不新建申请——
 * 新建会让审核员丢失上下文，也让人分不清哪份是最终版。
 */
export function resubmitPlan(db, user, { applicationId, expectedVersion, body }) {
  const unitHours = db.rule('labor_time.unit_hours') ?? 0.5;
  const requiredOverrides = {
    'plan.required.materials': db.rule('plan.required.materials') === true,
    'plan.required.outcomes': db.rule('plan.required.outcomes') === true
  };
  const { errors, warnings, payload } = validatePlanForm(body?.payload ?? {}, { unitHours, requiredOverrides });
  if (errors.length > 0) throw new AppError('PLAN_INVALID', errors.join('；'), 400);

  const planFile = body?.planFile ?? null;
  validatePlanFile(planFile);
  const r = withPoster(db, body?.uploadRoot, body?.posterFile, (onVersion) =>
    resubmitApplication(db, user, { applicationId, payload, expectedVersion, onVersion }));
  if (planFile) savePlanFile(db, body?.uploadRoot, {
    applicationId: r.applicationId, versionId: r.versionId, userId: user.id, file: planFile
  });
  return { ...r, warnings };
}

/** 改期截止：活动开始前 N 小时（规则 activity.revise_deadline_hours）。 */
function reviseDeadlineText(db, startAt) {
  const hours = Number(db.rule('activity.revise_deadline_hours') ?? 24);
  const ms = parseSchoolTime(startAt, offsetOf(db));
  if (Number.isNaN(ms)) return '—';
  return formatSchoolTime(new Date(ms - hours * 3600_000).toISOString(), offsetOf(db));
}

// ── 草稿（保存服务） ────────────────────────────────────────────────────

/** 存草稿：不校验完整性，允许半截。只有「提交」那一步才做全量校验。 */
export function saveDraft(db, user, { applicationId = null, payload }) {
  ensure(payload && typeof payload === 'object', '草稿内容为空', 400, 'EMPTY_DRAFT');
  const json = JSON.stringify(payload);
  ensure(json.length <= 200_000, '草稿过大，请精简内容', 413, 'DRAFT_TOO_LARGE');

  const appId = applicationId === null || applicationId === undefined ? null : Number(applicationId);
  if (appId !== null) {
    const app = db.one('SELECT owner_id FROM applications WHERE id = ?', appId);
    ensure(app, '申请不存在', 404, 'APPLICATION_NOT_FOUND');
    ensure(app.owner_id === user.id, '只能给自己名下的申请存草稿', 403, 'NOT_OWNER');
  }

  const at = nowIso();
  return db.tx(() => {
    const row = appId === null
      ? db.one('SELECT id FROM plan_drafts WHERE user_id = ? AND application_id IS NULL', user.id)
      : db.one('SELECT id FROM plan_drafts WHERE user_id = ? AND application_id = ?', user.id, appId);

    if (row) {
      db.run('UPDATE plan_drafts SET payload = ?, updated_at = ? WHERE id = ?', json, at, row.id);
    } else {
      db.run(
        'INSERT INTO plan_drafts(user_id, application_id, payload, created_at, updated_at) VALUES(?,?,?,?,?)',
        user.id, appId, json, at, at
      );
    }
    return { saved: true, savedAt: at, applicationId: appId };
  });
}

export function loadDraft(db, user, { applicationId = null } = {}) {
  const appId = applicationId === null || applicationId === undefined ? null : Number(applicationId);
  const row = appId === null
    ? db.one('SELECT * FROM plan_drafts WHERE user_id = ? AND application_id IS NULL', user.id)
    : db.one('SELECT * FROM plan_drafts WHERE user_id = ? AND application_id = ?', user.id, appId);
  if (!row) return { draft: null };
  let payload = null;
  try { payload = JSON.parse(row.payload); } catch { payload = null; }
  return { draft: { payload, updatedAt: row.updated_at, applicationId: appId } };
}

export function clearDraft(db, user, { applicationId = null } = {}) {
  const appId = applicationId === null || applicationId === undefined ? null : Number(applicationId);
  const r = appId === null
    ? db.run('DELETE FROM plan_drafts WHERE user_id = ? AND application_id IS NULL', user.id)
    : db.run('DELETE FROM plan_drafts WHERE user_id = ? AND application_id = ?', user.id, appId);
  return { cleared: r.changes > 0 };
}

/** 申请提交成功后清掉对应草稿，避免下次进来又看到旧内容。 */
export function dropDraftAfterSubmit(db, user) {
  return db.run('DELETE FROM plan_drafts WHERE user_id = ? AND application_id IS NULL', user.id);
}

/** 管理台概览。只有管理员能拿到；学生没有这个视角——这两类人看到的东西不同。 */
export function adminOverview(db, user) {
  ensure(hasRole(db, user.id, 'admin'), '只有管理员可以查看管理台', 403, 'NOT_ADMIN');
  return {
    activeUsers: db.one("SELECT COUNT(*) AS n FROM users WHERE status = 'active'").n,
    students: db.one("SELECT COUNT(DISTINCT user_id) AS n FROM user_roles WHERE role = 'student'").n,
    reviewers: db.one("SELECT COUNT(DISTINCT user_id) AS n FROM user_roles WHERE role IN ('reviewer','office')").n,
    activitiesTotal: db.one('SELECT COUNT(*) AS n FROM activities').n,
    activitiesPublished: db.one("SELECT COUNT(*) AS n FROM activities WHERE status = 'published'").n,
    pendingReviews: db.one("SELECT COUNT(*) AS n FROM review_steps WHERE status = 'pending'").n,
    ledgerRecords: db.one('SELECT COUNT(*) AS n FROM ledger').n,
    pendingReports: db.one("SELECT COUNT(*) AS n FROM abnormal_reports WHERE status IN ('pending','reviewing')").n,
    // 尚无界面的模块，如实列出，不用空白页假装已完成
    notBuiltYet: []
  };
}

/**
 * 管理员查账号清单。用于「在用账号 / 学生 / 审核人员」统计卡片点进去的详情页。
 * 只给到「人名 + 学号」这个颗粒度，外加角色与账号状态，便于核对与改密，不导出敏感字段。
 * scope 可选：all / students / reviewers，缺省 all。
 */
export function adminListUsers(db, user, { scope = 'all' } = {}) {
  ensure(hasRole(db, user.id, 'admin'), '只有管理员可以查看账号清单', 403, 'NOT_ADMIN');

  const rows = db.all(
    `SELECT u.id, u.student_no AS studentNo, u.name, u.class_name AS className, u.status, u.role_type AS roleType
       FROM users u
      ORDER BY u.student_no`
  );
  // 每个用户的角色集合，单独查一次再聚合，避免 GROUP_CONCAT 顺序不稳。
  const roleRows = db.all('SELECT user_id AS uid, role FROM user_roles');
  const rolesBy = new Map();
  for (const r of roleRows) {
    if (!rolesBy.has(r.uid)) rolesBy.set(r.uid, []);
    rolesBy.get(r.uid).push(r.role);
  }

  const ROLE_TEXT = { admin: '管理员', reviewer: '审核', office: '学工审核', owner: '负责人', student: '学生', teacher: '教师' };

  const items = rows.map((u) => {
    const roles = rolesBy.get(u.id) ?? [];
    if (scope === 'students' && !roles.includes('student')) return null;
    const teacher = u.roleType === 'teacher' || roles.includes('teacher');
    if (scope === 'reviewers' && !teacher && !roles.some((r) => r === 'reviewer' || r === 'office')) return null;
    return {
      id: u.id,
      name: u.name,
      studentNo: u.studentNo,
      className: u.className ?? null,
      status: u.status,
      roles,
      roleType: u.roleType,
      isTeacher: teacher,
      office: roles.includes('office'),
      roleText: roles.map((r) => ROLE_TEXT[r] ?? r).join('、')
    };
  }).filter(Boolean);

  return { items, total: items.length };
}

// ── 发布与修改（负责人端） ─────────────────────────────────────────────
// 规则（博士 2026-12-14）：
//   1. 两级审核都通过之前不准发布 —— publishActivity 自己会再校验一次；
//   2. 发布之后岗位锁定，只允许改时间与地点；
//   3. 时间地点改动要重新走两级审核，通过后重新发布才生效。

export function publishPlan(db, user, { applicationId, uploadRoot, groupQrFiles }) {
  return publishActivity(db, user, { applicationId, uploadRoot, groupQrFiles });
}

export function startRevisionPlan(db, user, { applicationId, expectedVersion }) {
  return startRevision(db, user, { applicationId, expectedVersion });
}

export function cancelRevisionPlan(db, user, { applicationId, expectedVersion }) {
  return cancelRevision(db, user, { applicationId, expectedVersion });
}

const REVISION_EDITABLE = ['start_at', 'end_at', 'place', 'place_note'];

/**
 * 提交修改稿。
 * 已发布／暂停展示时，只接受时间与地点四项改动——其余字段一律沿用当前版本，
 * 由服务端拼装，而不是「相信前端没改」。
 * 未发布（仅审核通过）时允许整体改：内容还没对外，重走一次审核代价公平。
 */
export function submitRevisionPlan(db, user, { applicationId, expectedVersion, body }) {
  const cur = approvedVersion(db, applicationId);
  ensure(cur, '没有找到当前生效的方案版本', 409, 'NO_APPROVED_VERSION');

  const act = db.one('SELECT id, status FROM activities WHERE application_id = ?', applicationId);
  const locked = !!act && act.status !== 'cancelled';

  const incoming = body?.payload ?? {};

  // 开始前 N 小时（默认 24）内不允许改时间或地点——临近开场再改，学生来不及调整。
  // 这条只约束负责人改时间地点，与报名互不影响（报名是否仍开放由报名截止规则决定）。
  if (locked) {
    const startMs = parseSchoolTime(cur.payload.start_at, offsetOf(db));
    const hours = Number(db.rule('activity.revise_deadline_hours') ?? 24);
    if (!Number.isNaN(startMs) && hours > 0) {
      ensure(Date.now() <= startMs - hours * 3600_000,
        `活动开始前 ${hours} 小时内不能修改时间或地点。如需调整请联系管理员。`, 409, 'REVISE_DEADLINE');
    }
  }

  let payload;
  if (locked) {
    const changed = Object.keys(incoming).filter((k) => !REVISION_EDITABLE.includes(k)
      && JSON.stringify(incoming[k] ?? null) !== JSON.stringify(cur.payload[k] ?? null));
    ensure(changed.length === 0,
      '活动已发布，只能修改开始时间、结束时间、场地与场地说明；岗位与其他内容不可改。',
      409, 'POSTS_LOCKED_AFTER_PUBLISH');
    payload = { ...cur.payload };
    for (const k of REVISION_EDITABLE) {
      if (Object.prototype.hasOwnProperty.call(incoming, k)) payload[k] = incoming[k];
    }
  } else {
    payload = incoming;
  }

  const unitHours = db.rule('labor_time.unit_hours') ?? 0.5;
  const requiredOverrides = {
    'plan.required.materials': db.rule('plan.required.materials') === true,
    'plan.required.outcomes': db.rule('plan.required.outcomes') === true
  };
  const { errors, warnings, payload: clean } = validatePlanForm(payload, { unitHours, requiredOverrides });
  if (errors.length > 0) throw new AppError('PLAN_INVALID', errors.join('；'), 400);

  const planFile = body?.planFile ?? null;
  validatePlanFile(planFile);
  ensure(!locked || body?.posterFile == null, '活动已发布，不能替换海报', 409, 'POSTER_LOCKED');
  const r = withPoster(db, body?.uploadRoot, body?.posterFile, (onVersion) =>
    submitRevision(db, user, { applicationId, payload: clean, expectedVersion,
      onVersion: locked ? (version) => onVersion({ ...version, previousVersionId: cur.version_id }) : onVersion }));
  if (planFile) savePlanFile(db, body?.uploadRoot, {
    applicationId: r.applicationId, versionId: r.versionId, userId: user.id, file: planFile
  });
  return { ...r, warnings };
}

// ── 联系方式的自我维护 ────────────────────────────────────────────────
// 审核员要能自己改工作邮箱、企业微信与沟通时间：这些是给人联系方式，
// 只有本人知道哪个是当前在用的。写死在种子或由管理员代填都会过期。

export function updateMyContact(db, user, input) {
  const email = String(input?.email ?? '').trim();
  const wechat = String(input?.wechat ?? '').trim();
  const office = String(input?.office ?? '').trim();
  const note = String(input?.note ?? '').trim();

  ensure(!email || /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email), '邮箱格式不正确', 400, 'BAD_EMAIL');
  ensure(email.length <= 120, '邮箱过长', 400, 'BAD_EMAIL');
  ensure(wechat.length <= 60, '企业微信号过长', 400, 'BAD_WECHAT');
  ensure(office.length <= 120, '办公室过长', 400, 'BAD_OFFICE');
  ensure(note.length <= 120, '沟通时间说明过长（120 字以内）', 400, 'BAD_NOTE');

  db.run(
    `UPDATE users SET work_email = ?, work_wechat = ?, work_office = ?, contact_note = ?, contact_public = ?
      WHERE id = ?`,
    email || null, wechat || null, office || null, note || null, input?.public === false ? 0 : 1, user.id
  );
  db.audit({
    actorId: user.id, action: 'user.update_contact', targetType: 'user', targetId: user.id,
    detail: { public: input?.public !== false }
  });
  const row = db.one('SELECT work_email, work_wechat, work_office, contact_note, contact_public FROM users WHERE id = ?', user.id);
  return { contact: { ...contactOf({ ...row, contact_public: row.contact_public }) }, saved: true };
}

// ── 负责人端：我负责的活动、名单、两轮分配预览与公布 ──────────────────

function isManagerOf(db, act, user) {
  return act.owner_id === user.id || hasRole(db, user.id, 'admin');
}

/** 我负责的活动。管理员看到全部（便于顶替缺席负责人）。 */
export function myManagedActivities(db, user) {
  ensure(hasRole(db, user.id, 'owner') || hasRole(db, user.id, 'admin'),
    '只有活动负责人可以查看「我的负责」', 403, 'NOT_OWNER');
  const offset = offsetOf(db);
  const rows = hasRole(db, user.id, 'admin')
    ? db.all("SELECT * FROM activities WHERE status != 'cancelled' ORDER BY start_at DESC")
    : db.all('SELECT * FROM activities WHERE owner_id = ? AND status != ? ORDER BY start_at DESC',
      user.id, 'cancelled');

  return rows.map((a) => {
    const counts = db.one(
      `SELECT
         (SELECT COUNT(*) FROM enrollments WHERE activity_id = ? AND kind = 'worker' AND status = 'pending') AS worker_pending,
         (SELECT COUNT(*) FROM enrollments WHERE activity_id = ? AND kind = 'worker' AND status = 'admitted') AS worker_admitted,
         (SELECT COUNT(*) FROM enrollments WHERE activity_id = ? AND kind = 'participant' AND status = 'admitted') AS participant_admitted`,
      a.id, a.id, a.id
    );
    const pv = db.one(
      "SELECT id, status, created_at FROM allocation_previews WHERE activity_id = ? AND kind = 'regular' ORDER BY id DESC LIMIT 1",
      a.id
    );
    const isOwner = a.owner_id === user.id;
    // 未签到人数只发给负责人本人：管理员或其他视角不拿其他活动的未签到名单信息。
    return {
      activityId: a.id,
      title: a.title,
      status: a.status,
      timeText: formatSchoolRange(a.start_at, a.end_at, offset),
      place: a.place,
      ...enrollInfo(db, a.start_at, offset),
      isOwner,
      checkinState: checkinState(db, a),
      notCheckedIn: isOwner ? notCheckedInCounts(db, a.id) : null,
      workerPending: counts?.worker_pending ?? 0,
      workerAdmitted: counts?.worker_admitted ?? 0,
      participantAdmitted: counts?.participant_admitted ?? 0,
      preview: pv ? { previewId: pv.id, status: pv.status, generatedAt: pv.created_at } : null
    };
  });
}

/** 某个活动的名单：工作人员与参与者分开，附岗位与当前预览。 */
export function activityEnrollments(db, user, activityId) {
  const act = db.one('SELECT * FROM activities WHERE id = ?', activityId);
  if (!act) throw new AppError('ACTIVITY_NOT_FOUND', '活动不存在', 404);
  ensure(isManagerOf(db, act, user), '只能查看本人负责活动的报名', 403, 'NOT_OWNER');

  const data = listEnrollments(db, user, activityId);
  const offset = offsetOf(db);
  const posts = db.all(
    `SELECT id, name, duties, requirements, capacity, preset_minutes, work_start, work_end
       FROM posts WHERE activity_id = ? ORDER BY id`,
    activityId
  ).map((p) => {
    // 调剂答复期限的上限就是该岗位工作开始的时刻（由模块判定，前端只负责展示）
    const startMs = postStartAt(db, act, p);
    const now = Date.now();
    const soft = Math.min(now + 24 * 3600_000, startMs - 2 * 3600_000);
    const suggested = soft > now ? soft : Math.min(now + 30 * 60_000, startMs);
    return {
      ...p,
      workStart: p.work_start,
      workEnd: p.work_end,
      ...postStats(db, activityId, p.id),
      workStartText: formatSchoolTime(new Date(startMs).toISOString(), offset),
      deadlineMaxInput: toSchoolInput(new Date(startMs).toISOString(), offset),
      suggestedDeadlineInput: toSchoolInput(new Date(suggested).toISOString(), offset),
      postStarted: startMs <= now
    };
  });

  const pv = latestPreviewRow(db, activityId);
  const digest = inputDigest(db, activityId);

  // 已收到的签到事实：负责人要靠它判断「表导进去了没有」
  const marks = attendanceSummary(db, activityId);
  let markCount = 0;
  for (const m of marks.values()) markCount += m.count;

  return {
    activityId,
    title: act.title,
    status: act.status,
    ownerId: act.owner_id,
    startAt: act.start_at,
    endAt: act.end_at,
    timeText: formatSchoolRange(act.start_at, act.end_at, offsetOf(db)),
    place: act.place,
    // 签到/签退窗口：当前生效值（含活动级覆盖，已钳到管理员上限）+ 上限，
    // 供负责人页回显并约束其设置范围
    checkinWindow: checkinWindow(db, act),
    checkinState: checkinState(db, act),
    ...enrollInfo(db, act.start_at, offsetOf(db)),
    posts,
    invitations: listForActivity(db, user, activityId),
    attendance: { events: markCount, people: marks.size },
    stats: data.stats,
    workers: data.workers.map(shapeEnrollment),
    participants: data.participants.map(shapeEnrollment),
    groupLinks: db.all(
      'SELECT kind, qr_attachment_id AS qrAttachmentId, url, note FROM group_links WHERE activity_id = ?',
      activityId
    ),
    preview: pv ? {
      previewId: pv.id,
      status: pv.status,
      generatedAt: pv.created_at,
      stale: pv.status === 'active' && pv.input_digest !== digest,
      snapshot: JSON.parse(pv.snapshot)
    } : null
  };
}

function shapeEnrollment(r) {
  return {
    enrollmentId: r.id,
    studentId: r.student_id,
    name: r.name,
    studentNo: r.student_no,
    className: r.class_name,
    kind: r.kind,
    status: r.status,
    eligibility: r.eligibility,
    eligibilityNote: r.eligibility_note,
    firstPostId: r.first_post_id,
    secondPostId: r.second_post_id,
    admittedPostId: r.admitted_post_id,
    secondAdmittedPostId: r.second_admitted_post_id,
    admitRound: r.admit_round,
    queueSeq: r.queue_seq,
    experience: r.experience ?? null,
    version: r.version,
    effectiveAt: r.effective_at
  };
}

function latestPreviewRow(db, activityId) {
  return db.one(
    "SELECT * FROM allocation_previews WHERE activity_id = ? AND kind = 'regular' ORDER BY id DESC LIMIT 1",
    activityId
  );
}

/** 核对一位工作人员的资格。不符合必须写原因。 */
export function setEligibilityFor(db, user, input) {
  return setEligibility(db, user, input);
}

/** 生成两轮分配预览（落库，不改变任何人的录取状态）。 */
export function createPreview(db, user, { activityId }) {
  return generatePreview(db, user, { activityId });
}

/** 公布名单：整批一次提交，容量与互斥再校验一次。 */
export function confirmPreviewFor(db, user, { activityId, previewId }) {
  return confirmPreview(db, user, { activityId, previewId });
}

/** 负责人对候补工作人员提出岗位调剂。活动归属与可发对象都由模块判定。 */
export function sendInvitationFor(db, user, { activityId, enrollmentId, postId, deadline, note }) {
  // 路径里的活动与报名记录必须对得上：否则同一个人可能在 A 活动页面被发到 B 活动的岗位
  const e = db.one('SELECT activity_id FROM enrollments WHERE id = ?', enrollmentId);
  if (!e) throw new AppError('ENROLLMENT_NOT_FOUND', '报名记录不存在', 404);
  ensure(e.activity_id === activityId, '报名记录不属于该活动', 400, 'ENROLLMENT_NOT_IN_ACTIVITY');
  return sendInvitation(db, user, { enrollmentId, postId, deadline, note });
}

/** 撤销待答复的调剂。撤销必须写原因，学生会看到。 */
export function revokeInvitationFor(db, user, { invitationId, reason }) {
  return revokeInvitation(db, user, { invitationId, reason });
}

/** 负责人查看本活动的调剂记录（含已失效与失效原因）。 */
export function activityInvitations(db, user, activityId) {
  return listForActivity(db, user, activityId);
}

// ── 异常申报的草稿 ─────────────────────────────────────────────────────
// 只存文字与选择，不存图片：浏览器不允许脚本读回已选的文件，
// 说「自动保存了图片」是假的，所以界面上直接说明「图片提交时再选」。

export function saveReportDraft(db, user, { activityId, payload }) {
  ensure(activityId, '缺少活动编号', 400, 'ACTIVITY_REQUIRED');
  const act = db.one('SELECT owner_id FROM activities WHERE id = ?', activityId);
  if (!act) throw new AppError('ACTIVITY_NOT_FOUND', '活动不存在', 404);
  ensure(act.owner_id === user.id, '只有活动负责人可以保存申报草稿', 403, 'NOT_OWNER');
  ensure(payload && typeof payload === 'object', '草稿内容格式不对', 400, 'BAD_PAYLOAD');

  db.run(
    `INSERT INTO report_drafts(user_id, activity_id, payload, updated_at) VALUES(?,?,?,?)
     ON CONFLICT(user_id, activity_id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`,
    user.id, activityId, JSON.stringify(payload), nowIso()
  );
  return { savedAt: nowIso() };
}

export function loadReportDraft(db, user, { activityId }) {
  const row = db.one('SELECT payload, updated_at FROM report_drafts WHERE user_id = ? AND activity_id = ?',
    user.id, activityId);
  if (!row) return { draft: null };
  let payload = null;
  try { payload = JSON.parse(row.payload); } catch { payload = null; }
  return { draft: { payload, updatedAt: row.updated_at } };
}

export function clearReportDraft(db, user, { activityId }) {
  db.run('DELETE FROM report_drafts WHERE user_id = ? AND activity_id = ?', user.id, activityId);
  return { cleared: true };
}

/** 按学号找人：替班的人常常不在本活动的报名名单里，只能按学号查。 */
export function lookupStudent(db, user, { studentNo }) {
  ensure(hasRole(db, user.id, 'owner') || hasRole(db, user.id, 'admin'),
    '只有负责人或管理员可以按学号查人', 403, 'NOT_ALLOWED');
  const no = String(studentNo ?? '').trim();
  ensure(/^\d{8}$/.test(no), '学号是八位数字', 400, 'BAD_STUDENT_NO');
  const u = db.one('SELECT id, name, student_no, class_name FROM users WHERE student_no = ?', no);
  if (!u) throw new AppError('STUDENT_NOT_FOUND', `没有学号为 ${no} 的学生`, 404);
  return { studentId: u.id, name: u.name, studentNo: u.student_no, className: u.class_name };
}
