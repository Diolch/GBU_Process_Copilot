// 签到接入
//
// 依据设计文档 14（外部接入）与 16（参与记录提交）。这一层只做三件事：
// 把事实照收下来、把有问题的留在明面上、供之后补正归位。
//
// 当前签到事实只有两条来源：
//   - 现场扫码（source='web'，见 checkin.mjs）：学生手机扫负责人二维码签到签退。
//   - 签到表导入（source='csv'，本文件）：纸质表录成三列后整份导入。
// 外部 HMAC 接入（小程序/设备直连）已移除——站内扫码替代了它，无需维护连接与密钥。
//
// 四条不越界的判断：
//   1. 收到数据不等于认定劳动时。这里只写 attendance_events，绝不碰 ledger。
//   2. 重复接收同版本不重复累计；新版本取代旧版本，旧行不删不覆盖（superseded_by 指向新行）。
//   3. 相同版本内容不同 → 进 ingest_conflicts，两边都留，报告出来，不自选一边。
//   4. 学号对不上、活动不存在、字段不明 → 照样存原始记录，标 unmapped / reject_reason，
//      之后能补正重处理。丢掉的记录是无法补正的。

import crypto from 'node:crypto';
import { ensure, nowIso } from '../core/db.mjs';
import { hasRole } from './applications.mjs';
import { parseSchoolTime, formatSchoolTime, DEFAULT_TZ_OFFSET } from './school-time.mjs';
import { normalizeCsv, splitCsvLine } from '../core/csv.mjs';

const MAX_EVENTS = 200;
const KINDS = new Set(['check_in', 'check_out']);

