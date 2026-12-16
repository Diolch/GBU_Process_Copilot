// 参与记录与学工批准
//
// 链路：活动结束后，学工点「生成记录草案」→ 每人一行草案（建议值＝岗位预设劳动时）
//       → 学工批准 → 写 ledger（正式记录，唯一来源是这张表）→ 学生端才看得到。
//
// 三条边界，都是被设计文档卡住的：
//   1. 只生成工作人员。参与者不自动生成记录——口径已定（2026-12-14）：
//      参与者要么走异常申报获得劳动时，要么就没有劳动时。所以这里不替参与者拍数，
//      界面照实说明「未生成」，并指向异常申报这条路。
//   2. 缺席按已认可的异常申报走：申报里标了 absent 且已认可的人，建议值记 0 并标明原因。
//      没签到场次也不默认缺席——没有签到数据时，「没记录」不等于「没来」。
//   3. 草案可以重复生成（幂等），已经记录的不会被改回草案。

import { ensure, nowIso, AppError } from '../core/db.mjs';
import { hasRole } from './applications.mjs';
import { attendanceSummary } from './attendance.mjs';
import { academicYearLabel, DEFAULT_TZ_OFFSET, formatSchoolTime, parseSchoolTime } from './school-time.mjs';

function offsetOf(db) {
  const v = db.rule('school.timezone_offset');
  return typeof v === 'string' && v ? v : DEFAULT_TZ_OFFSET;
}

/** 能否批准劳动时：仅具备学工审核权限（office）的人；admin 本身不授予审批权。 */
function canApprove(db, actor) {
  return hasRole(db, actor.id, 'office');
}

function academicYearOf(db, occurredOn) {
  const m = Number(db.rule('academic_year.start_month') ?? 9);
  const d = Number(db.rule('academic_year.start_day') ?? 1);
  const year = academicYearLabel(`${occurredOn}T00:00`, offsetOf(db), Number.isFinite(m) ? m : 9, Number.isFinite(d) ? d : 1);
  ensure(year, `无法按学期规则换算 ${occurredOn} 的学年`, 400, 'BAD_YEAR');
  return year;
}

/** 供异常申报等模块复用同一套学年口径，避免两处各算一遍算出不同结果。 */
export { academicYearOf };

/**
 * 缺席是否自动记 0（规则 absence.auto_zero，博士 2026-12-14 明确启用）。
 * 关掉时不再自动扣为 0 —— 缺席只靠人判断，系统不替它下结论。
 */
export function absenceAutoZero(db) {
  return db.rule('absence.auto_zero') === true;
}

function loadActivity(db, activityId) {
  const a = db.one('SELECT * FROM activities WHERE id = ?', activityId);
  ensure(a, '活动不存在', 404, 'ACTIVITY_NOT_FOUND');
  return a;
}

/** 这个人在本活动里有没有「已认可」的缺席申报。 */
function absenceOf(db, activityId, studentId) {
  return db.one(
    `SELECT r.id, r.review_note FROM abnormal_reports r
       JOIN abnormal_report_items i ON i.report_id = r.id
      WHERE r.activity_id = ? AND i.student_id = ? AND i.role = 'absent' AND r.status IN ('accepted','recorded')
      ORDER BY r.id DESC LIMIT 1`,
    activityId, studentId
  );
}

/**
 * 生成草案。只处理工作人员；参与者不生成（口径未定）。
 * 幂等：同一个人同一个活动只会有一行草案，重复点不会翻倍。
 */
