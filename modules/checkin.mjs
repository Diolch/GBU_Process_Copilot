// 站内扫码签到
//
// 主路径：不接入外部小程序、不依赖扫码硬件，用「负责人页展示二维码 + 学生手机扫码签到」。
// 二维码每 60 秒换一次，内容带 HMAC 签名，防止把二维码截图转发给没来的人远程代签。
//
// 与 attendance.mjs 的关系：
//   - 这里只产生/校验「现场签到」这一条路，落库仍复用 attendance_events 表，来源记为 web。
//   - 不碰 ledger / participations：参与者签到不自动计劳动时（2026-12-14 定），
//     计劳动时仍走既有的「异常申报 → 管理员认可」或「生成草案 → 批准」闭环。
//
// 三条校验（缺一不可）：
//   1. 录取名单内：该学生在这项活动里必须是 admitted（工作人员或参与者）。
//   2. 时间窗内：活动开始前 60 分钟到活动结束；签退允许延后到活动结束后 30 分钟。
//   3. 未重复：同一个人同一种类型（签到/签退）只记一次，重复点不累计。

import crypto from 'node:crypto';
import qrcode from 'qrcode-generator';
import { ensure, nowIso } from '../core/db.mjs';
import { hasRole } from './applications.mjs';
import { parseSchoolTime, formatSchoolTime, DEFAULT_TZ_OFFSET } from './school-time.mjs';

const QR_TICKET_TTL_MS = 60 * 1000;      // 二维码 60 秒有效
const CHECKIN_WINDOW_BEFORE_MS = 60 * 60 * 1000;  // 活动开始前 60 分钟可签到
const CHECKOUT_GRACE_MS = 30 * 60 * 1000;        // 活动结束后 30 分钟内可签退

function offsetOf(db) {
  const v = db.rule('school.timezone_offset');
  return typeof v === 'string' && v ? v : DEFAULT_TZ_OFFSET;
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
  const startMs = parseSchoolTime(act.start_at, offsetOf(db));
  const endMs = parseSchoolTime(act.end_at, offsetOf(db));

  // 未到签到窗口也不给码：二维码提前流出就是给人截图代签的机会。
  const windowOpen = now >= startMs - CHECKIN_WINDOW_BEFORE_MS;
  ensure(windowOpen, '还没到签到时间（活动开始前 60 分钟才开放签到码）', 409, 'NOT_YET');

  const nowTick = Math.floor(now / QR_TICKET_TTL_MS);
  const sign = crypto.createHmac('sha256', checkinSecret(db))
    .update(`${act.id}.${nowTick}`).digest('hex').slice(0, 16);

  // 二维码编码「学生扫的完整地址」。学生手机摄像头扫码需要绝对 URL 才打得开，
  // 所以前端把当前 origin（协议+域名）带上来拼接；本地是 http://127.0.0.1:3200，
  // 公网部署是 https://域名，两种都不写死。
  const base = String(origin ?? '').replace(/\/+$/, '');
  const path = `/checkin/${act.id}/${nowTick}/${sign}`;
  const fullUrl = `${base}${path}`;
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
    // 学生扫的是这个完整地址；签名有效窗口就是 60 秒这一档
    path: fullUrl,
    tick: nowTick,
    sign,
    svg,
    validSeconds: QR_TICKET_TTL_MS / 1000,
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
  ensure(Number(tick) >= nowTick, '签到码已过期，请让负责人刷新二维码', 401, 'TICKET_STALE');

  return { activityId: id };
}

// ── 学生签到 / 签退 ─────────────────────────────────────────────────────

/**
 * 学生在自己手机上执行签到或签退。
 * 三个条件都过了才落一条 attendance_events（source='web'）。
 */
export function doCheckin(db, user, { activityId, kind }) {
  ensure(kind === 'check_in' || kind === 'check_out',
    '类型只能是签到或签退', 400, 'BAD_KIND');

  const act = db.one('SELECT * FROM activities WHERE id = ?', Number(activityId));
  ensure(act, '活动不存在', 404, 'ACTIVITY_NOT_FOUND');

  // 1. 录取名单内：工作人员或参与者，status 必须是 admitted。
  const enr = db.one(
    `SELECT id, kind, status FROM enrollments
      WHERE activity_id = ? AND student_id = ? AND status = 'admitted'`,
    act.id, user.id
  );
  ensure(enr, '你不在这项活动的录取名单里，不能现场签到', 403, 'NOT_ADMITTED');

  // 2. 时间窗内。
  const now = Date.now();
  const startMs = parseSchoolTime(act.start_at, offsetOf(db));
  const endMs = parseSchoolTime(act.end_at, offsetOf(db));
  if (kind === 'check_in') {
    ensure(now >= startMs - CHECKIN_WINDOW_BEFORE_MS,
      '还没到签到时间（活动开始前 60 分钟开放签到）', 409, 'TOO_EARLY');
    ensure(now <= endMs, '活动已结束，不能再签到', 409, 'TOO_LATE');
  } else {
    ensure(now >= startMs - CHECKIN_WINDOW_BEFORE_MS,
      '还没到签到时间', 409, 'TOO_EARLY');
    ensure(now <= endMs + CHECKOUT_GRACE_MS,
      '活动已结束超过 30 分钟，不能再签退', 409, 'TOO_LATE');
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

/** 学生端：列出自己当前可签到的活动（在时间窗内、且在录取名单里）。 */
export function myCheckinable(db, user) {
  const now = Date.now();
  const offset = offsetOf(db);
  const rows = db.all(
    `SELECT e.activity_id AS id, e.kind AS role, a.title, a.place, a.start_at, a.end_at
       FROM enrollments e
       JOIN activities a ON a.id = e.activity_id
      WHERE e.student_id = ? AND e.status = 'admitted' AND a.status = 'published'
      ORDER BY a.start_at`,
    user.id
  );
  const items = [];
  for (const r of rows) {
    const startMs = parseSchoolTime(r.start_at, offset);
    const endMs = parseSchoolTime(r.end_at, offset);
    // 签到窗：开始前 60 分钟到结束；签退窗：开始前 60 分钟到结束后 30 分钟
    const canIn = now >= startMs - CHECKIN_WINDOW_BEFORE_MS && now <= endMs;
    const canOut = now >= startMs - CHECKIN_WINDOW_BEFORE_MS && now <= endMs + CHECKOUT_GRACE_MS;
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
