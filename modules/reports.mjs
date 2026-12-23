// 异常申报
//
// 形态是一张问卷式单子：选人 + 文字说明 + 图片佐证（图片必需）。
// 提交人是活动负责人，审核人只有学工（office）。学生不发起，也不替自己辩解。
//
// 三条硬规则：
//   1. 图片是必需项，不是提示项：没有图片的单子不落库。
//   2. 审核通过后按规则 evidence.delete_after_minutes（默认 60 分钟）删原图，
//      单子、文字、图片元数据（张数/大小/哈希/删除时间）全部保留。
//   3. 驳回不删图——判错了还得能回看原图；不通过的单子也不进入劳动时。

import { ensure, AppError, nowIso } from '../core/db.mjs';
import { notifyUser } from '../core/notify.mjs';
import { hasRole } from './applications.mjs';
import { formatSchoolTime, DEFAULT_TZ_OFFSET, toUtcIso, parseSchoolTime } from './school-time.mjs';
import { saveEvidence, listEvidence, sweepEvidence, MAX_IMAGES } from './evidence.mjs';
import { academicYearOf, absenceAutoZero } from './records.mjs';

export const REPORT_TYPES = {
  overtime: '加班/超时',
  missed_checkin: '漏签到',
  missed_checkout: '漏签退',
  substitute: '顶替',
  other: '其他'
};

const STATUS_TEXT = {
  pending: '待核实', reviewing: '核验中', needs_info: '需补充材料',
  accepted: '已认可', recorded: '已记录', rejected: '不认可'
};

function offsetOf(db) {
  const v = db.rule('school.timezone_offset');
  return typeof v === 'string' && v ? v : DEFAULT_TZ_OFFSET;
}

function retentionMinutes(db) {
  const v = db.rule('evidence.delete_after_minutes');
  return Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : 60;
}

function loadActivity(db, activityId) {
  const a = db.one('SELECT * FROM activities WHERE id = ?', activityId);
  ensure(a, '活动不存在', 404, 'ACTIVITY_NOT_FOUND');
  return a;
}

function isManager(db, act, actor) {
  return act.owner_id === actor.id || hasRole(db, actor.id, 'admin') || hasRole(db, actor.id, 'office');
}

/** 这张单子涉及的人里有没有他。学生只能看与自己有关的单子。 */
function involves(db, reportId, userId) {
  return !!db.one('SELECT 1 AS x FROM abnormal_report_items WHERE report_id = ? AND student_id = ?', reportId, userId);
}

/** 劳动日期：按活动开始日算，学年归属也随之确定，不让负责人另填一个日期。 */
function occurredOnOf(db, act) {
  return formatSchoolTime(act.start_at, offsetOf(db)).slice(0, 10);
}

function shape(db, root, rep) {
  const act = db.one('SELECT id, title, start_at FROM activities WHERE id = ?', rep.activity_id);
  const offset = offsetOf(db);
  const items = db.all(
    `SELECT i.*, u.name, u.student_no, u.class_name
       FROM abnormal_report_items i JOIN users u ON u.id = i.student_id
      WHERE i.report_id = ? ORDER BY i.id`,
    rep.id
  );
  const submitter = db.one('SELECT name FROM users WHERE id = ?', rep.submitted_by);
  return {
    reportId: rep.id,
    activityId: rep.activity_id,
    activityTitle: act?.title ?? null,
    type: rep.type,
    typeText: REPORT_TYPES[rep.type] ?? rep.type,
    occurredOn: rep.occurred_on,
    periodStart: rep.period_start,
    periodEnd: rep.period_end,
    narrative: rep.narrative,
    status: rep.status,
    statusText: STATUS_TEXT[rep.status] ?? rep.status,
    submittedBy: rep.submitted_by,
    submittedByName: submitter?.name ?? null,
    submittedAt: rep.submitted_at,
    reviewedAt: rep.reviewed_at,
    reviewNote: rep.review_note,
    deleteAfter: rep.delete_after,
    deleteAfterText: rep.delete_after ? formatSchoolTime(rep.delete_after, offset) : null,
    version: rep.version,
    people: items.map((i) => ({
      studentId: i.student_id, name: i.name, studentNo: i.student_no, className: i.class_name,
      role: i.role, roleText: i.role === 'absent' ? '缺勤' : '实际参与',
      proposedMinutes: i.proposed_minutes
    })),
    evidence: listEvidence(db, rep.id, { includeDeleted: true })
  };
}

