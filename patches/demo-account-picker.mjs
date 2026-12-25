// ⚠ 内测补丁：选择账号登录（演示用，正式版整体删除）
//
// 目的：内测展示时把「学号 + 密码」登录页换成「选择账号」页，点账号直接登录。
// 边界：只新增本文件与公开前端补丁文件，不改动原有登录、会话与权限规则；
//      补丁关闭后，原登录接口与登录页行为完全不变。
//
// 启用条件（同时满足）：
//   1. DATA_ENV 不是 prod；
//   2. 本目录存在 ENABLED 标记文件（或环境变量 DEMO_ACCOUNT_PICKER=1/on/true）。
// 临时关闭（不删代码）：删除 patches/ENABLED，或启动时设 DEMO_ACCOUNT_PICKER=off。
// 正式版移除：删除 patches/ 整个目录、public/demo-picker.js、public/demo-picker.css，
//   并删掉 server.mjs 的两行补丁钩子、public/app.js 的 renderLogin 首行钩子、
//   public/index.html 的 demo-picker.js script 标签（详见 产品设计记录/22 号文档）。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';
import { ensure, nowIso } from '../core/db.mjs';
import { publicUser } from '../core/auth.mjs';
import { readJson, setSessionCookie, isHttps, clientIp } from '../core/http.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const FLAG_FILE = path.join(here, 'ENABLED');
const SESSION_DAYS = 14;

const ROLE_LABEL = {
  admin: '管理员',
  office: '学工',
  reviewer: '审核老师',
  owner: '活动负责人',
  student: '学生'
};
const ROLE_ORDER = ['admin', 'office', 'reviewer', 'owner', 'student'];
const GROUPS = [
  { key: 'admin', title: '管理员', caption: '管理台、账号与规则' },
  { key: 'teacher', title: '老师', caption: '活动审核与学工事项' },
  { key: 'student', title: '学生', caption: '报名、签到与劳动时' }
];

/** 补丁是否启用。任何不确定的情况都按「关闭」处理。 */
export function demoPickerEnabled({
  dataEnv = process.env.DATA_ENV === 'prod' ? 'prod' : 'demo',
  env = process.env,
  flagExists = fs.existsSync(FLAG_FILE)
} = {}) {
  if (dataEnv === 'prod') return false;
  const flag = String(env.DEMO_ACCOUNT_PICKER ?? '').trim().toLowerCase();
  if (['0', 'off', 'false'].includes(flag)) return false;
  if (['1', 'on', 'true'].includes(flag)) return true;
  return flagExists === true;
}

/**
 * 供选择账号页使用的账号清单：只返回页面展示必需字段（不含密码哈希等敏感列）。
 * 仅列出启用中的账号，并按管理员 / 老师 / 学生分组。
 */
export function listPickerAccounts(db) {
  const users = db.all(
    "SELECT id, student_no AS studentNo, name, role_type AS roleType FROM users WHERE status = 'active' ORDER BY id"
  );
  const rolesByUser = new Map();
  for (const row of db.all('SELECT user_id AS userId, role FROM user_roles')) {
    if (!rolesByUser.has(row.userId)) rolesByUser.set(row.userId, new Set());
    rolesByUser.get(row.userId).add(row.role);
  }
  // 「登录设备数」按有效会话数统计：每次登录 +1，退出删会话 -1；未过期且未退出的会话都算。
  const now = nowIso();
  const devicesByUser = new Map();
  for (const row of db.all(
    'SELECT user_id AS userId, COUNT(*) AS n FROM sessions WHERE expires_at > ? GROUP BY user_id', now
  )) {
    devicesByUser.set(row.userId, Number(row.n) || 0);
  }

  const groups = GROUPS.map((g) => ({ ...g, accounts: [] }));
  let totalDevices = 0;
  for (const u of users) {
    const roles = rolesByUser.get(u.id) ?? new Set();
    const roleTags = ROLE_ORDER.filter((r) => roles.has(r)).map((r) => ROLE_LABEL[r]);
    let key = 'student';
    if (u.roleType === 'admin' || roles.has('admin')) key = 'admin';
    else if (u.roleType === 'teacher' || roles.has('teacher') || roles.has('office') || roles.has('reviewer')) key = 'teacher';
    const devices = devicesByUser.get(u.id) ?? 0;
    totalDevices += devices;
    groups.find((g) => g.key === key).accounts.push({
      id: u.id,
      name: u.name,
      studentNo: u.studentNo,
      roleTags: roleTags.length > 0 ? roleTags : ['学生'],
      devices
    });
  }
  return { groups: groups.filter((g) => g.accounts.length > 0), total: users.length, totalDevices };
}

/**
 * 免密码为指定启用账号建立会话。会话字段与有效期同正常登录（14 天），
 * 每次调用各建一条独立会话，因此同一账号可同时在多台设备登录。
 */
export function pickerLogin(db, { userId, ip = null, ua = null } = {}) {
  const id = Number(userId);
  ensure(Number.isInteger(id) && id > 0, '请选择要登录的账号', 400, 'INVALID_ACCOUNT');
  const user = db.one("SELECT * FROM users WHERE id = ? AND status = 'active'", id);
  ensure(!!user, '账号不存在或已停用', 404, 'ACCOUNT_NOT_FOUND');

  const token = randomBytes(32).toString('base64url');
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const now = nowIso();
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 86_400_000).toISOString();
  db.run(
    `INSERT INTO sessions(token_hash, user_id, created_at, expires_at, last_seen, ip, ua)
     VALUES(?,?,?,?,?,?,?)`,
    tokenHash, user.id, now, expiresAt, now, ip, ua
  );
  db.run('UPDATE users SET last_login_at = ? WHERE id = ?', now, user.id);
  db.audit({ actorId: user.id, action: 'auth.picker_login', targetType: 'user', targetId: user.id, ip });
  return { user: publicUser(db, user), token, expiresAt };
}

/** 挂载补丁路由；未启用时什么也不注册，接口自然落到原有 404。 */
export function installDemoAccountPicker({ router, db, dataEnv, env, flagExists } = {}) {
  if (!demoPickerEnabled({ dataEnv, env, flagExists })) return false;

  router.get('/api/auth/picker/accounts', async () => {
    return { ok: true, ...listPickerAccounts(db) };
  });

  router.post('/api/auth/picker/login', async (ctx) => {
    const body = await readJson(ctx.req);
    const res = pickerLogin(db, {
      userId: body.userId,
      ip: clientIp(ctx.req),
      ua: String(ctx.req.headers['user-agent'] ?? '').slice(0, 200)
    });
    setSessionCookie(ctx.res, res.token, {
      secure: isHttps(ctx.req),
      maxAgeSeconds: SESSION_DAYS * 86_400
    });
    return { ok: true, user: res.user };
  });

  return true;
}
