// 站内扫码签到
//
// 主路径：不接入外部小程序、不依赖扫码硬件，用「负责人页展示二维码 + 学生手机扫码签到」。
// 二维码每 60 秒换一次，内容带 HMAC 签名，降低旧截图复用风险；不能阻止有效期内转发代签。
//
// 与 attendance.mjs 的关系：
//   - 这里只产生/校验「现场签到」这一条路，落库仍复用 attendance_events 表，来源记为 web。
//   - 不碰 ledger / participations：参与者签到不自动计劳动时（2026-12-14 定），
//     计劳动时仍走既有的「异常申报 → 管理员认可」或「生成草案 → 批准」闭环。
//
// 三条校验（缺一不可）：
//   1. 录取名单内：该学生在这项活动里必须是 admitted（工作人员或参与者）。
//   2. 时间窗内：由全局规则给出默认，负责人可对单个活动覆盖，且受管理员上限约束。
//   3. 未重复：同一个人同一种类型（签到/签退）只记一次，重复点不累计。
//
// 时间窗（2026-12-16 定）：
//   - 签到窗 = [开始 - checkin.open_before, 结束 + checkin.open_after]
//   - 签退窗 = [结束 - checkin.close_before, 结束 + checkin.close_after]
//   - 默认：open_before 20 / open_after 10 / close_before 10 / close_after 20（分钟）
//   - 负责人可对单个活动覆盖四个值，但每个方向都不得超过 checkin.max_window（默认 30 分钟）

import crypto from 'node:crypto';
import qrcode from 'qrcode-generator';
import { ensure, nowIso } from '../core/db.mjs';
import { hasRole } from './applications.mjs';
import { parseSchoolTime, formatSchoolTime, DEFAULT_TZ_OFFSET } from './school-time.mjs';

const QR_TICKET_TTL_MS = 60 * 1000;      // 二维码 60 秒有效

// 兜底默认：规则表还没建/没跑迁移时也能有个合理值，不让签到直接 500。
// 正常路径一定走 db.rule()，这里只是极端兜底。
const FALLBACK = { openBefore: 20, openAfter: 10, closeBefore: 10, closeAfter: 20, maxWindow: 30 };

function offsetOf(db) {
  const v = db.rule('school.timezone_offset');
  return typeof v === 'string' && v ? v : DEFAULT_TZ_OFFSET;
}