/**
 * 提交申报。负责人或管理员可提交；必须有图片。
 * people: [{ studentId | studentNo, role: 'actual'|'absent', proposedMinutes? }]
 */
export function createReport(db, root, actor, input) {
  const {
    activityId, type, narrative, people,
    periodStart = null, periodEnd = null, images
  } = input ?? {};

  ensure(REPORT_TYPES[type], `申报类型必须是：${Object.values(REPORT_TYPES).join('、')}`, 400, 'BAD_TYPE');
  ensure(typeof narrative === 'string' && narrative.trim().length >= 10,
    '请写清发生了什么：文字说明至少 10 个字', 400, 'NARRATIVE_REQUIRED');

  const act = loadActivity(db, activityId);
  // 申报由负责人提，学工只负责核实（博士 2026-12-14）。
  // 管理员若能自己提交，就等于自己提、自己批，留痕失去意义。
  ensure(act.owner_id === actor.id, '异常申报由活动负责人提交，学工只负责核实', 403, 'NOT_OWNER');
  ensure(act.status === 'published' || act.status === 'suspended', '活动当前状态不能提交异常申报', 409, 'ACTIVITY_NOT_OPEN');

  const list = Array.isArray(people) ? people : [];
  ensure(list.length > 0, '请选择这份申报涉及的人', 400, 'PEOPLE_REQUIRED');
  ensure(list.length <= 50, '一份申报最多涉及 50 人', 400, 'TOO_MANY_PEOPLE');

  const resolved = list.map((p) => {
    const u = p.studentId
      ? db.one('SELECT id, name, student_no FROM users WHERE id = ?', p.studentId)
      : db.one('SELECT id, name, student_no FROM users WHERE student_no = ?', String(p.studentNo ?? ''));
    ensure(u, `找不到这位学生（${p.studentNo ?? p.studentId ?? '空'}）`, 400, 'STUDENT_NOT_FOUND');
    const role = p.role === 'absent' ? 'absent' : 'actual';
    const proposed = p.proposedMinutes === undefined || p.proposedMinutes === null || p.proposedMinutes === ''
      ? null : Number(p.proposedMinutes);
    if (proposed !== null) {
      ensure(Number.isInteger(proposed) && proposed >= 0 && proposed <= 24 * 60,
        '给出的劳动时必须是不超过 24 小时的整数分钟', 400, 'BAD_MINUTES');
    }
    return { studentId: u.id, role, proposed };
  });
  const ids = new Set();
  for (const r of resolved) {
    ensure(!ids.has(r.studentId), '同一个人不能在一份申报里出现两次', 400, 'DUPLICATE_PERSON');
    ids.add(r.studentId);
  }
  if (type === 'substitute') {
    ensure(resolved.some((r) => r.role === 'absent') && resolved.some((r) => r.role === 'actual'),
      '顶替申报要同时列出「没来的人」和「实际顶上的人」', 400, 'SUBSTITUTE_INCOMPLETE');
  }

  // 时段：加班/超时需要给出实际起止，且结束必须晚于开始
  let ps = null; let pe = null;
  if (type === 'overtime') {
    ensure(periodStart && periodEnd, '加班/超时请填写实际起止时间', 400, 'PERIOD_REQUIRED');
    ps = toUtcIso(periodStart, offsetOf(db));
    pe = toUtcIso(periodEnd, offsetOf(db));
    ensure(ps && pe, '时间格式无法识别', 400, 'BAD_PERIOD');
    ensure(parseSchoolTime(pe) > parseSchoolTime(ps), '结束时间必须晚于开始时间', 400, 'PERIOD_ORDER');
  }

  ensure(Array.isArray(images) && images.length > 0, '异常申报必须附图片佐证', 400, 'EVIDENCE_REQUIRED');
  ensure(images.length <= MAX_IMAGES, `最多 ${MAX_IMAGES} 张图片`, 400, 'TOO_MANY_IMAGES');

  const at = nowIso();
  const reportId = db.tx(() => {
    const r = db.run(
      `INSERT INTO abnormal_reports(activity_id, type, occurred_on, period_start, period_end,
                                    narrative, submitted_by, submitted_at, status, version, updated_at)
       VALUES(?,?,?,?,?,?,?,?, 'pending', 1, ?)`,
      act.id, type, occurredOnOf(db, act), ps, pe, narrative.trim(), actor.id, at, at
    );
    const id = Number(r.lastInsertRowid);
    for (const p of resolved) {
      db.run(
        'INSERT INTO abnormal_report_items(report_id, student_id, role, proposed_minutes) VALUES(?,?,?,?)',
        id, p.studentId, p.role, p.proposed
      );
    }
    return id;
  });

  // 文件在事务外写：写盘失败就把单子撤掉，不留「有单无图」的记录
  try {
    saveEvidence(db, root, { reportId, userId: actor.id, images });
  } catch (err) {
    db.tx(() => {
      db.run('DELETE FROM abnormal_report_items WHERE report_id = ?', reportId);
      db.run('DELETE FROM abnormal_reports WHERE id = ?', reportId);
    });
    throw err;
  }

  for (const p of resolved) {
    notifyUser(db, p.studentId, {
      category: 'report',
      eventKey: `report.item:${reportId}:${p.studentId}`,
      title: `有一份涉及你的异常申报待核实：${act.title}`,
      body: `类型：${REPORT_TYPES[type]}。负责人已提交说明与图片，学工核实后会更新你的劳动时记录。`,
      link: `/my/reports`
    });
  }
  db.audit({
    actorId: actor.id, action: 'report.create', targetType: 'report', targetId: reportId,
    detail: { activityId: act.id, type, people: resolved.length }
  });

  const rep = db.one('SELECT * FROM abnormal_reports WHERE id = ?', reportId);
  return shape(db, root, rep);
}