function offsetOf(db) {
  const v = db.rule('school.timezone_offset');
  return typeof v === 'string' && v ? v : DEFAULT_TZ_OFFSET;
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

// ── 收事件 ──────────────────────────────────────────────────────────────

function normalizeEvent(db, raw, index) {
  const tag = `第 ${index + 1} 条`;
  if (!raw || typeof raw !== 'object') return { reject: `${tag}不是对象` };

  const externalId = String(raw.externalId ?? '').trim();
  if (!externalId || externalId.length > 100) return { reject: `${tag}缺少外部编号（或超过 100 字）` };

  const version = Number(raw.version ?? 1);
  if (!Number.isInteger(version) || version < 1) return { reject: `${tag}版本号必须是正整数` };

  const kind = String(raw.kind ?? '').trim();
  if (!KINDS.has(kind)) return { reject: `${tag}类型只能是 check_in 或 check_out` };

  const at = parseSchoolTime(raw.occurredAt, offsetOf(db));
  if (Number.isNaN(at)) return { reject: `${tag}发生时间无法识别：${raw.occurredAt ?? '空'}` };

  // 学号格式先在这里挡一道，避免把明显不是学号的东西写进库
  const studentNo = String(raw.studentNo ?? '').trim();
  const studentOk = /^\d{8}$/.test(studentNo);

  return {
    externalId, version, kind,
    occurredAt: new Date(at).toISOString(),
    studentNo, studentNoLooksValid: studentOk,
    activityId: Number.isInteger(Number(raw.activityId)) && Number(raw.activityId) > 0 ? Number(raw.activityId) : null,
    postId: Number.isInteger(Number(raw.postId)) && Number(raw.postId) > 0 ? Number(raw.postId) : null,
    raw
  };
}

/**
 * 收一批事件。返回逐条结果，不因单条失败回滚整批——
 * 外部系统一次送一百条，其中一条学号打错，不该让另外九十九条也进不来。
 * 拒收的条目不写 attendance_events，但会把原因原文放进批次结果，方便对方重发。
 */
export function ingestEvents(db, { source, events, autoSupersede = false } = {}) {
  ensure(Array.isArray(events) && events.length > 0, 'events 必须是非空数组', 400, 'EMPTY_BATCH');
  ensure(events.length <= MAX_EVENTS, `单批最多 ${MAX_EVENTS} 条`, 400, 'BATCH_TOO_LARGE');

  const at = nowIso();
  return db.tx(() => {
    const results = [];
    let accepted = 0; let duplicated = 0; let conflicted = 0; let stale = 0; let rejected = 0;

    events.forEach((raw, i) => {
      const n = normalizeEvent(db, raw, i);
      if (n.reject) {
        rejected += 1;
        results.push({ index: i, status: 'rejected', reason: n.reject });
        return;
      }

      // 学号查人：查不到照存，标 unmapped，等补正
      const stu = n.studentNoLooksValid
        ? db.one('SELECT id FROM users WHERE student_no = ?', n.studentNo)
        : undefined;
      let rejectReason = null;
      if (!n.studentNoLooksValid) rejectReason = `学号不是八位数字：${n.studentNo || '空'}`;
      else if (!stu) rejectReason = `没有学号为 ${n.studentNo} 的学生`;

      // 活动引用：给了但不存在，就把引用丢掉并记下原因，不编关联
      let activityId = n.activityId;
      if (activityId && !db.one('SELECT id FROM activities WHERE id = ?', activityId)) {
        rejectReason = rejectReason ? `${rejectReason}；活动 ${activityId} 不存在` : `活动 ${activityId} 不存在`;
        activityId = null;
      }
      let postId = n.postId;
      if (postId) {
        const post = db.one('SELECT id FROM posts WHERE id = ? AND (? IS NULL OR activity_id = ?)', postId, activityId, activityId);
        if (!post) postId = null;
      }

      const payload = JSON.stringify(n.raw);
      const digest = sha256(payload);

      // 版本裁决：同编号的所有旧行都在这里看
      const prev = db.all(
        `SELECT * FROM attendance_events
          WHERE source = ? AND external_id = ? ORDER BY external_version DESC LIMIT 1`,
        source, n.externalId
      )[0];

      if (prev) {
        if (n.version === prev.external_version) {
          if (prev.payload_sha256 && prev.payload_sha256 === digest) {
            duplicated += 1;
            results.push({ index: i, externalId: n.externalId, status: 'duplicate', reason: '同一版本、同样内容，已忽略' });
            return;
          }
          if (!autoSupersede) {
            // 外部接口：同版本内容不同就是「对方改了口径但又说没改版本」，不能替谁做主
            db.run(
              `INSERT INTO ingest_conflicts(source, external_id, external_version, existing_sha256, incoming_sha256, payload, created_at)
               VALUES(?,?,?,?,?,?,?)`,
              source, n.externalId, n.version, prev.payload_sha256 ?? null, digest, payload, at
            );
            conflicted += 1;
            results.push({
              index: i, externalId: n.externalId, status: 'conflict',
              reason: '同一版本的内容与先前的不同，已单独记录，需人工核对；先到的那条没有被改'
            });
            return;
          }
          // 人工填报（CSV）：改一行时间后整份重导是最常见的更正方式，
          // 让它自动成为新版本、旧的被取代。改的人是有名有姓的负责人，有审计可查，
          // 与「外部系统自说自话」不是同一种信任模型。
          n.version = prev.external_version + 1;
        } else if (n.version < prev.external_version) {
          stale += 1;
          results.push({
            index: i, externalId: n.externalId, status: 'stale',
            reason: `版本 ${n.version} 低于已收到的 ${prev.external_version}，旧数据不覆盖新数据`
          });
          return;
        }
      }

      const ins = db.run(
        `INSERT INTO attendance_events(source, external_id, external_version, activity_id, student_id,
                                       post_id, kind, occurred_at, received_at, status, payload, payload_sha256, reject_reason)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        source, n.externalId, n.version, activityId, stu?.id ?? null,
        postId, n.kind, n.occurredAt, at, stu ? 'valid' : 'unmapped', payload, digest, rejectReason
      );
      const eventId = Number(ins.lastInsertRowid);

      // 新版本取代所有更旧的版本：只标指向，不改对方内容
      if (prev) {
        db.run(
          `UPDATE attendance_events SET superseded_by = ?
            WHERE source = ? AND external_id = ? AND external_version < ? AND superseded_by IS NULL`,
          eventId, source, n.externalId, n.version
        );
      }

      accepted += 1;
      results.push({
        index: i, externalId: n.externalId, eventId, version: n.version, status: 'accepted',
        studentId: stu?.id ?? null, note: rejectReason
      });
    });

    const batch = db.run(
      `INSERT INTO ingest_batches(source, received_at, total, accepted, duplicated, conflicted, stale, rejected, note)
       VALUES(?,?,?,?,?,?,?,?,?)`,
      source, at, events.length, accepted, duplicated, conflicted, stale, rejected,
      conflicted > 0 ? '有同版本内容冲突，见 ingest_conflicts' : null
    );

    return {
      batchId: Number(batch.lastInsertRowid),
      source, total: events.length, accepted, duplicated, conflicted, stale, rejected, results
    };
  });
}

// ── 表格导入：没有扫码设备时的那条路 ────────────────────────────────────

const KIND_ALIASES = new Map([
  ['签到', 'check_in'], ['进场', 'check_in'], ['来了', 'check_in'], ['check_in', 'check_in'], ['in', 'check_in'],
  ['签退', 'check_out'], ['离场', 'check_out'], ['走了', 'check_out'], ['check_out', 'check_out'], ['out', 'check_out']
]);

/**
 * 一条签到时间。三种写法都收：
 *   2026-12-20 08:55 / 2026-12-20 08:55:30 / 2026/12/20 8:55
 *   08:55（只写时刻时，日期取活动当天——纸质签到表常只写几点几分）
 */
function parseCsvTime(text, fallbackDate) {
  const v = String(text ?? '').trim();
  if (!v) return null;
  const full = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(v);
  if (full) {
    const [, y, mo, d, h, mi, s = '00'] = full;
    return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}T${String(h).padStart(2, '0')}:${mi}:${s}`;
  }
  const clock = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(v);
  if (clock && fallbackDate) {
    const [, h, mi, s = '00'] = clock;
    return `${fallbackDate}T${String(h).padStart(2, '0')}:${mi}:${s}`;
  }
  return null;
}

/**
 * 导入一张签到表。列：学号、类型（签到/签退）、时间，第四列姓名可选（只用来核对，不入库）。
 *
 * 与外部接口相反，这里「一行不合格就整份不导」：
 * 接口是机器发的，逐条回执可以补发；表格是人发的，只有一次机会，而且漏掉的那一行
 * 等于一个人少算了劳动时——而他自己不会知道被漏了。宁可整份退回改一遍。
 */
export function importAttendanceCsv(db, actor, { activityId, text, dryRun = false } = {}) {
  const act = db.one('SELECT * FROM activities WHERE id = ?', Number(activityId));
  ensure(act, '活动不存在', 404, 'ACTIVITY_NOT_FOUND');
  // 入口已移到管理员端，只允许管理员导入（用于收录历史/存量数据）。
  const allowed = hasRole(db, actor.id, 'admin');
  ensure(allowed, '只有管理员可以导入签到表', 403, 'NOT_ADMIN');

  const fallbackDate = formatSchoolTime(act.start_at, offsetOf(db)).slice(0, 10);
  const lines = normalizeCsv(text).split('\n');
  const rows = [];
  const errors = [];
  const seqOf = new Map(); // 同一人同一类型出现多次（离开又回来）时用它区分

  lines.forEach((line, idx) => {
    const lineNo = idx + 1;
    if (!line.trim()) return;
    const cells = splitCsvLine(line);
    if (cells.length && (cells[0] === '学号' || cells.join('').includes('类型'))) return; // 表头

    const [studentNo = '', kindText = '', timeText = '', nameText = ''] = cells;
    if (cells.length < 3) {
      errors.push({ line: lineNo, studentNo, reason: '列数不足三列，应为「学号,类型,时间」' });
      return;
    }
    if (!/^\d{8}$/.test(studentNo)) {
      errors.push({ line: lineNo, studentNo, reason: '学号不是八位数字' });
      return;
    }
    const kind = KIND_ALIASES.get(kindText.trim().toLowerCase());
    if (!kind) {
      errors.push({ line: lineNo, studentNo, reason: `类型「${kindText}」看不懂，只能写签到或签退` });
      return;
    }
    const time = parseCsvTime(timeText, fallbackDate);
    if (!time) {
      errors.push({ line: lineNo, studentNo, reason: `时间「${timeText}」看不懂，写成 2026-12-20 08:55 这样` });
      return;
    }

    // 同一个人同一类型第几次出现：用于区分「离开又回来」，也让整份重导保持同一个编号
    const seqKey = `${studentNo}|${kind}`;
    const seq = (seqOf.get(seqKey) ?? 0) + 1;
    seqOf.set(seqKey, seq);

    rows.push({
      line: lineNo, studentNo, kind, occurredAt: time, name: nameText,
      externalId: `csv:${act.id}:${studentNo}:${kind}:${seq}`
    });
  });

  if (rows.length === 0 && errors.length === 0) {
    return { imported: false, total: 0, errors: [{ line: 0, studentNo: '', reason: '文件里没有可导入的行' }] };
  }
  if (errors.length > 0) {
    return { imported: false, total: rows.length, errors };
  }

  if (dryRun) {
    return {
      imported: false, dryRun: true, total: rows.length, errors: [],
      checkIn: rows.filter((r) => r.kind === 'check_in').length,
      checkOut: rows.filter((r) => r.kind === 'check_out').length,
      people: new Set(rows.map((r) => r.studentNo)).size
    };
  }

  const r = ingestEvents(db, {
    source: 'csv',
    autoSupersede: true,
    events: rows.map((x) => ({
      externalId: x.externalId, version: 1, kind: x.kind,
      studentNo: x.studentNo, activityId: act.id, occurredAt: x.occurredAt
    }))
  });

  const unmatched = r.results.filter((x) => x.status === 'accepted' && !x.studentId);
  db.audit({
    actorId: actor.id, action: 'attendance.import', targetType: 'activity', targetId: act.id,
    detail: { total: rows.length, accepted: r.accepted, duplicated: r.duplicated, unmatched: unmatched.length }
  });

  return {
    imported: true, total: rows.length, accepted: r.accepted, duplicated: r.duplicated,
    unmatched: unmatched.length, errors: [],
    // 学号对不上的不算失败：记录已经存下，补名册后能归位
    note: unmatched.length
      ? `有 ${unmatched.length} 条学号不在名册里，已原样保存；等这些学生进名册后点「重新匹配」就能归位。`
      : null
  };
}

// ── 整理：把签到事实变成管理员能核对的提示 ──────────────────────────────

/**
 * 某活动的签到概况。只统计「当前有效」的事件：
 * 被新版本取代的旧行（superseded_by 非空）与 disputed 不算。
 */
export function attendanceSummary(db, activityId) {
  const rows = db.all(
    `SELECT student_id, kind, occurred_at
       FROM attendance_events
      WHERE activity_id = ? AND superseded_by IS NULL AND status = 'valid' AND student_id IS NOT NULL
      ORDER BY student_id, occurred_at`,
    activityId
  );
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.student_id)) map.set(r.student_id, { checkIn: null, checkOut: null, count: 0 });
    const s = map.get(r.student_id);
    s.count += 1;
    if (r.kind === 'check_in' && !s.checkIn) s.checkIn = r.occurred_at;
    if (r.kind === 'check_out') s.checkOut = r.occurred_at; // 取最后一次签退
  }
  return map;
}

/** 补正：把当时没匹配上学号的记录再试一次（学生后来才导入名册）。 */
export function remapUnmapped(db, actor, { activityId = null } = {}) {
  ensure(hasRole(db, actor.id, 'admin'), '只有管理员可以补正接入记录', 403, 'NOT_ADMIN');
  return db.tx(() => {
    const rows = db.all(
      `SELECT id, payload FROM attendance_events
        WHERE student_id IS NULL ${activityId ? 'AND activity_id = ?' : ''}
        ORDER BY id`,
      ...(activityId ? [activityId] : [])
    );
    let fixed = 0;
    for (const r of rows) {
      let raw;
      try { raw = JSON.parse(r.payload ?? '{}'); } catch { continue; }
      const no = String(raw.studentNo ?? '').trim();
      if (!/^\d{8}$/.test(no)) continue;
      const stu = db.one('SELECT id FROM users WHERE student_no = ?', no);
      if (!stu) continue;
      db.run("UPDATE attendance_events SET student_id = ?, status = 'valid', reject_reason = NULL WHERE id = ?", stu.id, r.id);
      fixed += 1;
    }
    if (fixed > 0) {
      db.audit({ actorId: actor.id, action: 'ingest.remap', targetType: 'attendance_event', targetId: null, detail: { fixed, activityId } });
    }
    return { scanned: rows.length, fixed };
  });
}

/** 接入状态：最近批次 + 尚未匹配的条数。管理员要能回答「昨天的数据到了吗」。 */
export function ingestStatus(db, actor, { limit = 20 } = {}) {
  ensure(hasRole(db, actor.id, 'admin'), '只有管理员可以查看接入状态', 403, 'NOT_ADMIN');
  const off = offsetOf(db);
  const batches = db.all(
    'SELECT * FROM ingest_batches ORDER BY received_at DESC LIMIT ?', Math.min(Math.max(Number(limit) || 20, 1), 100)
  ).map((b) => ({
    batchId: b.id, source: b.source, total: b.total, accepted: b.accepted,
    duplicated: b.duplicated, conflicted: b.conflicted, stale: b.stale, rejected: b.rejected,
    note: b.note, receivedAtText: formatSchoolTime(b.received_at, off)
  }));
  const unmapped = db.one(
    "SELECT COUNT(*) AS n FROM attendance_events WHERE student_id IS NULL AND superseded_by IS NULL"
  ).n;
  const conflicts = db.one('SELECT COUNT(*) AS n FROM ingest_conflicts').n;
  return { batches, unmapped, conflicts };
}