/** 读一条「分钟」规则，兜底到 fallback（规则缺省时不炸，用出厂默认）。 */
function toMinutes(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/**
 * 算出一场活动当前的签到/签退窗口（毫秒边界）。
 * 返回 { checkin: [startMs, endMs], checkout: [startMs, endMs] }，以及给人看的分钟配置。
 *
 * 取值顺序：活动级覆盖（四列）> 全局规则（默认）> FALLBACK。
 * 活动级覆盖值若超过管理员上限 checkin.max_window，会被钳到上限——不能让负责人擅自放宽
 * 超过管理员划的红线。上限本身只由管理员在规则页改。
 */
export function checkinWindow(db, act) {
  const startMs = parseSchoolTime(act.start_at, offsetOf(db));
  const endMs = parseSchoolTime(act.end_at, offsetOf(db));

  // 全局默认（管理员规则页维护）
  const dOpenBefore = toMinutes(db.rule('checkin.open_before'), FALLBACK.openBefore);
  const dOpenAfter = toMinutes(db.rule('checkin.open_after'), FALLBACK.openAfter);
  const dCloseBefore = toMinutes(db.rule('checkin.close_before'), FALLBACK.closeBefore);
  const dCloseAfter = toMinutes(db.rule('checkin.close_after'), FALLBACK.closeAfter);
  const max = toMinutes(db.rule('checkin.max_window'), FALLBACK.maxWindow);

  // 活动级覆盖：填了才用，否则用默认；覆盖值钳到上限
  const pick = (raw, dflt) => {
    if (raw === null || raw === undefined || raw === '') return dflt;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) return dflt;
    return Math.min(n, max);
  };

  const openBefore = pick(act.checkin_open_before, dOpenBefore);
  const openAfter = pick(act.checkin_open_after, dOpenAfter);
  const closeBefore = pick(act.checkout_open_before, dCloseBefore);
  const closeAfter = pick(act.checkout_open_after, dCloseAfter);

  const min = (x) => x * 60 * 1000;
  return {
    checkin: [startMs - min(openBefore), endMs + min(openAfter)],
    checkout: [endMs - min(closeBefore), endMs + min(closeAfter)],
    config: {
      // 生效值（覆盖值钳到上限后的最终结果）
      openBefore, openAfter, closeBefore, closeAfter, maxWindow: max,
      // 全局默认（负责人页用它区分「没设覆盖」）
      defaults: {
        openBefore: dOpenBefore,
        openAfter: dOpenAfter,
        closeBefore: dCloseBefore,
        closeAfter: dCloseAfter
      },
      // 活动级原始覆盖值（可能为 null，表示用默认）
      overrides: {
        openBefore: act.checkin_open_before ?? null,
        openAfter: act.checkin_open_after ?? null,
        closeBefore: act.checkout_open_before ?? null,
        closeAfter: act.checkout_open_after ?? null
      }
    }
  };
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

// ── 二维码票据 ──────────────────────────────────────────────────────────

/**
 * 负责人生成现场签到二维码。
 * 内容是一段自包含的 URL：/checkin/<activityId>/<ticket>，ticket 由
 * 「activityId + 时间窗（60 秒一档）+ 服务端密钥」算出 HMAC，
 * 前端不用记住票据、不用轮询，扫到的码本身就带校验能力。
 *
 * 为什么不用会话 Cookie：学生扫码是在自己的手机上打开，带的是学生自己的登录态；
 * 二维码本身只负责证明「这是负责人此刻要签的这场活动、且没过期」。
 */
export function checkinTicket(db, user, { activityId, origin }) {
  const act = db.one('SELECT * FROM activities WHERE id = ?', Number(activityId));
  ensure(act, '活动不存在', 404, 'ACTIVITY_NOT_FOUND');
  ensure(act.owner_id === user.id || hasRole(db, user.id, 'admin'),
    '只有该活动的负责人或管理员可以生成签到码', 403, 'NOT_OWNER');
  ensure(act.status === 'published', '只有已发布的活动可以现场签到', 409, 'NOT_PUBLISHED');

  const now = Date.now();
  const win = checkinWindow(db, act);

  // 未到签到窗口也不给码：二维码提前流出就是给人截图代签的机会。
  // 窗口描述用「分钟」，读起来更直观。
  const windowOpen = now >= win.checkin[0];
  ensure(windowOpen, `还没到签到时间（活动开始前 ${win.config.openBefore} 分钟才开放签到码）`, 409, 'NOT_YET');
  ensure(now <= win.checkout[1], `签到签退窗口已结束（活动结束后 ${win.config.closeAfter} 分钟内）`, 409, 'TOO_LATE');

  const nowTick = Math.floor(now / QR_TICKET_TTL_MS);
  const sign = crypto.createHmac('sha256', checkinSecret(db))
    .update(`${act.id}.${nowTick}`).digest('hex').slice(0, 16);

  // 二维码编码「学生扫的完整地址」。学生手机摄像头扫码需要绝对 URL 才打得开，
  // 所以前端把当前 origin（协议+域名）带上来拼接；本地是 http://127.0.0.1:3200，
  // 公网部署是 https://域名，两种都不写死。
  const base = String(origin ?? '').replace(/\/+$/, '');
  // 前端是 hash 路由（#/checkin/<id>/<tick>/<sign>），二维码必须编 hash 式地址，
  // 不能编路径式 /checkin/... —— 路径式打开后前端读不到 hash，签到流程不触发。
  // base 可能带 query（线上部署的 ?sharecode=…）：带 query 时 hash 前不能再插 `/`，
  // 否则 query 值被污染成 `sharecode=xxx/`，网关匹配不到口令 → 扫码 403。
  const sep = base.includes('?') ? '' : '/';
  const path = `#/checkin/${act.id}/${nowTick}/${sign}`;
  const fullUrl = `${base}${sep}${path}`;
  const qr = qrcode(0, 'M');
  qr.addData(fullUrl);
  qr.make();
  const svg = qr.createSvgTag({ cellSize: 6, margin: 2, scalable: true });

  return {
    activityId: act.id,
    title: act.title,
    place: act.place,
    timeText: formatSchoolTime(act.start_at, offsetOf(db)) + '–' +
      formatSchoolTime(act.end_at, offsetOf(db)).split(' ').slice(-2).join(' '),
    // 给前端展示当前的签到/签退窗口（分钟），用于提示语
    window: win.config,
    // 学生扫的是这个完整地址；签名有效窗口就是 60 秒这一档
    path: fullUrl,
    tick: nowTick,
    sign,
    svg,
    validSeconds: Math.max(1, Math.floor(((nowTick + 1) * QR_TICKET_TTL_MS - now) / 1000)),
    // 给前端倒计时/刷新用
    generatedAt: nowIso()
  };
}

function checkinSecret(db) {
  // 签名密钥放 meta 表（系统元数据，不暴露在规则管理页），不是 rules 表。
  // 规则表是给管理员看的业务配置，密钥混进去既无意义也容易被人改坏。
  let row = db.one("SELECT value FROM meta WHERE key = 'checkin.sign_secret'");
  if (!row) {
    const s = crypto.randomBytes(24).toString('base64url');
    db.run("INSERT INTO meta(key, value) VALUES('checkin.sign_secret', ?)", s);
    return s;
  }
  return String(row.value);
}

/** 校验一张扫来的票据是否还在这 60 秒窗口内。 */
export function verifyCheckinTicket(db, { activityId, tick, sign }) {
  const id = Number(activityId);
  const act = db.one('SELECT * FROM activities WHERE id = ?', id);
  ensure(act, '活动不存在', 404, 'ACTIVITY_NOT_FOUND');
  const expected = crypto.createHmac('sha256', checkinSecret(db))
    .update(`${id}.${tick}`).digest('hex').slice(0, 16);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(String(sign ?? '').toLowerCase(), 'utf8');
  ensure(a.length === b.length && crypto.timingSafeEqual(a, b),
    '签到码已失效或不是本活动的码，请让负责人刷新二维码', 401, 'BAD_TICKET');

  const now = Date.now();
  const nowTick = Math.floor(now / QR_TICKET_TTL_MS);
  ensure(Number.isSafeInteger(Number(tick)) && Number(tick) === nowTick, '签到码已过期，请让负责人刷新二维码', 401, 'TICKET_STALE');

  return { activityId: id };
}

// ── 学生签到 / 签退 ─────────────────────────────────────────────────────

/**
 * 学生在自己手机上执行签到或签退。
 * 三个条件都过了才落一条 attendance_events（source='web'）。
 */
export function doCheckin(db, user, { activityId, kind }) {
  ensure(kind === 'check_in' || kind === 'check_out' || kind === 'auto',
    '类型只能是签到、签退或自动', 400, 'BAD_KIND');

  const act = db.one('SELECT * FROM activities WHERE id = ?', Number(activityId));
  ensure(act, '活动不存在', 404, 'ACTIVITY_NOT_FOUND');
  ensure(act.status === 'published', '只有已发布的活动可以现场签到', 409, 'NOT_PUBLISHED');

  // 1. 录取名单内：工作人员或参与者，status 必须是 admitted。
  const enr = db.one(
    `SELECT id, kind, status FROM enrollments
      WHERE activity_id = ? AND student_id = ? AND status = 'admitted'`,
    act.id, user.id
  );
  ensure(enr, '你不在这项活动的录取名单里，不能现场签到', 403, 'NOT_ADMITTED');

  // 自动模式：扫码一个码管签到和签退——没签到就签到，已签到没签退就签退，都完成则报「已完成」。
  // 只有带票据的扫码才允许 auto；手动入口已取消，kind 只会来自扫码。
  if (kind === 'auto') {
    const doneIn = !!db.one(
      `SELECT 1 FROM attendance_events WHERE source='web' AND activity_id=? AND student_id=? AND kind='check_in' AND superseded_by IS NULL AND status='valid'`,
      act.id, user.id);
    const doneOut = !!db.one(
      `SELECT 1 FROM attendance_events WHERE source='web' AND activity_id=? AND student_id=? AND kind='check_out' AND superseded_by IS NULL AND status='valid'`,
      act.id, user.id);
    if (!doneIn) kind = 'check_in';
    else if (!doneOut) kind = 'check_out';
    else ensure(false, '你已完成签到和签退，无需重复操作', 409, 'ALREADY');
  }

  // 2. 时间窗内。
  const now = Date.now();
  const win = checkinWindow(db, act);
  if (kind === 'check_in') {
    ensure(now >= win.checkin[0],
      `还没到签到时间（活动开始前 ${win.config.openBefore} 分钟开放签到）`, 409, 'TOO_EARLY');
    ensure(now <= win.checkin[1],
      `活动已结束超过 ${win.config.openAfter} 分钟，不能再签到`, 409, 'TOO_LATE');
  } else {
    ensure(now >= win.checkout[0],
      `还没到签退时间（活动结束前 ${win.config.closeBefore} 分钟开放签退）`, 409, 'TOO_EARLY');
    ensure(now <= win.checkout[1],
      `活动已结束超过 ${win.config.closeAfter} 分钟，不能再签退`, 409, 'TOO_LATE');
  }

  // 3. 未重复：同人同类型已有有效记录就不再写。
  const dup = db.one(
    `SELECT id FROM attendance_events
      WHERE source = 'web' AND activity_id = ? AND student_id = ? AND kind = ?
        AND superseded_by IS NULL AND status = 'valid'`,
    act.id, user.id, kind
  );
  ensure(!dup, kind === 'check_in' ? '你已经签过到了，不用重复点' : '你已经签过退了', 409, 'ALREADY');

  const at = nowIso();
  const externalId = `web:${act.id}:${user.id}:${kind}`;
  const payload = JSON.stringify({
    externalId, kind, studentNo: user.studentNo, activityId: act.id, occurredAt: at
  });
  const r = db.run(
    `INSERT INTO attendance_events(source, external_id, external_version, activity_id, student_id,
                                   post_id, kind, occurred_at, received_at, status, payload, payload_sha256)
     VALUES('web', ?, 1, ?, ?, NULL, ?, ?, ?, 'valid', ?, ?)`,
    externalId, act.id, user.id, kind, at, at, payload, sha256(payload)
  );
  db.audit({
    actorId: user.id, action: kind === 'check_in' ? 'checkin.web.in' : 'checkin.web.out',
    targetType: 'activity', targetId: act.id,
    detail: { enrollmentId: enr.id, role: enr.kind }
  });

  return {
    kind,
    occurredAtText: formatSchoolTime(at, offsetOf(db)),
    role: enr.kind,
    title: act.title
  };
}

/**
 * 负责人（或管理员）给单个活动覆盖签到/签退窗口。
 * 四个字段都可空（null 表示「用全局默认」）；填了的必须是 0–max_window 的整数分钟。
 * max_window 是管理员在规则页控制的上限，负责人无权突破。
 */
export function setActivityCheckinWindow(db, user, { activityId, openBefore, openAfter, closeBefore, closeAfter }) {
  const act = db.one('SELECT * FROM activities WHERE id = ?', Number(activityId));
  ensure(act, '活动不存在', 404, 'ACTIVITY_NOT_FOUND');
  ensure(act.owner_id === user.id || hasRole(db, user.id, 'admin'),
    '只有该活动的负责人或管理员可以调整签到窗口', 403, 'NOT_OWNER');
  ensure(act.status === 'published', '只有已发布的活动可以调整签到窗口', 409, 'NOT_PUBLISHED');

  const max = toMinutes(db.rule('checkin.max_window'), FALLBACK.maxWindow);

  const norm = (v, label) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    ensure(Number.isFinite(n) && Number.isInteger(n) && n >= 0, `${label}要填非负整数（分钟），留空表示用默认`, 400, 'BAD_VALUE');
    ensure(n <= max, `${label}不能超过 ${max} 分钟（管理员设置的上限）`, 400, 'OUT_OF_RANGE');
    return n;
  };

  const vals = {
    checkin_open_before: norm(openBefore, '签到提前开放'),
    checkin_open_after: norm(openAfter, '签到延后截止'),
    checkout_open_before: norm(closeBefore, '签退提前开放'),
    checkout_open_after: norm(closeAfter, '签退延后截止')
  };

  const before = {
    checkin_open_before: act.checkin_open_before,
    checkin_open_after: act.checkin_open_after,
    checkout_open_before: act.checkout_open_before,
    checkout_open_after: act.checkout_open_after
  };

  db.tx(() => {
    db.run(
      `UPDATE activities SET
         checkin_open_before = ?, checkin_open_after = ?,
         checkout_open_before = ?, checkout_open_after = ?
       WHERE id = ?`,
      vals.checkin_open_before, vals.checkin_open_after,
      vals.checkout_open_before, vals.checkout_open_after, act.id
    );
    db.audit({
      actorId: user.id, action: 'checkin.window.update', targetType: 'activity', targetId: act.id,
      detail: { before, after: vals }
    });
  });

  // 读回实际生效的窗口（覆盖值可能为 null，最终以规则默认/上限为准），供前端回显
  const fresh = db.one('SELECT * FROM activities WHERE id = ?', act.id);
  return { ...checkinWindow(db, fresh).config };
}