/** 负责人看某个活动的申报。 */
export function listForActivity(db, root, actor, activityId) {
  const act = loadActivity(db, activityId);
  ensure(isManager(db, act, actor), '只能查看本人负责活动的申报', 403, 'NOT_OWNER');
  sweepEvidence(db, root);
  const rows = db.all('SELECT * FROM abnormal_reports WHERE activity_id = ? ORDER BY id DESC', activityId);
  return rows.map((r) => shape(db, root, r));
}

/** 学生看与自己有关的申报。 */
export function listForStudent(db, root, actor) {
  sweepEvidence(db, root);
  const rows = db.all(
    `SELECT r.* FROM abnormal_reports r
       JOIN abnormal_report_items i ON i.report_id = r.id
      WHERE i.student_id = ? ORDER BY r.id DESC`,
    actor.id
  );
  return rows.map((r) => shape(db, root, r));
}

/** 管理员/学工待办：待核实的排前面，其余按时间倒序。 */
export function listForAdmin(db, root, actor, { status = null } = {}) {
  ensure(hasRole(db, actor.id, 'admin') || hasRole(db, actor.id, 'office'), '只有管理员或学工可以查看申报', 403, 'NOT_AUTHORIZED');
  sweepEvidence(db, root);
  const rows = status
    ? db.all('SELECT * FROM abnormal_reports WHERE status = ? ORDER BY id DESC', status)
    : db.all(
      `SELECT * FROM abnormal_reports
        ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'needs_info' THEN 1 ELSE 2 END, id DESC`
    );
  return rows.map((r) => shape(db, root, r));
}

/** 单张申报。负责人、涉及的学生、管理员、学工（office）可看；别人一律 403。 */
export function reportDetail(db, root, user, reportId) {
  sweepEvidence(db, root);
  const rep = db.one('SELECT * FROM abnormal_reports WHERE id = ?', reportId);
  ensure(rep, '申报不存在', 404, 'REPORT_NOT_FOUND');
  const act = loadActivity(db, rep.activity_id);
  const allowed = isManager(db, act, user) || involves(db, rep.id, user.id)
    || hasRole(db, user.id, 'office');
  ensure(allowed, '这份申报与你无关，不能查看', 403, 'NOT_ALLOWED');
  return shape(db, root, rep);
}

/**
 * 学工审核。通过后算好删图时刻（默认一小时后），由 sweepEvidence 惰性执行。
 * 驳回必须写理由：负责人得知道下次怎么改。
 */
