// 名册导入
//
// 输入前三列固定为：姓名、学号、班级。
// 只选一个附加字段时，该字段在第 4 列；同时选择时，性别第 4 列、年级第 5 列。
// 未选择导入的内容均按“其他”处理，不写入系统。
// 支持两种来源：CSV 文本（text）或 xlsx 二进制（buffer），由调用方二选一传入。
// 为什么整份校验而不是逐行尽力而为：半份名册比没有名册更难查——
// 学生登录失败时，没人能一眼看出是「漏导了这一行」还是「这个人本来就不在册」。
// 所以任何一行不合格，整份不写库，把错误行连同行号返回，改完重导。
//
// 已有学号只更新姓名/年级/班级/性别，不重置密码、不改状态：
// 重导名册是每学期都会做的事，顺手把密码重置一遍等于把所有人都踢下线。

import { randomBytes } from 'node:crypto';
import { ensure, nowIso } from '../core/db.mjs';
import { hashPassword } from '../core/passwords.mjs';
import { hasRole } from './applications.mjs';
import { normalizeCsv, splitCsvLine } from '../core/csv.mjs';
import { readXlsxFirstSheet } from '../core/xlsx.mjs';

const NO_RE = /^\d{8}$/;

/** 生成统一初始密码：不少于 8 位，必然含字母与数字，不含易混字符。 */
export function generateInitialPassword() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const pick = (n) => Array.from(randomBytes(n), (b) => alphabet[b % alphabet.length]).join('');
  return `${pick(4)}@${pick(4)}`;
}

/** 把 xlsx 首张表转成与 CSV 相同的行结构（每行一个字符串数组），供统一解析。 */
function rowsFromXlsx(buffer) {
  const grid = readXlsxFirstSheet(buffer);
  return grid.map((cells) => cells.map((c) => String(c).trim()));
}

/**
 * 解析名册。不碰数据库，纯函数，便于单独测。
 * 输入：text（CSV）或 buffer（xlsx），二者取其一。
 * 返回 { rows, errors }；errors 里的行号是文件里的真实行号（从 1 起）。
 */
export function parseRoster(text, buffer = null, { includeGrade = false, includeGender = false } = {}) {
  const lines = buffer ? rowsFromXlsx(buffer) : normalizeCsv(text ?? '').split('\n');
  const rows = [];
  const errors = [];
  const seen = new Map();

  lines.forEach((rawCells, idx) => {
    const lineNo = idx + 1;
    // CSV 行是字符串（可能含引号），xlsx 行已是单元格数组
    let cells;
    if (buffer) {
      cells = rawCells;
      if (!cells.some((c) => c !== '')) return; // 空行
    } else {
      const line = rawCells;
      if (!line.trim()) return;
      cells = splitCsvLine(line);
    }
    if (cells[0] === '姓名' && cells[1] === '学号' && cells[2] === '班级') return;

    const name = cells[0] ?? '';
    const studentNo = cells[1] ?? '';
    const className = cells[2] ?? '';
    const fourthColumn = cells[3] ?? '';
    const fifthColumn = cells[4] ?? '';
    const gender = includeGender === true ? fourthColumn : null;
    const grade = includeGrade === true
      ? (includeGender === true ? fifthColumn : fourthColumn)
      : null;
    if (cells.length < 3) {
      errors.push({ line: lineNo, studentNo, reason: '列数不足，应至少包含「姓名,学号,班级」' });
      return;
    }
    if (!name) { errors.push({ line: lineNo, studentNo, reason: '姓名为空' }); return; }
    if (!NO_RE.test(studentNo)) {
      errors.push({ line: lineNo, studentNo, reason: `学号必须是八位数字，实际是「${studentNo}」` });
      return;
    }
    if (!className) { errors.push({ line: lineNo, studentNo, reason: '班级为空' }); return; }
    if (includeGender === true && !gender) { errors.push({ line: lineNo, studentNo, reason: '已选择导入性别，第 4 列性别不能为空' }); return; }
    if (includeGrade === true && !grade) { errors.push({ line: lineNo, studentNo, reason: `已选择导入年级，第 ${includeGender === true ? 5 : 4} 列年级不能为空` }); return; }
    if (seen.has(studentNo)) {
      errors.push({ line: lineNo, studentNo, reason: `学号与第 ${seen.get(studentNo)} 行重复` });
      return;
    }
    seen.set(studentNo, lineNo);
    rows.push({ line: lineNo, name, studentNo, className, grade: includeGrade === true ? grade : null, gender: includeGender === true ? gender : null });
  });

  if (!lines.some((l) => (buffer ? l.some((c) => c !== '') : l.trim()))) {
    errors.push({ line: 1, studentNo: '', reason: '文件是空的' });
  }
  return { rows, errors };
}