/** 学生端：列出自己当前可签到的活动（在时间窗内、且在录取名单里）。 */
export function myCheckinable(db, user) {  const now = Date.now();
  const offset = offsetOf(db);
  const rows = db.all(
    `SELECT e.activity_id AS id, e.kind AS role, a.title, a.place, a.start_at, a.end_at,
            a.checkin_open_before, a.checkin_open_after, a.checkout_open_before, a.checkout_open_after
       FROM enrollments e
       JOIN activities a ON a.id = e.activity_id
      WHERE e.student_id = ? AND e.status = 'admitted' AND a.status = 'published'
      ORDER BY a.start_at`,
    user.id
  );
  const items = [];
  for (const r of rows) {
    const win = checkinWindow(db, r);
    const canIn = now >= win.checkin[0] && now <= win.checkin[1];
    const canOut = now >= win.checkout[0] && now <= win.checkout[1];
    if (!canIn && !canOut) continue;

    const done = {
      check_in: !!db.one(
        `SELECT 1 FROM attendance_events WHERE source='web' AND activity_id=? AND student_id=? AND kind='check_in' AND superseded_by IS NULL AND status='valid'`, r.id, user.id),
      check_out: !!db.one(
        `SELECT 1 FROM attendance_events WHERE source='web' AND activity_id=? AND student_id=? AND kind='check_out' AND superseded_by IS NULL AND status='valid'`, r.id, user.id)
    };

    items.push({
      activityId: r.id,
      title: r.title,
      place: r.place,
      role: r.role,
      timeText: formatSchoolTime(r.start_at, offset) + '–' +
        formatSchoolTime(r.end_at, offset).split(' ').slice(-2).join(' '),
      canCheckIn: canIn && !done.check_in,
      canCheckOut: canOut && !done.check_out,
      checkedIn: done.check_in,
      checkedOut: done.check_out
    });
  }
  return items;
}

