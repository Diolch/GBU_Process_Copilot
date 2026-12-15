// 密码哈希：scrypt
//
// 为什么不用 bcrypt：bcrypt 是原生模块，装不上时的表现是「安装失败」而不是「报错清楚」。
// scrypt 由 Node 内建提供，是 OWASP 当前推荐的密码哈希算法之一，参数可调，零安装风险。
//
// 存储格式：scrypt$N$r$p$saltHex$hashHex
// 把参数写进字符串而不是写死在代码里，是为了将来调高强度时，
// 老用户的哈希仍能按它自己的参数验证通过——否则一次参数调整就会让所有人登不上。

import { scryptSync, randomBytes, timingSafeEqual } from 'node:crypto';

// 2026 年基线：N=2^14, r=8, p=1，约 16MB 内存、数十毫秒一次。
// 对 300 人规模的登录足够，也不会让服务器被一次批量登录拖垮。
const N = 16384;
const R = 8;
const P = 1;
const KEYLEN = 32;
const MAXMEM = 64 * 1024 * 1024;

/** 生成哈希串。明文先做 NFKC 归一化，避免全角字符输入导致「同一密码验不过」。 */
export function hashPassword(plain) {
  if (typeof plain !== 'string' || plain.length === 0) {
    throw new Error('密码不能为空');
  }
  const salt = randomBytes(16);
  const key = scryptSync(plain.normalize('NFKC'), salt, KEYLEN, { N, r: R, p: P, maxmem: MAXMEM });
  return `scrypt$${N}$${R}$${P}$${salt.toString('hex')}$${key.toString('hex')}`;
}

/** 校验密码。任何解析异常一律视为不匹配，不抛错给调用方。 */
export function verifyPassword(plain, stored) {
  if (typeof plain !== 'string' || typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;

  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isInteger(n) || !Number.isInteger(r) || !Number.isInteger(p)) return false;

  let salt;
  let expected;
  try {
    salt = Buffer.from(parts[4], 'hex');
    expected = Buffer.from(parts[5], 'hex');
  } catch {
    return false;
  }
  if (salt.length === 0 || expected.length === 0) return false;

  let actual;
  try {
    actual = scryptSync(plain.normalize('NFKC'), salt, expected.length, { N: n, r, p, maxmem: MAXMEM });
  } catch {
    return false;
  }
  // timingSafeEqual 要求长度一致；长度不同时直接判否，不泄露哪一步不同
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

/** 哈希参数是否低于当前基线（用于登录成功后静默升级）。 */
export function needsRehash(stored) {
  if (typeof stored !== 'string') return true;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return true;
  return Number(parts[1]) < N || Number(parts[2]) < R || Number(parts[3]) < P;
}