export function generateDrafts(db, actor, activityId) {
  ensure(canApprove(db, actor), '只有学工可以生成参与记录', 403, 'NOT_AUTHORIZED');
  const act = loadActivity(db, activityId);
  ensure(parseSchoolTime(act.end_at) <= Date.now(), '活动还没结束，不能生成参与记录', 409, 'NOT_ENDED');

  const occurredOn = formatSchoolTime(act.start_at, offsetOf(db)).slice(0, 10);
  const at = nowIso();

  return db.tx(() => {
    const workers = db.all(
      `SELECT e.id, e.student_id, e.admitted_post_id, u.name, u.student_no,
              p.preset_minutes, p.name AS post_name
         FROM enrollments e
         JOIN users u ON u.id = e.student_id
         LEFT JOIN posts p ON p.id = e.admitted_post_id
        WHERE e.activity_id = ? AND e.kind = 'worker' AND e.status = 'admitted'
        ORDER BY e.id`,
      activityId
    );

    let created = 0; let kept = 0; let absent = 0; let noCheck = 0; let halfCheck = 0;

    // 本活动有没有签到数据，决定「某人没有记录」要不要标出来。
    // 整个活动一条签到都没有，说明这一场根本没接入签到——那时缺记录是常态，不是异常。
    const marks = attendanceSummary(db, activityId);
    const hasAttendanceData = marks.size > 0;
    const off = offsetOf(db);

    for (const w of workers) {
      const extRef = `act:${activityId}:stu:${w.student_id}`;
      const exists = db.one('SELECT id, status FROM participations WHERE source = ? AND ext_ref = ?', 'activity', extRef);
      if (exists) { kept += 1; continue; }

      const miss = absenceOf(db, activityId, w.student_id);
      const mark = marks.get(w.student_id) ?? null;
      const zeroOut = absenceAutoZero(db);

      // 建议值仍取岗位预设：签到只证明「来没来」，不改变这个岗位给多少劳动时。
      // 早退、加班这类差额走异常申报，不在这里替人算。
      // 缺席是否记 0 由规则 absence.auto_zero 决定（2026-12-14 明确为开）。
      const suggested = miss && zeroOut ? 0 : (w.preset_minutes ?? null);

      let abnormal = 0;
      const notes = [];
      if (miss) {
        abnormal = 1; absent += 1;
        notes.push(zeroOut ? '已认可的异常申报：缺席，记 0' : '已认可的异常申报：缺席（未开启自动记 0，按预设值，请人工核对）');
      }

      if (!miss && hasAttendanceData) {
        if (!mark) {
          // 没有记录不等于没来：设备漏扫、代扫失败都会这样。只提示核对，不扣时。
          abnormal = 1; noCheck += 1;
          notes.push('本场有签到数据，但这个人没有签到记录，请核对是否实际到场');
        } else if (mark.checkIn && !mark.checkOut) {
          abnormal = 1; halfCheck += 1;
          notes.push(`有签到（${formatSchoolTime(mark.checkIn, off)}）没有签退，请核对离场时间`);
        } else if (mark.checkIn && mark.checkOut) {
          notes.push(`签到 ${formatSchoolTime(mark.checkIn, off)} / 签退 ${formatSchoolTime(mark.checkOut, off)}`);
        }
      }

      db.run(
        `INSERT INTO participations(source, activity_id, student_id, post_id, occurred_on,
                                    raw_minutes, suggested_minutes, final_minutes, status,
                                    abnormal, abnormal_note, ext_ref, submitted_by, submitted_at, version)
         VALUES('activity', ?, ?, ?, ?, NULL, ?, NULL, 'submitted', ?, ?, ?, ?, ?, 1)`,
        activityId, w.student_id, w.admitted_post_id, occurredOn,
        suggested, abnormal, notes.length ? notes.join('；') : null, extRef, actor.id, at
      );
      created += 1;
    }

    db.audit({
      actorId: actor.id, action: 'record.generate', targetType: 'activity', targetId: activityId,
      detail: { created, kept, absent, noCheck, halfCheck, hasAttendanceData }
    });

    const participantAdmitted = db.one(
      "SELECT COUNT(*) AS n FROM enrollments WHERE activity_id = ? AND kind = 'participant' AND status = 'admitted'",
      activityId
    ).n;

    return {
      activityId, occurredOn, created, kept, absent, noCheck, halfCheck,
      hasAttendanceData,
      attendanceNote: hasAttendanceData
        ? null
        : '本场没有接入签到数据，所以不判断谁没到场；缺席只能靠负责人提交异常申报。',
      skippedParticipants: participantAdmitted,
      // 没生成参与者的原因要说清楚，不能让管理员以为系统漏了
      participantNote: participantAdmitted > 0
        ? `有 ${participantAdmitted} 名参与者未生成记录：参与者不自动获得劳动时，要拿只能由负责人提交异常申报、由学工核实后记录。`
        : null
    };
  });
}

