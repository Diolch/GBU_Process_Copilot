// 登录与会话
//
// 会话必须落库：平台会重启进程（已实测两次部署 boot 值不同），
// 放内存的话一重启全员掉线。数据库里只存 token 的哈希，不存明文——
// 数据库被拿走也换不出可用的登录凭据。
//
// 登录失败锁定：同一学号 15 分钟内失败 5 次即锁。错误提示统一为
// 「学号或密码不正确」，不区分「账号不存在」与「密码错误」——否则等于给人一个账号探测接口。

import { createHash, randomBytes } from 'node:crypto';
import { AppError, ensure, nowIso } from './db.mjs';
import { hashPassword, verifyPassword, needsRehash } from './passwords.mjs';

const SESSION_DAYS = 14;
const MAX_FAILS = 5;
const FAIL_WINDOW_MIN = 15;
const LAST_SEEN_THROTTLE_MS = 5 * 60_000;

const sha256 = (s) => createHash('sha256').update(s).digest('hex');

function windowStart(minutes) {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

function passwordMinLength(db) {
  const v = db.rule('password.min_length');
  return Number.isInteger(v) && v > 0 ? v : 8;
}

/** 登录。成功返回 { user, token, expiresAt }；失败抛 401。 */
export function login(db, { studentNo, password, ip = null, ua = null }) {
  const no = typeof studentNo === 'string' ? studentNo.trim() : '';
  ensure(no.length > 0, '请输入学号');
  ensure(typeof password === 'string' && password.length > 0, '请输入密码');

  const fails = db.one(
    'SELECT COUNT(*) AS n FROM login_attempts WHERE student_no = ? AND ok = 0 AND at > ?',
    no, windowStart(FAIL_WINDOW_MIN)
  ).n;
  if (fails >= MAX_FAILS) {
    throw new AppError(
      'TOO_MANY_ATTEMPTS',
      `尝试次数过多，请 ${FAIL_WINDOW_MIN} 分钟后再试。忘记密码请联系管理员重置。`,
      429
    );
  }

  const user = db.one('SELECT * FROM users WHERE student_no = ?', no);
  const ok = !!user && user.status === 'active' && verifyPassword(password, user.password_hash);

  db.run('INSERT INTO login_attempts(student_no, ok, ip, at) VALUES(?,?,?,?)', no, ok ? 1 : 0, ip, nowIso());

  if (!ok) {
    // 不区分「无此账号」与「密码错」，也不提示账号是否被停用
    throw new AppError('LOGIN_FAILED', '学号或密码不正确', 401);
  }

  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 86_400_000).toISOString();
  db.run(
    `INSERT INTO sessions(token_hash, user_id, created_at, expires_at, last_seen, ip, ua)
     VALUES(?,?,?,?,?,?,?)`,
    sha256(token), user.id, nowIso(), expiresAt, nowIso(), ip, ua
  );

  // 登录成功后按需静默升级哈希参数，用户无感
  if (needsRehash(user.password_hash)) {
    db.run('UPDATE users SET password_hash = ? WHERE id = ?', hashPassword(password), user.id);
  }
  db.run('UPDATE users SET last_login_at = ? WHERE id = ?', nowIso(), user.id);
  db.audit({ actorId: user.id, action: 'auth.login', targetType: 'user', targetId: user.id, ip });

  return {
    user: publicUser(db, user),
    token,
    expiresAt
  };
}

export function logout(db, token) {
  if (!token) return false;
  const r = db.run('DELETE FROM sessions WHERE token_hash = ?', sha256(token));
  return r.changes > 0;
}

