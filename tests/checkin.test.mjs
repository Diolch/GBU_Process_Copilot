// 站内扫码签到测试
//
// 重点在四条边界：
//   1. 只有负责人/管理员能取码，未到签到窗口不给码；
//   2. 票据 60 秒一档、签名防伪造，错签名/过期一律拒；
//   3. 三条校验：录取名单内、时间窗内、未重复；
//   4. 签到只写 attendance_events，绝不写 participations（不自动计劳动时）。
//
// 时间窗（2026-12-16 定，默认值）：
//   签到窗 = [开始前 20 分钟, 结束后 10 分钟]
//   签退窗 = [结束前 10 分钟, 结束后 20 分钟]
// 负责人可覆盖，但各方向不得超过 checkin.max_window（默认 30 分钟）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../core/db.mjs';
import { ensureRules } from '../modules/rules-default.mjs';
import { checkinTicket, verifyCheckinTicket, doCheckin, myCheckinable, setActivityCheckinWindow, checkinWindow } from '../modules/checkin.mjs';

const MIN = 60_000;

test('暂停活动不接受签到', () => {
  const { db, worker } = setup();
  db.run("UPDATE activities SET status='suspended' WHERE id=200");
  assert.throws(() => doCheckin(db, worker, { activityId: 200, kind: 'check_in' }), e => e.code === 'NOT_PUBLISHED');
  db.close();
});

test('签到窗口结束后不再生成二维码', () => {
  // 结束后 25 分钟：签到窗(到结束+10)已关，签退窗(到结束+20)也已关
  const { db, owner } = setup({ startOffsetMs: -2 * 3600_000, endOffsetMs: -25 * MIN });
  assert.throws(() => checkinTicket(db, owner, { activityId: 200 }), e => e.code === 'TOO_LATE');
  db.close();
});

function setup({ startOffsetMs = -30 * MIN, endOffsetMs = 3 * 3600_000, winOverrides = null } = {}) {
  const db = openDb(':memory:');
  ensureRules(db);
  // 时间按「现在」构造，默认落在活动进行中（签到窗内）
  const start = new Date(Date.now() + startOffsetMs).toISOString();
  const end = new Date(Date.now() + endOffsetMs).toISOString();

  // 管理员 + 负责人(owner) + 学生
  db.run("INSERT INTO users(id, student_no, name, class_name, password_hash, created_at) VALUES(1,'20240001','管理员','党政办','x',?)", start);
  db.run("INSERT INTO users(id, student_no, name, class_name, password_hash, created_at) VALUES(2,'20240002','老师','数学组','x',?)", start);
  db.run("INSERT INTO users(id, student_no, name, class_name, password_hash, created_at) VALUES(3,'20240003','同学3','数学 1 班','x',?)", start);
  db.run("INSERT INTO users(id, student_no, name, class_name, password_hash, created_at) VALUES(4,'20240004','同学4','数学 1 班','x',?)", start);
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(1,'admin',?)", start);
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(2,'owner',?)", start);
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(3,'student',?)", start);
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(4,'student',?)", start);

  db.run("INSERT INTO applications(id, owner_id, title, current_stage, version, created_at, updated_at) VALUES(100,2,'活动','published',1,?,?)", start, start);
  db.run(
    `INSERT INTO activities(id, application_id, owner_id, title, place, start_at, end_at, status, version)
     VALUES(200,100,2,'绿化养护','B205',?,?, 'published',1)`, start, end
  );
  if (winOverrides) {
    db.run(
      `UPDATE activities SET checkin_open_before=?, checkin_open_after=?, checkout_open_before=?, checkout_open_after=? WHERE id=200`,
      winOverrides.openBefore ?? null, winOverrides.openAfter ?? null,
      winOverrides.closeBefore ?? null, winOverrides.closeAfter ?? null
    );
  }
  db.run("INSERT INTO posts(id, activity_id, name, duties, capacity, preset_minutes) VALUES(301,200,'引导','指路',2,120)");
  // 同学3：worker 已录取；同学4：participant 已录取
  db.run(
    `INSERT INTO enrollments(id, activity_id, student_id, kind, eligibility, status, submitted_at, effective_at)
     VALUES(401,200,3,'worker','ok','admitted',?,?)`, start, start
  );
  db.run(
    `INSERT INTO enrollments(id, activity_id, student_id, kind, eligibility, status, submitted_at, effective_at)
     VALUES(402,200,4,'participant','ok','admitted',?,?)`, start, start
  );

  const admin = { id: 1 };
  const owner = { id: 2, studentNo: '20240002' };
  const worker = { id: 3, studentNo: '20240003' };
  const participant = { id: 4, studentNo: '20240004' };
  return { db, admin, owner, worker, participant };
}

// ── 取码 ────────────────────────────────────────────────────────────────