/** 待批准清单（默认只看 submitted）。 */
export function listRecords(db, actor, { status = 'submitted', activityId = null } = {}) {
  ensure(canApprove(db, actor) || hasRole(db, actor.id, 'admin'), '只有学工或管理员可以查看参与记录', 403, 'NOT_AUTHORIZED');
  const rows = db.all(
    `SELECT p.*, u.name, u.student_no, u.class_name, a.title,
            post.name AS post_name, post.preset_minutes
       FROM participations p
       JOIN users u ON u.id = p.student_id
       JOIN activities a ON a.id = p.activity_id
       LEFT JOIN posts post ON post.id = p.post_id
      WHERE p.status = ? ${activityId ? 'AND p.activity_id = ?' : ''}
      ORDER BY a.start_at DESC, p.id`,
    ...(activityId ? [status, activityId] : [status])
  );
  return rows.map((r) => ({
    participationId: r.id,
    activityId: r.activity_id,
    activityTitle: r.title,
    studentId: r.student_id,
    name: r.name,
    studentNo: r.student_no,
    className: r.class_name,
    postName: r.post_name,
    suggestedMinutes: r.suggested_minutes,
    finalMinutes: r.final_minutes,
    status: r.status,
    abnormal: r.abnormal === 1,
    abnormalNote: r.abnormal_note,
    occurredOn: r.occurred_on
  }));
}

/**
 * 批准并记录。整批一个事务：要么全记，要么全不记。
 * ledger 的 ref_key 用参与记录编号，重复批准不会产生第二条正式记录。
 */
export function approveRecords(db, actor, { participationIds, note = null } = {}) {
  ensure(canApprove(db, actor), '只有学工可以批准记录', 403, 'NOT_AUTHORIZED');
  const ids = [...new Set((participationIds ?? []).map(Number).filter(Number.isInteger))];
  ensure(ids.length > 0, '请选择要批准的记录', 400, 'EMPTY_SELECTION');
  ensure(ids.length <= 500, '单次最多批准 500 条', 400, 'TOO_MANY');

  return db.tx(() => {
    const at = nowIso();
    const results = [];
    for (const id of ids) {
      const p = db.one('SELECT * FROM participations WHERE id = ?', id);
      if (!p) throw new AppError('RECORD_NOT_FOUND', `参与记录 ${id} 不存在`, 404);
      if (p.status === 'recorded') { results.push({ id, skipped: 'already_recorded' }); continue; }
      ensure(p.status === 'submitted', `记录 ${id} 当前状态不能批准（${p.status}）`, 409, 'INVALID_STATUS');
      ensure(Number.isInteger(p.suggested_minutes), `记录 ${id} 还没有建议值，不能批准`, 409, 'NO_SUGGESTED');

      const minutes = p.suggested_minutes;
      const year = academicYearOf(db, p.occurred_on);

      db.run(
        "UPDATE participations SET status = 'recorded', final_minutes = ?, version = version + 1 WHERE id = ?",
        minutes, id
      );
      db.run(
        `INSERT INTO ledger(student_id, source, participation_id, minutes, year, ref_key, recorded_by, recorded_at)
         VALUES(?, 'activity', ?, ?, ?, ?, ?, ?)`,
        p.student_id, id, minutes, year, `part:${id}`, actor.id, at
      );
      results.push({ id, minutes, year });
    }

    db.audit({
      actorId: actor.id, action: 'record.approve', targetType: 'participation', targetId: null,
      detail: { ids, note: note ?? null }
    });
    return { approved: results.filter((r) => !r.skipped).length, results };
  });
}