// ── 负责人端：签到阶段与未签到名单 ──────────────────────────────────────

const OWNER_QR_LEAD_MS = 30 * 60_000; // 开始前半小时即可进入二维码页

/**
 * 以服务端时钟判断活动处于哪个签到阶段（不信浏览器时间）：
 *   upcoming     还没到开始前 30 分钟
 *   soon         开始前 30 分钟内，签到码还没到开放时间
 *   checking_in  签到时间窗内
 *   checking_out 签到窗已关、签退窗仍开
 *   ended        签退窗也结束
 * jumpToQr：负责人点进负责的活动时应落到签到二维码页（开始前 30 分钟起至签退窗结束）。
 * qrAvailable：与 checkinTicket 的取码时机一致，此刻请求二维码不会因时间被拒。
 */
export function checkinState(db, act, now = Date.now()) {
  const offset = offsetOf(db);
  const win = checkinWindow(db, act);
  const startMs = parseSchoolTime(act.start_at, offset);
  const leadStart = startMs - OWNER_QR_LEAD_MS;
  let phase;
  if (now < leadStart) phase = 'upcoming';
  else if (now < win.checkin[0]) phase = 'soon';
  else if (now <= win.checkin[1]) phase = 'checking_in';
  else if (now <= win.checkout[1]) phase = 'checking_out';
  else phase = 'ended';
  const published = act.status === 'published';
  const text = (ms) => formatSchoolTime(new Date(ms).toISOString(), offset);
  return {
    phase,
    published,
    jumpToQr: published && (phase === 'soon' || phase === 'checking_in' || phase === 'checking_out'),
    qrAvailable: published && now >= win.checkin[0] && now <= win.checkout[1],
    openAt: new Date(win.checkin[0]).toISOString(),
    openAtText: text(win.checkin[0]),
    checkinCloseAt: new Date(win.checkin[1]).toISOString(),
    checkinCloseText: text(win.checkin[1]),
    checkoutCloseAt: new Date(win.checkout[1]).toISOString(),
    checkoutCloseText: text(win.checkout[1])
  };
}

