// 内测补丁：选择账号登录 测试
// 覆盖：启用开关边界、账号清单分组与脱敏、免密登录建会话/多设备并存/拒绝停用与非法账号、
// 路由挂载与 Cookie 属性、前端与页面钩子存在性。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { openDb } from '../core/db.mjs';
import { resolveSession } from '../core/auth.mjs';
import {
  demoPickerEnabled, listPickerAccounts, pickerLogin, installDemoAccountPicker
} from '../patches/demo-account-picker.mjs';

const AT = '2026-12-25T01:00:00.000Z';
const root = path.resolve(import.meta.dirname, '..');

function setup() {
  const db = openDb(':memory:');
  const rows = [
    [1, '900000001', '管理员', 'admin', 'active'],
    [2, '900000002', '张老师', 'teacher', 'active'],
    [3, '900000003', '李老师', 'teacher', 'active'],
    [4, '20260001', '陈知远', 'student', 'active'],
    [5, '20260002', '林秋白', 'student', 'active'],
    [6, '20260003', '停用同学', 'student', 'disabled']
  ];
  for (const [id, no, name, roleType, status] of rows) {
    db.run(
      'INSERT INTO users(id, student_no, name, role_type, status, password_hash, created_at) VALUES(?,?,?,?,?,?,?)',
      id, no, name, roleType, status, 'pw-hash-secret', AT
    );
  }
  const roles = [
    [1, 'admin'], [2, 'reviewer'], [3, 'office'], [3, 'reviewer'],
    [4, 'owner'], [4, 'student'], [5, 'student'], [6, 'student']
  ];
  for (const [uid, role] of roles) {
    db.run('INSERT INTO user_roles(user_id, role, granted_at) VALUES(?,?,?)', uid, role, AT);
  }
  return db;
}

test('补丁开关：仅演示环境且标记存在时启用，prod 永远关闭，off 可临时关闭', () => {
  assert.equal(demoPickerEnabled({ dataEnv: 'demo', env: {}, flagExists: true }), true);
  assert.equal(demoPickerEnabled({ dataEnv: 'demo', env: {}, flagExists: false }), false);
  assert.equal(demoPickerEnabled({ dataEnv: 'prod', env: {}, flagExists: true }), false, 'prod 下即使有标记也关闭');
  assert.equal(demoPickerEnabled({ dataEnv: 'prod', env: { DEMO_ACCOUNT_PICKER: '1' }, flagExists: true }), false);
  assert.equal(demoPickerEnabled({ dataEnv: 'demo', env: { DEMO_ACCOUNT_PICKER: 'off' }, flagExists: true }), false);
  assert.equal(demoPickerEnabled({ dataEnv: 'demo', env: { DEMO_ACCOUNT_PICKER: '0' }, flagExists: true }), false);
  assert.equal(demoPickerEnabled({ dataEnv: 'demo', env: { DEMO_ACCOUNT_PICKER: '1' }, flagExists: false }), true);
});

test('账号清单：按管理员/老师/学生分组，显示角色标签，排除停用账号与敏感字段', () => {
  const db = setup();
  const { groups, total, totalDevices } = listPickerAccounts(db);
  assert.equal(total, 5, '只统计启用中的账号');
  assert.equal(totalDevices, 0, '初始没有登录会话');
  assert.deepEqual(groups.map((g) => g.key), ['admin', 'teacher', 'student']);
  assert.equal(groups[0].accounts.length, 1);
  assert.equal(groups[1].accounts.length, 2);
  assert.equal(groups[2].accounts.length, 2);

  assert.deepEqual(groups[0].accounts[0], { id: 1, name: '管理员', studentNo: '900000001', roleTags: ['管理员'], devices: 0 });
  assert.deepEqual(groups[1].accounts.map((a) => [a.name, a.roleTags, a.devices]), [
    ['张老师', ['审核老师'], 0],
    ['李老师', ['学工', '审核老师'], 0]
  ]);
  assert.deepEqual(groups[2].accounts.map((a) => [a.name, a.roleTags, a.devices]), [
    ['陈知远', ['活动负责人', '学生'], 0],
    ['林秋白', ['学生'], 0]
  ]);
  const dump = JSON.stringify({ groups, total, totalDevices });
  assert.ok(!dump.includes('pw-hash-secret'), '不得带出密码哈希');
  assert.ok(!dump.includes('停用同学'), '停用账号不得出现');
  db.close();
});