/** 某个学生的正式记录（只含已记录的），供学生端与导出共用。 */
export function formalRecords(db, { studentId = null } = {}) {
  const rows = db.all(
    `SELECT l.id, l.student_id, l.minutes, l.year, l.recorded_at, u.name, u.student_no, u.class_name,
            a.title, a.id AS activity_id
       FROM ledger l
       JOIN users u ON u.id = l.student_id
       LEFT JOIN participations p ON p.id = l.participation_id
       LEFT JOIN activities a ON a.id = p.activity_id
      WHERE (? IS NULL OR l.student_id = ?)
      ORDER BY l.recorded_at DESC, l.id DESC`,
    studentId, studentId
  );
  return rows;
}

/** 已结束、可以生成记录的活动（管理台下拉用）。 */
export function listEndedActivities(db, actor) {
  ensure(canApprove(db, actor) || hasRole(db, actor.id, 'admin'), '只有学工或管理员可以查看已结束活动', 403, 'NOT_AUTHORIZED');
  const at = nowIso();
  return db.all(
    `SELECT id AS activityId, title, end_at AS endAt, status
       FROM activities WHERE end_at <= ? AND status != 'cancelled'
      ORDER BY end_at DESC LIMIT 100`,
    at
  ).map((a) => ({ ...a, endText: formatSchoolTime(a.endAt, offsetOf(db)) }));
}

// ── 批量导入劳动时（「签到接入」版面） ──────────────────────────────────
// 场景：把过往的历史劳动时一次性补录进系统（不是签到记录）。
// 管理员填一个「活动名称 + 活动日期 + 统一劳动时」，再导入一份学生清单
// （学号、姓名、年级），系统为每个人直接生成一条「已记录」的参与认定与统计，
// 相当于学校统一发放劳动时。来源统一记 source='school_batch'。

const STUDENT_NO_RE = /^\d{8}$/;

/**
 * 解析批量导入的清单。列：学号、姓名（、年级，选填）。
 * 返回 { rows, errors }。纯函数，便于单独测。
 */
export function parseHoursRows(text) {
  return parseHoursText(text ?? '');
}

function parseHoursText(text) {
  const raw = String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = raw.split('\n');
  const rows = [];
  const errors = [];
  const seen = new Set();

  const split = (line) => {
    const cells = [];
    let cur = '';
    let quoted = false;
    const sep = line.includes('\t') && !line.includes(',') ? '\t' : ',';
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (quoted) {
        if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i += 1; } else quoted = false; }
        else cur += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === sep) { cells.push(cur); cur = ''; }
      else cur += ch;
    }
    cells.push(cur);
    return cells.map((c) => c.trim());
  };

  lines.forEach((line, idx) => {
    const lineNo = idx + 1;
    if (!line.trim()) return;
    const cells = split(line);
    if (cells.length && (cells[0] === '学号' || cells.join('').includes('学号'))) return;
    const [studentNo = '', name = '', grade = ''] = cells;
    if (cells.length < 2) {
      errors.push({ line: lineNo, studentNo, reason: '列数不足，应为「学号,姓名,年级」' });
      return;
    }
    if (!STUDENT_NO_RE.test(studentNo)) {
      errors.push({ line: lineNo, studentNo, reason: `学号必须是八位数字，实际是「${studentNo}」` });
      return;
    }
    if (!name) { errors.push({ line: lineNo, studentNo, reason: '姓名为空' }); return; }
    if (seen.has(studentNo)) {
      errors.push({ line: lineNo, studentNo, reason: `学号与前面的行重复` });
      return;
    }
    seen.add(studentNo);
    rows.push({ line: lineNo, studentNo, name, grade: grade || null });
  });

  if (!lines.some((l) => l.trim())) errors.push({ line: 1, studentNo: '', reason: '文件是空的' });
  return { rows, errors };
}