/**
 * 认可一份申报时，把结论落到参与记录与统计上。
 *
 * 三条口径（博士 2026-12-11 / 2026-12-14）：
 *   1. 参与者不自动获得劳动时；要拿只能走异常申报——所以这里必须能建出记录，
 *      否则「走异常申报」就是一句空话。
 *   2. 有参与记录的人按「沿用原值」处理；已正式记录的人只写差额，不覆盖原记录。
 *   3. 缺席是否记 0 由规则 absence.auto_zero 决定。
 *
 * 数额来源的先后：申报里负责人填的 proposed_minutes → 已有的建议值 → 岗位预设。
 * 三者都没有时不猜数，把这条列进 skipped 交管理员处理。
 */
function recordFromReport(db, actor, rep, items, at) {
  const year = academicYearOf(db, rep.occurred_on);
  const zeroOut = absenceAutoZero(db);
  const out = { recorded: 0, adjusted: 0, skipped: [] };

  for (const it of items) {
    const existing = db.one(
      `SELECT * FROM participations
        WHERE activity_id = ? AND student_id = ? AND source = 'activity'
        ORDER BY id DESC LIMIT 1`,
      rep.activity_id, it.student_id
    );
    const preset = db.one(
      `SELECT p.preset_minutes FROM enrollments e JOIN posts p ON p.id = e.admitted_post_id
        WHERE e.activity_id = ? AND e.student_id = ? AND e.kind = 'worker' AND e.status = 'admitted'`,
      rep.activity_id, it.student_id
    )?.preset_minutes ?? null;

    let target;
    if (it.role === 'absent') {
      target = zeroOut ? 0 : (existing?.suggested_minutes ?? preset ?? null);
    } else {
      target = it.proposed_minutes ?? existing?.suggested_minutes ?? preset ?? null;
    }

    if (target === null) {
      out.skipped.push({
        studentId: it.student_id,
        reason: '申报里没有填建议劳动时，这个人也没有岗位预设值，系统不替他定数'
      });
      continue;
    }

    if (!existing) {
      // 参与者从来没有参与记录：这里新建一条并直接记为已记录（学工认可申报就是这一动作）
      const extRef = `report:${it.id}`;
      const p = db.run(
        `INSERT INTO participations(source, activity_id, student_id, occurred_on,
                                    suggested_minutes, final_minutes, status,
                                    abnormal, abnormal_note, ext_ref, submitted_by, submitted_at, version)
         VALUES('activity', ?, ?, ?, ?, ?, 'recorded', 1, ?, ?, ?, ?, 1)`,
        rep.activity_id, it.student_id, rep.occurred_on, target, target,
        `异常申报 #${rep.id} 认可`, extRef, rep.submitted_by, at
      );
      const pid = Number(p.lastInsertRowid);
      db.run(
        `INSERT INTO ledger(student_id, source, participation_id, minutes, year, ref_key, recorded_by, recorded_at)
         VALUES(?, 'activity', ?, ?, ?, ?, ?, ?)`,
        it.student_id, pid, target, year, `rep:${it.id}`, actor.id, at
      );
      db.run('UPDATE abnormal_report_items SET participation_id = ?, result = ? WHERE id = ?', pid, 'accepted', it.id);
      out.recorded += 1;
      continue;
    }

    db.run('UPDATE abnormal_report_items SET participation_id = ?, result = ? WHERE id = ?', existing.id, 'accepted', it.id);

    if (existing.status === 'recorded') {
      // 已经进过统计：只写差额，原记录不动（06 / 17 卡）
      const base = existing.final_minutes ?? existing.suggested_minutes ?? 0;
      const delta = target - base;
      if (delta !== 0) {
        const ledgerRow = db.one('SELECT id FROM ledger WHERE participation_id = ? ORDER BY id LIMIT 1', existing.id);
        if (ledgerRow) {
          db.run(
            `INSERT INTO ledger_adjustments(ledger_id, report_id, delta_minutes, reason, approved_by, approved_at, ref_key)
             VALUES(?,?,?,?,?,?,?)`,
            ledgerRow.id, rep.id, delta,
            `异常申报 #${rep.id}：${delta > 0 ? '补' : '扣'} ${Math.abs(delta)} 分钟`,
            actor.id, at, `repdelta:${it.id}`
          );
          out.adjusted += 1;
        }
      }
      continue;
    }

    // 还在草案里（未批准）：改建议值，仍留在「待批准」由学工一次批
    db.run(
      `UPDATE participations SET suggested_minutes = ?, abnormal = 1, abnormal_note = ?,
              version = version + 1 WHERE id = ?`,
      target, `异常申报 #${rep.id} 认可`, existing.id
    );
    out.recorded += 1;
  }

  return out;
}