/** 用 token 解析当前用户。过期即删除并返回 null。 */
export function resolveSession(db, token) {
  if (typeof token !== 'string' || token.length === 0) return null;
  const hash = sha256(token);
  const s = db.one('SELECT * FROM sessions WHERE token_hash = ?', hash);
  if (!s) return null;
  if (s.expires_at <= nowIso()) {
    db.run('DELETE FROM sessions WHERE token_hash = ?', hash);
    return null;
  }

  const user = db.one("SELECT * FROM users WHERE id = ? AND status = 'active'", s.user_id);
  if (!user) {
    db.run('DELETE FROM sessions WHERE token_hash = ?', hash);
    return null;
  }

  // last_seen 节流：每次请求都写会让读接口变成写接口
  if (!s.last_seen || Date.now() - Date.parse(s.last_seen) > LAST_SEEN_THROTTLE_MS) {
    db.run('UPDATE sessions SET last_seen = ? WHERE token_hash = ?', nowIso(), hash);
  }
  return { user: publicUser(db, user), sessionExpiresAt: s.expires_at };
}

/** 对外暴露的用户信息：绝不包含 password_hash。 */
export function publicUser(db, u) {
  const roles = db.all('SELECT role, scope_class FROM user_roles WHERE user_id = ?', u.id);
  return {
    id: u.id,
    studentNo: u.student_no,
    name: u.name,
    className: u.class_name,
    grade: u.grade ?? null,
    gender: u.gender ?? null,
    roleType: u.role_type ?? 'student',
    mustChangePassword: u.must_change === 1,
    roles: roles.map((r) => r.role),
    scopeClass: roles.map((r) => r.scope_class).filter(Boolean)
  };
}

/** 改密。首次登录强制改密走同一条路，只是不要求旧密码。 */
export function changePassword(db, actor, { oldPassword, newPassword }) {
  const u = db.one('SELECT * FROM users WHERE id = ?', actor.id);
  ensure(u, '用户不存在', 404, 'USER_NOT_FOUND');

  if (u.must_change !== 1) {
    ensure(typeof oldPassword === 'string' && verifyPassword(oldPassword, u.password_hash),
      '原密码不正确', 400, 'WRONG_OLD_PASSWORD');
  }
  ensure(typeof newPassword === 'string' && newPassword.length >= passwordMinLength(db),
    `新密码至少 ${passwordMinLength(db)} 位`);
  ensure(newPassword !== oldPassword, '新密码不能与原密码相同');
  ensure(!/^\d+$/.test(newPassword), '新密码不能是纯数字，否则容易被猜到');

  db.run('UPDATE users SET password_hash = ?, must_change = 0 WHERE id = ?', hashPassword(newPassword), u.id);
  // 改密后清掉其它设备上的会话：密码变了，旧会话不应继续可用
  db.run('DELETE FROM sessions WHERE user_id = ?', u.id);
  db.audit({ actorId: u.id, action: 'auth.change_password', targetType: 'user', targetId: u.id });
  return { changed: true };
}

/** 管理员重置密码：重置后用户下次登录必须改密。 */
export function resetPasswordByAdmin(db, actor, { userId, newPassword }) {
  const hasAdmin = db.one("SELECT 1 AS x FROM user_roles WHERE user_id = ? AND role = 'admin'", actor.id);
  ensure(hasAdmin, '只有管理员可以重置密码', 403, 'NOT_ADMIN');
  const u = db.one('SELECT * FROM users WHERE id = ?', userId);
  ensure(u, '用户不存在', 404, 'USER_NOT_FOUND');
  ensure(typeof newPassword === 'string' && newPassword.length >= passwordMinLength(db),
    `新密码至少 ${passwordMinLength(db)} 位`);

  db.run('UPDATE users SET password_hash = ?, must_change = 1 WHERE id = ?', hashPassword(newPassword), u.id);
  db.run('DELETE FROM sessions WHERE user_id = ?', u.id);
  db.run(
    'INSERT INTO password_resets(user_id, by_admin, reason, at) VALUES(?,?,?,?)',
    u.id, actor.id, '管理员重置', nowIso()
  );
  db.audit({ actorId: actor.id, action: 'auth.admin_reset', targetType: 'user', targetId: u.id });
  return { reset: true, mustChange: true };
}