/**
 * 批量导入劳动时。管理员或学工可用；与活动结束后的学工审批独立。
 * input: { title, workDate, hours, text } 或 { title, workDate, hours, buffer }
 * 每人生成一条 source='school_batch' 的已记录参与认定 + 统计。
 * 整份校验：有学号对不上或格式错，整份不写库。
 */
export function importHoursBatch(db, actor, { title, workDate, hours, text = null, buffer = null } = {}) {
  ensure(hasRole(db, actor.id, 'admin') || canApprove(db, actor), '只有管理员或学工可以导入劳动时', 403, 'NOT_AUTHORIZED');
  ensure(typeof title === 'string' && title.trim(), '活动名称不能为空', 400, 'TITLE_REQUIRED');
  ensure(workDate && !Number.isNaN(Date.parse(workDate)), '活动日期无法识别', 400, 'BAD_DATE');
  const h = Number(hours);
  ensure(Number.isFinite(h) && h > 0 && h <= 24, '劳动时必须大于 0 且不超过 24 小时', 400, 'BAD_HOURS');
  const minutes = Math.round(h * 60);

  const { rows, errors } = parseHoursText(text ?? '');
  if (errors.length) return { imported: false, total: rows.length + errors.length, recorded: 0, errors };
  ensure(rows.length > 0, '文件里没有可导入的行', 400, 'EMPTY_ROSTER');
  ensure(rows.length <= 5000, '单次最多导入 5000 行', 400, 'TOO_MANY_ROWS');

  const occurredOn = String(workDate).slice(0, 10);
  const year = academicYearOf(db, occurredOn);
  const at = nowIso();

  // 先核对学号都能对上，有对不上的整份不写
  const unmatched = [];
  const resolved = [];
  for (const r of rows) {
    const u = db.one("SELECT id, name FROM users WHERE student_no = ? AND role_type = 'student'", r.studentNo);
    if (!u) { unmatched.push({ line: r.line, studentNo: r.studentNo, reason: '学号不在名册里' }); continue; }
    resolved.push({ ...r, id: u.id, dbName: u.name });
  }
  if (unmatched.length) {
    return { imported: false, total: rows.length, recorded: 0, errors: unmatched };
  }

  return db.tx(() => {
    let recorded = 0;
    for (const r of resolved) {
      const extRef = `hoursbatch:${title.trim()}:${occurredOn}:${r.studentNo}`;
      // 幂等：同一个人同一次导入不重复写
      const exists = db.one("SELECT id FROM participations WHERE source = 'school_batch' AND ext_ref = ?", extRef);
      if (exists) continue;

      const p = db.run(
        `INSERT INTO participations(source, student_id, occurred_on, suggested_minutes, final_minutes,
                                    status, ext_ref, submitted_by, submitted_at, version)
         VALUES('school_batch', ?, ?, ?, ?, 'recorded', ?, ?, ?, 1)`,
        r.id, occurredOn, minutes, minutes, extRef, actor.id, at
      );
      const pid = Number(p.lastInsertRowid);
      db.run(
        `INSERT INTO ledger(student_id, source, participation_id, minutes, year, ref_key, recorded_by, recorded_at)
         VALUES(?, 'school_batch', ?, ?, ?, ?, ?, ?)`,
        r.id, pid, minutes, year, `hoursbatch:${pid}`, actor.id, at
      );
      recorded += 1;
    }

    db.audit({
      actorId: actor.id, action: 'record.import_hours', targetType: 'school_batch', targetId: null,
      detail: { title: title.trim(), workDate: occurredOn, hours: h, total: resolved.length, recorded }
    });

    return { imported: true, total: resolved.length, recorded, errors: [] };
  });
}