/** 本活动已录取人员的签到状态：分成未签到名单与已签到/总数统计。
 *  以「当前有效的签到事件」为准（不区分来源；被取代或作废的不算）。 */
function rosterOf(db, activityId) {
  const rows = db.all(
    `SELECT e.id AS enrollmentId, e.student_id AS studentId, e.kind,
            u.name, u.student_no AS studentNo, u.class_name AS className,
            post.name AS postName, post2.name AS secondPostName,
            CASE WHEN EXISTS (
              SELECT 1 FROM attendance_events ev
               WHERE ev.activity_id = e.activity_id AND ev.student_id = e.student_id
                 AND ev.kind = 'check_in' AND ev.status = 'valid' AND ev.superseded_by IS NULL
            ) THEN 1 ELSE 0 END AS checked_in
       FROM enrollments e
       JOIN users u ON u.id = e.student_id
       LEFT JOIN posts post ON post.id = e.admitted_post_id
       LEFT JOIN posts post2 ON post2.id = e.second_admitted_post_id
      WHERE e.activity_id = ? AND e.status = 'admitted'
      ORDER BY e.kind, e.id`,
    activityId
  );

  const shape = (r) => ({
    enrollmentId: r.enrollmentId,
    studentId: r.studentId,
    name: r.name,
    studentNo: r.studentNo,
    className: r.className ?? null,
    kind: r.kind,
    postName: r.postName ?? null,
    secondPostName: r.secondPostName ?? null
  });

  const workers = rows.filter((r) => r.kind === 'worker');
  const participants = rows.filter((r) => r.kind === 'participant');
  return {
    workers: workers.filter((r) => !r.checked_in).map(shape),
    participants: participants.filter((r) => !r.checked_in).map(shape),
    counts: {
      workersTotal: workers.length,
      workersCheckedIn: workers.filter((r) => r.checked_in).length,
      workersNotCheckedIn: workers.filter((r) => !r.checked_in).length,
      participantsTotal: participants.length,
      participantsCheckedIn: participants.filter((r) => r.checked_in).length,
      participantsNotCheckedIn: participants.filter((r) => !r.checked_in).length
    }
  };
}

/** 只给负责人自己的列表卡显示未签到人数（管理员列表不下发）。 */
export function notCheckedInCounts(db, activityId) {
  return rosterOf(db, activityId).counts;
}

/**
 * 未签到名单（仅该活动负责人可看）。
 * 返回未签到的已录取工作人员与参与者；不含其他活动或未录取人员。
 */
export function checkinRoster(db, user, { activityId }) {
  const act = db.one('SELECT * FROM activities WHERE id = ?', Number(activityId));
  ensure(act, '活动不存在', 404, 'ACTIVITY_NOT_FOUND');
  ensure(act.owner_id === user.id, '只有该活动的负责人可以查看未签到名单', 403, 'NOT_OWNER');
  const roster = rosterOf(db, act.id);
  return {
    activityId: act.id,
    title: act.title,
    status: act.status,
    checkinState: checkinState(db, act),
    workers: roster.workers,
    participants: roster.participants,
    counts: roster.counts,
    generatedAt: nowIso()
  };
}