function validateReviewNote(action, note) {
  ensure(note == null || (typeof note === 'string' && note.length <= 250),
    '审核理由不能超过250字', 400, 'REASON_TOO_LONG');
  if (action === 'reject') {
    ensure(typeof note === 'string' && note.trim(), '驳回必须写理由，负责人要看到原因', 400, 'NOTE_REQUIRED');
  }
}

export function decideReport(db, root, actor, { reportId, action, note = null, expectedVersion } = {}) {
  ensure(hasRole(db, actor.id, 'office'), '只有学工可以审核申报', 403, 'NOT_AUTHORIZED');
  ensure(action === 'accept' || action === 'reject', '审核动作只能是「通过」或「驳回」', 400, 'BAD_ACTION');

  return db.tx(() => {
    const rep = db.one('SELECT * FROM abnormal_reports WHERE id = ?', reportId);
    ensure(rep, '申报不存在', 404, 'REPORT_NOT_FOUND');
    ensure(rep.status === 'pending' || rep.status === 'needs_info', '这份申报已经处理过', 409, 'INVALID_STATUS');
    if (expectedVersion !== undefined) {
      ensure(rep.version === expectedVersion, '申报已更新，请刷新后重试', 409, 'VERSION_CONFLICT');
    }
    validateReviewNote(action, note);

    const at = nowIso();
    const minutes = retentionMinutes(db);
    const deleteAfter = action === 'accept'
      ? new Date(Date.parse(at) + minutes * 60_000).toISOString()
      : null;

    db.run(
      `UPDATE abnormal_reports SET status = ?, reviewer_id = ?, reviewed_at = ?, review_note = ?,
              delete_after = ?, version = version + 1, updated_at = ? WHERE id = ?`,
      action === 'accept' ? 'accepted' : 'rejected', actor.id, at,
      note?.trim() || null, deleteAfter, at, reportId
    );

    const act = loadActivity(db, rep.activity_id);
    const items = db.all('SELECT * FROM abnormal_report_items WHERE report_id = ?', reportId);

    // 认可即落记录：负责人提交的「建议劳动时」在这里变成参与记录 / 统计差额。
    // 不认可什么都不写——驳回的单子不进入劳动时。
    let recorded = null;
    if (action === 'accept') {
      recorded = recordFromReport(db, actor, rep, items, at);
      if (recorded.recorded > 0 || recorded.adjusted > 0) {
        db.run("UPDATE abnormal_reports SET status = 'recorded' WHERE id = ?", reportId);
      }
    }

    notifyUser(db, rep.submitted_by, {
      category: 'report',
      eventKey: `report.decided:${reportId}:${action}`,
      title: `${action === 'accept' ? '申报已认可' : '申报被驳回'}：${act.title}`,
      body: action === 'accept'
        ? `学工已认可这份申报。图片将在 ${minutes} 分钟后自动删除，单子与文字说明保留。`
        : `原因：${note.trim()}。可以补正后重新提交一份。`,
      link: `/manage/${act.id}`
    });
    for (const it of items) {
      if (it.student_id === rep.submitted_by) continue;
      notifyUser(db, it.student_id, {
        category: 'report',
        eventKey: `report.decided:${reportId}:${it.student_id}`,
        title: `${action === 'accept' ? '涉及你的申报已认可' : '涉及你的申报被驳回'}：${act.title}`,
        body: action === 'accept' ? '学工已认可这份申报，劳动时会按核实结果处理。' : `原因：${note.trim()}`,
        link: '/my/reports'
      });
    }

    db.audit({
      actorId: actor.id, action: `report.${action}`, targetType: 'report', targetId: reportId,
      detail: { activityId: act.id, note: note ?? null, deleteAfter, recorded }
    });

    return {
      reportId,
      status: recorded && (recorded.recorded > 0 || recorded.adjusted > 0) ? 'recorded' : (action === 'accept' ? 'accepted' : 'rejected'),
      deleteAfter,
      recorded
    };
  });
}