/**
 * 导入名册。管理员专用。
 * 输入 text（CSV）或 buffer（xlsx）。
 * dryRun=true 只算结果不写库，供界面先预览「会新增几人、改几人、哪几行有错」。
 */
export function importRoster(db, actor, { text = null, buffer = null, dryRun = false, initialPassword = null, includeGrade = false, includeGender = false } = {}) {
  ensure(hasRole(db, actor.id, 'admin'), '只有管理员可以导入名册', 403, 'NOT_ADMIN');
  const { rows, errors } = parseRoster(text, buffer, { includeGrade, includeGender });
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

    for (const row of rows) {
      const u = db.one('SELECT id, name, class_name, grade, gender FROM users WHERE student_no = ?', row.studentNo);
      const r = {
        ...row,
        grade: row.grade ?? u?.grade ?? null,
        gender: row.gender ?? u?.gender ?? null
      };
      if (!u) { plan.created.push(r); continue; }
      if (u.name !== r.name || (u.class_name ?? '') !== r.className
        || (u.grade ?? '') !== (r.grade ?? '') || (u.gender ?? '') !== (r.gender ?? '')) {
        plan.updated.push({ ...r, id: u.id, old: u });
      } else plan.unchanged.push({ ...r, id: u.id });
    }

    if (dryRun) {
      return {
        imported: false, dryRun: true, total: rows.length,
        created: plan.created.length, updated: plan.updated.length, unchanged: plan.unchanged.length,
        initialPassword: null,
        errors: [],
        previewCreated: plan.created.slice(0, 50).map((r) => ({ name: r.name, studentNo: r.studentNo, className: r.className, grade: r.grade, gender: r.gender })),
        previewUpdated: plan.updated.slice(0, 50).map((r) => ({ name: r.name, studentNo: r.studentNo, className: r.className, grade: r.grade, gender: r.gender, oldName: r.old.name, oldClassName: r.old.class_name }))
      };
    }

    const password = initialPassword || generateInitialPassword();
    const hash = plan.created.length ? hashPassword(password) : null;

    for (const r of plan.created) {
      const ins = db.run(
        `INSERT INTO users(student_no, name, class_name, grade, gender, password_hash, must_change, role_type, status, created_at)
         VALUES(?,?,?,?,?,?,?,'student','active',?)`,
        r.studentNo, r.name, r.className, r.grade, r.gender, hash, mustChange, at
      );
      const id = Number(ins.lastInsertRowid);
      db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(?, 'student', ?)", id, at);
    }

    for (const r of plan.updated) {
      db.run('UPDATE users SET name = ?, class_name = ?, grade = ?, gender = ? WHERE id = ?',
        r.name, r.className, r.grade, r.gender, r.id);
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
       FROM users WHERE student_no IS NOT NULL AND role_type = 'student' GROUP BY class_name ORDER BY className`
  );
  const total = db.one("SELECT COUNT(*) AS n FROM users WHERE student_no IS NOT NULL AND role_type = 'student'").n;
  return { total, byClass: rows };
}

// ── 老师账号导入 ────────────────────────────────────────────────────────
// 老师是独立一类账号（role_type='teacher'），工号九位数字，区别于学生八位学号。
// 老师自带审核能力：导入即授予 reviewer（一级审核）角色；「学工审核」能力
// （office 角色，含批准劳动时）由管理员在账号权限里另行发放，见 grantTeacherOffice。

const TEACHER_NO_RE = /^\d{9}$/;

/** 解析老师名单（CSV 文本或 xlsx）。列：工号、姓名（、权限，选填）。 */
export function parseTeachers(text = null, buffer = null) {
  const lines = buffer ? rowsFromXlsx(buffer) : normalizeCsv(text ?? '').split('\n');
  const rows = [];
  const errors = [];
  const seen = new Map();

  lines.forEach((raw, idx) => {
    const lineNo = idx + 1;
    let cells;
    if (buffer) {
      cells = raw;
      if (!cells.some((c) => c !== '')) return;
    } else {
      if (!raw.trim()) return;
      cells = splitCsvLine(raw);
    }
    if (cells.length && (cells[0] === '工号' || cells.join('').includes('工号'))) return;

    const [no = '', name = '', extra = ''] = cells;
    if (cells.length < 2) {
      errors.push({ line: lineNo, no, reason: '列数不足，应为「工号,姓名」' });
      return;
    }
    if (!name) { errors.push({ line: lineNo, no, reason: '姓名为空' }); return; }
    if (!TEACHER_NO_RE.test(no)) {
      errors.push({ line: lineNo, no, reason: `工号必须是九位数字，实际是「${no}」` });
      return;
    }
    if (seen.has(no)) {
      errors.push({ line: lineNo, no, reason: `工号与第 ${seen.get(no)} 行重复` });
      return;
    }
    seen.set(no, lineNo);
    // 第三列可选，识别「学工」「一级审核」等字样，默认都授一级审核（reviewer）
    const wantsOffice = /学工/.test(extra);
    rows.push({ line: lineNo, no, name, wantsOffice });
  });

  if (!lines.some((l) => (buffer ? l.some((c) => c !== '') : l.trim()))) {
    errors.push({ line: 1, no: '', reason: '文件是空的' });
  }
  return { rows, errors };
}

/**
 * 导入老师。管理员专用。
 * 老师工号九位；导入即授 reviewer（一级审核）角色；第三列标「学工」则同时授 office。
 */
export function importTeachers(db, actor, { text = null, buffer = null, dryRun = false } = {}) {
  ensure(hasRole(db, actor.id, 'admin'), '只有管理员可以导入老师', 403, 'NOT_ADMIN');
  const { rows, errors } = parseTeachers(text, buffer);
  if (errors.length) {
    return { imported: false, total: rows.length + errors.length, created: 0, updated: 0, errors };
  }
  ensure(rows.length > 0, '文件里没有可导入的行', 400, 'EMPTY_ROSTER');
  ensure(rows.length <= 2000, '单次最多导入 2000 行', 400, 'TOO_MANY_ROWS');

  return db.tx(() => {
    const at = nowIso();
    const mustChange = db.rule('security.force_password_change') === true ? 1 : 0;
    const password = generateInitialPassword();
    const hash = hashPassword(password);
    let created = 0;
    let updated = 0;

    for (const r of rows) {
      const u = db.one('SELECT id, name FROM users WHERE student_no = ?', r.no);
      if (!u) {
        const ins = db.run(
          `INSERT INTO users(student_no, name, password_hash, must_change, role_type, status, created_at)
           VALUES(?,?,?,?,'teacher','active',?)`,
          r.no, r.name, hash, mustChange, at
        );
        const id = Number(ins.lastInsertRowid);
        db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(?, 'reviewer', ?)", id, at);
        if (r.wantsOffice) db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(?, 'office', ?)", id, at);
        created += 1;
      } else {
        if (u.name !== r.name) db.run('UPDATE users SET name = ? WHERE id = ?', r.name, u.id);
        const hasReviewer = db.one("SELECT id FROM user_roles WHERE user_id = ? AND role = 'reviewer'", u.id);
        if (!hasReviewer) db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(?, 'reviewer', ?)", u.id, at);
        if (r.wantsOffice) {
          const hasOffice = db.one("SELECT id FROM user_roles WHERE user_id = ? AND role = 'office'", u.id);
          if (!hasOffice) db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(?, 'office', ?)", u.id, at);
        }
        updated += 1;
      }
    }

    db.audit({
      actorId: actor.id, action: 'roster.import_teachers', targetType: 'roster', targetId: null,
      detail: { total: rows.length, created, updated }
    });

    return {
      imported: true, total: rows.length, created, updated,
      initialPassword: created ? password : null,
      errors: []
    };
  });
}