test('负责人能取码，学生不能', () => {
  const { db, owner, worker } = setup();
  const t = checkinTicket(db, owner, { activityId: 200, origin: 'https://school.example' });
  assert.equal(t.activityId, 200);
  assert.match(t.path, /^https:\/\/school\.example\/#\/checkin\/200\/\d+\/[0-9a-f]{16}$/);
  assert.ok(t.svg.includes('<svg'));
  assert.throws(() => checkinTicket(db, worker, { activityId: 200 }), /只有该活动的负责人或管理员/);
});

test('未到签到窗口不给码', () => {
  const { db, owner } = setup({ startOffsetMs: 2 * 3600_000 }); // 2 小时后才开始
  assert.throws(() => checkinTicket(db, owner, { activityId: 200 }), /还没到签到时间/);
});

test('管理员也能给非本人活动取码', () => {
  const { db, admin } = setup();
  const t = checkinTicket(db, admin, { activityId: 200 });
  assert.equal(t.activityId, 200);
});

// ── 票据校验 ────────────────────────────────────────────────────────────

test('票据签名对得上、在窗口内则通过', () => {
  const { db, owner } = setup();
  const t = checkinTicket(db, owner, { activityId: 200 });
  const r = verifyCheckinTicket(db, { activityId: 200, tick: t.tick, sign: t.sign });
  assert.equal(r.activityId, 200);
});

test('签名错一律拒，且不区分是否存在', () => {
  const { db, owner } = setup();
  const t = checkinTicket(db, owner, { activityId: 200 });
  assert.throws(
    () => verifyCheckinTicket(db, { activityId: 200, tick: t.tick, sign: 'deadbeefdeadbeef' }),
    /签到码已失效或不是本活动的码/
  );
});

test('票据用错活动被拒（签名绑了活动号）', () => {
  const { db, owner } = setup();
  const t = checkinTicket(db, owner, { activityId: 200 });
  // 再建一个活动 201，用 200 的票据去验 201，签名对不上
  const now = new Date(Date.now()).toISOString();
  db.run("INSERT INTO applications(id, owner_id, title, current_stage, version, created_at, updated_at) VALUES(101,2,'另一场','published',1,?,?)", now, now);
  db.run(
    `INSERT INTO activities(id, application_id, owner_id, title, place, start_at, end_at, status, version)
     VALUES(201,101,2,'另一场','C101',?,?, 'published',1)`,
    now, new Date(Date.now() + 3600_000).toISOString()
  );
  assert.throws(
    () => verifyCheckinTicket(db, { activityId: 201, tick: t.tick, sign: t.sign }),
    /签到码已失效或不是本活动的码/
  );
});

// ── 签到 / 签退 ──────────────────────────────────────────────────────────

test('录取的工作人员和参与者都能签到', () => {
  const { db, worker, participant } = setup();
  const r1 = doCheckin(db, worker, { activityId: 200, kind: 'check_in' });
  assert.equal(r1.kind, 'check_in');
  assert.equal(r1.role, 'worker');
  const r2 = doCheckin(db, participant, { activityId: 200, kind: 'check_in' });
  assert.equal(r2.role, 'participant');
});

test('同一人同类型重复签到被拒', () => {
  const { db, worker } = setup();
  doCheckin(db, worker, { activityId: 200, kind: 'check_in' });
  assert.throws(() => doCheckin(db, worker, { activityId: 200, kind: 'check_in' }), /你已经签过到了/);
});

test('auto 模式：未签到则签到', () => {
  const { db, worker } = setup();
  const r = doCheckin(db, worker, { activityId: 200, kind: 'auto' });
  assert.equal(r.kind, 'check_in');
});

test('auto 模式：已签到未签退则签退（在签退窗内）', () => {
  // 活动刚结束（结束后 5 分钟）：签到窗已关，签退窗(结束前10~结束后20)内
  const { db, worker } = setup({ startOffsetMs: -2 * 3600_000, endOffsetMs: -5 * MIN });
  doCheckin(db, worker, { activityId: 200, kind: 'check_in' });
  const r = doCheckin(db, worker, { activityId: 200, kind: 'auto' });
  assert.equal(r.kind, 'check_out');
});

test('auto 模式：签到签退都完成则报已完成', () => {
  const { db, worker } = setup({ startOffsetMs: -2 * 3600_000, endOffsetMs: -5 * MIN });
  doCheckin(db, worker, { activityId: 200, kind: 'check_in' });
  doCheckin(db, worker, { activityId: 200, kind: 'check_out' });
  assert.throws(() => doCheckin(db, worker, { activityId: 200, kind: 'auto' }), /已完成签到和签退/);
});

test('签到和签退是两条记录，互不冲突', () => {
  const { db, worker } = setup({ startOffsetMs: -2 * 3600_000, endOffsetMs: -5 * MIN });
  doCheckin(db, worker, { activityId: 200, kind: 'check_in' });
  const r = doCheckin(db, worker, { activityId: 200, kind: 'check_out' });
  assert.equal(r.kind, 'check_out');
});

test('不在录取名单不能签到', () => {
  const { db, owner } = setup();
  assert.throws(() => doCheckin(db, owner, { activityId: 200, kind: 'check_in' }), /不在这项活动的录取名单/);
});

test('活动结束超过签到宽限不能再签到，但签退仍可', () => {
  // 结束后 15 分钟：签到窗(到结束+10)已关，签退窗(到结束+20)内
  const { db, worker } = setup({ startOffsetMs: -2 * 3600_000, endOffsetMs: -15 * MIN });
  assert.throws(() => doCheckin(db, worker, { activityId: 200, kind: 'check_in' }), /不能再签到/);
  const r = doCheckin(db, worker, { activityId: 200, kind: 'check_out' });
  assert.equal(r.kind, 'check_out');
});

test('活动结束超过签退宽限，签退也被拒', () => {
  // 结束后 25 分钟：签退窗(到结束+20)已关
  const { db, worker } = setup({ startOffsetMs: -4 * 3600_000, endOffsetMs: -25 * MIN });
  assert.throws(() => doCheckin(db, worker, { activityId: 200, kind: 'check_out' }), /不能再签退/);
});

test('活动进行中（结束前 30 分钟开外）不能提前签退', () => {
  // 活动才开始，离结束还有很久，不落在签退窗（结束前 10 分钟才开放）
  const { db, worker } = setup({ startOffsetMs: -10 * MIN, endOffsetMs: 3 * 3600_000 });
  assert.throws(() => doCheckin(db, worker, { activityId: 200, kind: 'check_out' }), /还没到签退时间/);
});

// ── 时间窗覆盖与上限 ────────────────────────────────────────────────────

test('负责人可覆盖窗口，且各方向受 max_window 上限钳制', () => {
  const { db, owner } = setup();
  // 默认上限 30 分钟；设 40 会被拒
  assert.throws(
    () => setActivityCheckinWindow(db, owner, { activityId: 200, openBefore: 40 }),
    /不能超过 30 分钟/
  );
  // 合法的覆盖（都在 30 以内）能写入
  setActivityCheckinWindow(db, owner, { activityId: 200, openBefore: 25, openAfter: 15, closeBefore: 12, closeAfter: 18 });
  const win = checkinWindow(db, db.one('SELECT * FROM activities WHERE id=200'));
  assert.equal(win.config.openBefore, 25);
  assert.equal(win.config.openAfter, 15);
  assert.equal(win.config.closeBefore, 12);
  assert.equal(win.config.closeAfter, 18);
});

test('非负责人不能覆盖窗口', () => {
  const { db, worker } = setup();
  assert.throws(
    () => setActivityCheckinWindow(db, worker, { activityId: 200, openBefore: 10 }),
    /只有该活动的负责人或管理员/
  );
});

test('默认窗口与上限来自规则', () => {
  const { db, worker } = setup();
  const act = db.one('SELECT * FROM activities WHERE id=200');
  const win = checkinWindow(db, act);
  // 默认值：签到前20后10，签退前10后20，上限30
  assert.equal(win.config.openBefore, 20);
  assert.equal(win.config.openAfter, 10);
  assert.equal(win.config.closeBefore, 10);
  assert.equal(win.config.closeAfter, 20);
  assert.equal(win.config.maxWindow, 30);
  assert.equal(win.config.overrides.openBefore, null);
});

// ── 不自动计劳动时 ──────────────────────────────────────────────────────

test('签到只写 attendance_events，不写 participations', () => {
  const { db, worker } = setup();
  doCheckin(db, worker, { activityId: 200, kind: 'check_in' });
  const evt = db.one("SELECT source, kind, status FROM attendance_events WHERE activity_id = 200");
  assert.equal(evt.source, 'web');
  assert.equal(evt.kind, 'check_in');
  assert.equal(evt.status, 'valid');
  const parts = db.one('SELECT COUNT(*) AS n FROM participations WHERE activity_id = 200').n;
  assert.equal(parts, 0);
});

// ── 学生可签到列表 ──────────────────────────────────────────────────────

test('可签到列表只含在时间窗内、在录取名单里的活动', () => {
  const { db, worker } = setup();
  const items = myCheckinable(db, worker);
  assert.equal(items.length, 1);
  assert.equal(items[0].activityId, 200);
  assert.equal(items[0].canCheckIn, true);
  // 活动进行中，签退窗未到，故 canCheckOut 为 false
  assert.equal(items[0].canCheckOut, false);
});

test('签过到后 canCheckIn 变 false', () => {
  const { db, worker } = setup();
  doCheckin(db, worker, { activityId: 200, kind: 'check_in' });
  const items = myCheckinable(db, worker);
  assert.equal(items[0].canCheckIn, false);
  assert.equal(items[0].checkedIn, true);
});

test('签退窗内签过退后 canCheckOut 变 false', () => {
  const { db, worker } = setup({ startOffsetMs: -2 * 3600_000, endOffsetMs: -5 * MIN });
  doCheckin(db, worker, { activityId: 200, kind: 'check_in' });
  doCheckin(db, worker, { activityId: 200, kind: 'check_out' });
  const items = myCheckinable(db, worker);
  assert.equal(items[0].canCheckOut, false);
  assert.equal(items[0].checkedOut, true);
});

test('窗口外的人看不到活动', () => {
  const { db, worker } = setup({ startOffsetMs: 3 * 3600_000 }); // 3 小时后才开始
  const items = myCheckinable(db, worker);
  assert.equal(items.length, 0);
});