/** 供健康检查/启动时调一次：把到期的图删掉。 */
export function sweepAllEvidence(db, root) {
  return sweepEvidence(db, root);
}

/**
 * 批量审核异常申报：勾选多份，一次性「通过」或「驳回」。
 * 学工在「待我审核」版面勾选后调用。逐份复用 decideReport 的落账逻辑，
 * 但整体一个事务：某一份失败则整批回滚，避免「批到一半」的中间态。
 */
export function decideReportsBatch(db, root, actor, { reportIds, action, note = null } = {}) {
  ensure(hasRole(db, actor.id, 'office'), '只有学工可以审核申报', 403, 'NOT_AUTHORIZED');
  ensure(action === 'accept' || action === 'reject', '审核动作只能是「通过」或「驳回」', 400, 'BAD_ACTION');
  const ids = [...new Set((reportIds ?? []).map(Number).filter(Number.isInteger))];
  ensure(ids.length > 0, '请选择要处理的申报', 400, 'EMPTY_SELECTION');
  ensure(ids.length <= 100, '单次最多处理 100 份申报', 400, 'TOO_MANY');

  return db.tx(() => {
    const results = [];
    for (const id of ids) {
      const rep = db.one('SELECT * FROM abnormal_reports WHERE id = ?', id);
      ensure(rep, `申报 ${id} 不存在`, 404, 'REPORT_NOT_FOUND');
      ensure(rep.status === 'pending' || rep.status === 'needs_info', `申报 ${id} 已经处理过`, 409, 'INVALID_STATUS');
      validateReviewNote(action, note);

      const at = nowIso();
      const minutes = retentionMinutes(db);
      const deleteAfter = action === 'accept'
        ? new Date(Date.parse(at) + minutes * 60_000).toISOString()
        : null;

      db.run(
        `UPDATE abnormal_reports SET status = ?, reviewer_id = ?, reviewed_at = ?, review_note = ?,
                delete_after = ?, version = version + 1, updated_at = ? WHERE id = ?`,
        action === 'accept' ? 'accepted' : 'rejected', actor.id, at,
        note?.trim() || null, deleteAfter, at, id
      );

      const act = loadActivity(db, rep.activity_id);
      const items = db.all('SELECT * FROM abnormal_report_items WHERE report_id = ?', id);

      let recorded = null;
      if (action === 'accept') {
        recorded = recordFromReport(db, actor, rep, items, at);
        if (recorded.recorded > 0 || recorded.adjusted > 0) {
          db.run("UPDATE abnormal_reports SET status = 'recorded' WHERE id = ?", id);
        }
      }

      notifyUser(db, rep.submitted_by, {
        category: 'report',
        eventKey: `report.decided:${id}:${action}`,
        title: `${action === 'accept' ? '申报已认可' : '申报被驳回'}：${act.title}`,
        body: action === 'accept'
          ? `已认可这份申报。图片将在 ${minutes} 分钟后自动删除，单子与文字说明保留。`
          : `原因：${(note ?? '').trim()}。可以补正后重新提交一份。`,
        link: `/manage/${act.id}`
      });
      for (const it of items) {
        if (it.student_id === rep.submitted_by) continue;
        notifyUser(db, it.student_id, {
          category: 'report',
          eventKey: `report.decided:${id}:${it.student_id}`,
          title: `${action === 'accept' ? '涉及你的申报已认可' : '涉及你的申报被驳回'}：${act.title}`,
          body: action === 'accept' ? '劳动时会按核实结果处理。' : `原因：${(note ?? '').trim()}`,
          link: '/my/reports'
        });
      }

      db.audit({
        actorId: actor.id, action: `report.${action}`, targetType: 'report', targetId: id,
        detail: { activityId: act.id, note: note ?? null, deleteAfter, recorded, batch: true }
      });

      results.push({
        reportId: id,
        status: recorded && (recorded.recorded > 0 || recorded.adjusted > 0) ? 'recorded' : (action === 'accept' ? 'accepted' : 'rejected')
      });
    }

    return { decided: results.length, results };
  });
}