test('设备数：按有效会话实时统计（登录 +1、退出 -1、过期与停用账号不计）', () => {
  const db = setup();
  const a1 = pickerLogin(db, { userId: 4, ip: '10.0.0.1', ua: 'A' });
  const a2 = pickerLogin(db, { userId: 4, ip: '10.0.0.2', ua: 'B' });
  pickerLogin(db, { userId: 2, ip: '10.0.0.3', ua: 'C' });

  const countOf = (id) => {
    for (const g of listPickerAccounts(db).groups) for (const a of g.accounts) if (a.id === id) return a.devices;
    return null;
  };
  let snapshot = listPickerAccounts(db);
  assert.equal(snapshot.totalDevices, 3, '总计 = 各账号有效会话之和');
  assert.equal(countOf(4), 2, '陈知远两台设备');
  assert.equal(countOf(2), 1, '张老师一台设备');
  assert.equal(countOf(5), 0);

  // 其中一台设备退出：只剩 1 台
  db.run('DELETE FROM sessions WHERE token_hash = ?', createHash('sha256').update(a1.token).digest('hex'));
  snapshot = listPickerAccounts(db);
  assert.equal(countOf(4), 1);
  assert.equal(snapshot.totalDevices, 2);

  // 已过期的会话不计入
  db.run(
    'INSERT INTO sessions(token_hash, user_id, created_at, expires_at, last_seen, ip, ua) VALUES(?,?,?,?,?,?,?)',
    'expired-hash', 5, '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'x', 'y'
  );
  assert.equal(countOf(5), 0, '过期会话不算设备');
  // 停用账号的会话不计入合计
  db.run(
    'INSERT INTO sessions(token_hash, user_id, created_at, expires_at, last_seen, ip, ua) VALUES(?,?,?,?,?,?,?)',
    'disabled-hash', 6, '2026-12-25T00:00:00.000Z', '2099-01-01T00:00:00.000Z', '2026-12-25T00:00:00.000Z', 'x', 'y'
  );
  snapshot = listPickerAccounts(db);
  assert.equal(countOf(6), null, '停用账号仍不展示');
  assert.equal(snapshot.totalDevices, 2, '停在停用账号上的会话不影响清单合计');
  assert.ok(a2.token);
  db.close();
});

test('选择账号登录：免密建立独立会话，同账号可多设备并存，并记审计', () => {
  const db = setup();
  const first = pickerLogin(db, { userId: 4, ip: '10.0.0.1', ua: 'device-A' });
  const second = pickerLogin(db, { userId: 4, ip: '10.0.0.2', ua: 'device-B' });
  assert.notEqual(first.token, second.token, '每次登录各发一枚独立令牌');
  assert.equal(db.one('SELECT COUNT(*) AS n FROM sessions WHERE user_id = 4').n, 2, '两台设备两条会话并存');
  assert.ok(!('passwordHash' in first.user) && !('password_hash' in first.user));

  const s1 = resolveSession(db, first.token);
  const s2 = resolveSession(db, second.token);
  assert.equal(s1.user.name, '陈知远');
  assert.ok(s1.user.roles.includes('owner') && s1.user.roles.includes('student'));
  assert.equal(s2.user.name, '陈知远');

  const days = (Date.parse(first.expiresAt) - Date.now()) / 86_400_000;
  assert.ok(days > 13.9 && days <= 14, '会话有效期 14 天');
  assert.ok(db.one('SELECT last_login_at FROM users WHERE id = 4').last_login_at);
  assert.equal(db.one("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'auth.picker_login' AND actor_id = 4").n, 2);
  db.close();
});

test('选择账号登录：非法编号、不存在或已停用账号被拒且不建会话', () => {
  const db = setup();
  for (const bad of [0, -1, 1.5, 'abc', null, undefined, {}]) {
    assert.throws(() => pickerLogin(db, { userId: bad }), (e) => e.status === 400 && e.code === 'INVALID_ACCOUNT');
  }
  for (const missing of [999, 6]) {
    assert.throws(() => pickerLogin(db, { userId: missing }), (e) => e.status === 404 && e.code === 'ACCOUNT_NOT_FOUND');
  }
  assert.equal(db.one('SELECT COUNT(*) AS n FROM sessions').n, 0);
  db.close();
});

