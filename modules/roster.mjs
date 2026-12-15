// 名册导入
//
// 输入只有三列：姓名、学号、班级。学号八位数字。
// 为什么整份校验而不是逐行尽力而为：半份名册比没有名册更难查——
// 学生登录失败时，没人能一眼看出是「漏导了这一行」还是「这个人本来就不在册」。
// 所以任何一行不合格，整份不写库，把错误行连同行号返回，改完重导。
//
// 已有学号只更新姓名与班级，不重置密码、不改状态：
// 重导名册是每学期都会做的事，顺手把密码重置一遍等于把所有人都踢下线。

import { randomBytes } from 'node:crypto';
import { ensure, nowIso } from '../core/db.mjs';
import { hashPassword } from '../core/passwords.mjs';
import { hasRole } from './applications.mjs';
import { normalizeCsv, splitCsvLine } from '../core/csv.mjs';

const NO_RE = /^\d{8}$/;

/** 生成统一初始密码：不少于 8 位，必然含字母与数字，不含易混字符。 */
export function generateInitialPassword() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const pick = (n) => Array.from(randomBytes(n), (b) => alphabet[b % alphabet.length]).join('');
  return `${pick(4)}@${pick(4)}`;
}


/**
 * 解析三列名册。不碰数据库，纯函数，便于单独测。
 * 返回 { rows, errors }；errors 里的行号是文件里的真实行号（从 1 起）。
 */
export function parseRoster(text) {
  const raw = normalizeCsv(text);
  const lines = raw.split('\n');
  const rows = [];
  const errors = [];
  const seen = new Map();

  lines.forEach((line, idx) => {
    const lineNo = idx + 1;
    if (!line.trim()) return;
    const cells = splitCsvLine(line);
    // 表头：第一列写着「姓名」或整行含「学号」字样，跳过而不报错
    if (cells.length && (cells[0] === '姓名' || cells.join('').includes('学号'))) return;

    const [name = '', studentNo = '', className = ''] = cells;
    if (cells.length < 3) {
      errors.push({ line: lineNo, studentNo, reason: '列数不足三列，应为「姓名,学号,班级」' });
      return;
    }
    if (!name) { errors.push({ line: lineNo, studentNo, reason: '姓名为空' }); return; }
    if (!NO_RE.test(studentNo)) {
      errors.push({ line: lineNo, studentNo, reason: `学号必须是八位数字，实际是「${studentNo}」` });
      return;
    }
    if (!className) { errors.push({ line: lineNo, studentNo, reason: '班级为空' }); return; }
    if (seen.has(studentNo)) {
      errors.push({ line: lineNo, studentNo, reason: `学号与第 ${seen.get(studentNo)} 行重复` });
      return;
    }
    seen.set(studentNo, lineNo);
    rows.push({ line: lineNo, name, studentNo, className });
  });

  if (!lines.some((l) => l.trim())) {
    errors.push({ line: 1, studentNo: '', reason: '文件是空的' });
  }
  return { rows, errors };
}

/**
 * 导入名册。管理员专用。
 * dryRun=true 只算结果不写库，供界面先预览「会新增几人、改几人、哪几行有错」。
 */
export function importRoster(db, actor, { text, dryRun = false, initialPassword = null } = {}) {
  ensure(hasRole(db, actor.id, 'admin'), '只有管理员可以导入名册', 403, 'NOT_ADMIN');
  const { rows, errors } = parseRoster(text);
  if (errors.length) {
    // 整份不写库：错误行原样返回，改完再导
    return { imported: false, total: rows.length + errors.length, created: 0, updated: 0, unchanged: 0, errors };
  }
  ensure(rows.length > 0, '文件里没有可导入的行', 400, 'EMPTY_ROSTER');
  ensure(rows.length <= 5000, '单次最多导入 5000 行，请分批', 400, 'TOO_MANY_ROWS');

  return db.tx(() => {
    const at = nowIso();
    const mustChange = db.rule('security.force_password_change') === true ? 1 : 0;
    const plan = { created: [], updated: [], unchanged: [] };

    for (const r of rows) {
      const u = db.one('SELECT id, name, class_name FROM users WHERE student_no = ?', r.studentNo);
      if (!u) { plan.created.push(r); continue; }
      if (u.name !== r.name || (u.class_name ?? '') !== r.className) plan.updated.push({ ...r, id: u.id, old: u });
      else plan.unchanged.push({ ...r, id: u.id });
    }

    if (dryRun) {
      return {
        imported: false, dryRun: true, total: rows.length,
        created: plan.created.length, updated: plan.updated.length, unchanged: plan.unchanged.length,
        initialPassword: null,
        errors: [],
        previewCreated: plan.created.slice(0, 50).map((r) => ({ name: r.name, studentNo: r.studentNo, className: r.className })),
        previewUpdated: plan.updated.slice(0, 50).map((r) => ({ name: r.name, studentNo: r.studentNo, className: r.className, oldName: r.old.name, oldClassName: r.old.class_name }))
      };
    }

    const password = initialPassword || generateInitialPassword();
    const hash = plan.created.length ? hashPassword(password) : null;

    for (const r of plan.created) {
      const ins = db.run(
        `INSERT INTO users(student_no, name, class_name, password_hash, must_change, status, created_at)
         VALUES(?,?,?,?,?,'active',?)`,
        r.studentNo, r.name, r.className, hash, mustChange, at
      );
      const id = Number(ins.lastInsertRowid);
      db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(?, 'student', ?)", id, at);
    }

    for (const r of plan.updated) {
      db.run('UPDATE users SET name = ?, class_name = ? WHERE id = ?', r.name, r.className, r.id);
      // 老账号缺 student 角色时补上；已有角色不动（不给导入加权限）
      const has = db.one("SELECT id FROM user_roles WHERE user_id = ? AND role = 'student'", r.id);
      if (!has) db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(?, 'student', ?)", r.id, at);
    }

    db.audit({
      actorId: actor.id, action: 'roster.import', targetType: 'roster', targetId: null,
      detail: { total: rows.length, created: plan.created.length, updated: plan.updated.length, unchanged: plan.unchanged.length }
    });

    return {
      imported: true, total: rows.length,
      created: plan.created.length, updated: plan.updated.length, unchanged: plan.unchanged.length,
      // 只在真建了账号时返回明文：已有账号的密码不动，导完也不需要再发一次
      initialPassword: plan.created.length ? password : null,
      errors: []
    };
  });
}

/** 名册概览：按班级分组的人数，供导入后核对「某个班少了几个人」。 */
export function rosterSummary(db, actor) {
  ensure(hasRole(db, actor.id, 'admin'), '只有管理员可以查看名册', 403, 'NOT_ADMIN');
  const rows = db.all(
    `SELECT IFNULL(class_name, '（未填班级）') AS className, COUNT(*) AS n
       FROM users WHERE student_no IS NOT NULL GROUP BY class_name ORDER BY className`
  );
  const total = db.one('SELECT COUNT(*) AS n FROM users WHERE student_no IS NOT NULL').n;
  return { total, byClass: rows };
}