test('补丁路由：未启用不注册接口；启用后清单接口正常、登录接口下发 HttpOnly 会话 Cookie', async () => {
  const db = setup();
  const routes = [];
  const fakeRouter = {
    get: (p, h) => routes.push(['GET', p, h]),
    post: (p, h) => routes.push(['POST', p, h])
  };
  assert.equal(installDemoAccountPicker({ router: fakeRouter, db, dataEnv: 'prod', env: {}, flagExists: true }), false);
  assert.equal(installDemoAccountPicker({ router: fakeRouter, db, dataEnv: 'demo', env: { DEMO_ACCOUNT_PICKER: 'off' }, flagExists: true }), false);
  assert.equal(routes.length, 0, '关闭时一个接口也不注册');

  assert.equal(installDemoAccountPicker({ router: fakeRouter, db, dataEnv: 'demo', env: {}, flagExists: true }), true);
  assert.deepEqual(routes.map((r) => `${r[0]} ${r[1]}`), ['GET /api/auth/picker/accounts', 'POST /api/auth/picker/login']);

  const list = await routes[0][2]({ db });
  assert.equal(list.ok, true);
  assert.equal(list.total, 5);
  assert.equal(list.totalDevices, 0);
  assert.ok(!JSON.stringify(list).includes('pw-hash-secret'));

  const req = Readable.from([Buffer.from(JSON.stringify({ userId: 2 }))]);
  req.headers = { 'content-type': 'application/json', 'user-agent': 'node-test', 'x-forwarded-proto': 'https' };
  req.socket = { remoteAddress: '127.0.0.1' };
  const headers = {};
  const res = { setHeader: (k, v) => { headers[k.toLowerCase()] = v; } };
  const out = await routes[1][2]({ req, res, db });
  assert.equal(out.ok, true);
  assert.equal(out.user.name, '张老师');
  assert.match(headers['set-cookie'], /^sid=[^;]+; HttpOnly; SameSite=Lax; Path=\/; Max-Age=1209600; Secure$/);
  const token = /^sid=([^;]+)/.exec(headers['set-cookie'])[1];
  assert.equal(resolveSession(db, decodeURIComponent(token)).user.name, '张老师');
  // 登录后清单接口立刻反映设备数
  const after = await routes[0][2]({ db });
  assert.equal(after.totalDevices, 1);
  assert.equal(after.groups[1].accounts[0].devices, 1);
  db.close();
});

test('补丁接线：服务端、登录页与前端钩子均已就位，且前端带未启用回退', () => {
  const server = fs.readFileSync(path.join(root, 'server.mjs'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
  const index = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  const picker = fs.readFileSync(path.join(root, 'public', 'demo-picker.js'), 'utf8');
  assert.ok(server.includes("from './patches/demo-account-picker.mjs'"));
  assert.ok(server.includes('installDemoAccountPicker({ router, db, dataEnv: DATA_ENV })'));
  assert.ok(app.includes("window.__demoAccountPicker?.render?.(app, message, renderLogin)"));
  assert.ok(index.indexOf('/demo-picker.js') > 0 && index.indexOf('/demo-picker.js') < index.indexOf('/app.js'));
  assert.ok(picker.includes('/api/auth/picker/accounts') && picker.includes('/api/auth/picker/login'));
  assert.ok(picker.includes("payload.code === 'NOT_FOUND'"), '服务端未启用时必须退回原学号密码登录页');
  assert.ok(picker.includes('用学号与密码登录'), '页面底部保留原登录入口');
  assert.ok(picker.includes('内测版本'), '页面标明内测版本');
  assert.ok(picker.includes('picker-total-devices') && picker.includes('台设备'), '页头总计与卡片设备数');
  assert.ok(picker.includes('POLL_MS = 2000') && picker.includes('setInterval(refreshCounts'), '每 2 秒轮询刷新设备数');
  assert.ok(picker.includes('document.hidden') && picker.includes('visibilitychange'), '后台暂停轮询、切回立即刷新');
  assert.ok(fs.readFileSync(path.join(root, 'public', 'demo-picker.css'), 'utf8').includes('.picker-account-devices'));
  assert.ok(fs.existsSync(path.join(root, 'patches', 'ENABLED')), '当前处于内测启用状态');
});
