// 名册导入测试
// 重点：整份校验是否真的「一行不合格就全不写」、已存在的账号会不会被顺手重置。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../core/db.mjs';
import { ensureRules } from '../modules/rules-default.mjs';
import { importRoster, parseRoster, rosterSummary, importTeachers, parseTeachers } from '../modules/roster.mjs';
import { verifyPassword } from '../core/passwords.mjs';

const AT = '2026-12-11T00:00:00.000Z';

function setup() {
  const db = openDb(':memory:');
  ensureRules(db, AT);
  db.run("INSERT INTO users(id, student_no, name, password_hash, role_type, created_at) VALUES(1,'20240001','管理员','x','admin',?)", AT);
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(1,'admin',?)", AT);
  db.run("INSERT INTO users(id, student_no, name, class_name, grade, gender, password_hash, created_at) VALUES(2,'20240002','老同学','数学 1 班','2024级','男','old',?)", AT);
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(2,'student',?)", AT);
  return { db, admin: { id: 1 } };
}

test('五列正常解析，表头自动跳过', () => {
  const { rows, errors } = parseRoster('姓名,学号,年级,班级,性别\n张三,20240011,2024级,数学 1 班,男\n李四,20240012,2024级,数学 2 班,女');
  assert.equal(errors.length, 0);
  assert.deepEqual(rows.map((r) => r.studentNo), ['20240011', '20240012']);
  assert.equal(rows[0].grade, '2024级');
  assert.equal(rows[0].gender, '男');
});

test('空行忽略，行号仍按文件原样报', () => {
  const { rows, errors } = parseRoster('张三,20240011,2024级,数学 1 班,男\n\n李四,2024001,2024级,数学 2 班,女');
  assert.equal(rows.length, 1);
  assert.equal(errors[0].line, 3);
});

test('学号不是八位数字被拒，且原因里带上原值', () => {
  const { errors } = parseRoster('张三,2024001,2024级,数学 1 班,男');
  assert.equal(errors.length, 1);
  assert.match(errors[0].reason, /2024001/);
});

test('列数不足被拒（用制表符分隔也能认）', () => {
  assert.equal(parseRoster('张三,20240011').errors.length, 1);
  const { rows } = parseRoster('张三\t20240011\t2024级\t数学 1 班\t男');
  assert.equal(rows.length, 1);
});

test('引号里的逗号不被当成列分隔', () => {
  const { rows, errors } = parseRoster('"张三",20240011,2024级,"数学 1 班, 二组",男');
  assert.equal(errors.length, 0);
  assert.equal(rows[0].className, '数学 1 班, 二组');
});

test('文件内学号重复，后出现的那行报错并指出与哪行冲突', () => {
  const { rows, errors } = parseRoster('张三,20240011,2024级,A 班,男\n李四,20240011,2024级,B 班,女');
  assert.equal(rows.length, 1);
  assert.match(errors[0].reason, /第 1 行重复/);
});

test('有错行时整份不写库', () => {
  const { db, admin } = setup();
  const r = importRoster(db, admin, { text: '张三,20240011,2024级,数学 1 班,男\n李四,2024001,2024级,数学 2 班,女' });
  assert.equal(r.imported, false);
  assert.equal(db.one("SELECT COUNT(*) AS n FROM users WHERE student_no = '20240011'").n, 0);
});

test('只能管理员导入', () => {
  const { db } = setup();
  assert.throws(() => importRoster(db, { id: 2 }, { text: '张三,20240011,2024级,A 班,男' }), /管理员/);
});

test('新学号建账号并补 student 角色，初始密码能验过', () => {
  const { db, admin } = setup();
  const r = importRoster(db, admin, { text: '张三,20240011,2024级,数学 1 班,男', initialPassword: 'Test@1234' });
  assert.equal(r.imported, true);
  assert.equal(r.created, 1);
  const u = db.one("SELECT * FROM users WHERE student_no = '20240011'");
  assert.equal(u.name, '张三');
  assert.equal(u.class_name, '数学 1 班');
  assert.equal(u.grade, '2024级');
  assert.equal(u.gender, '男');
  assert.equal(u.role_type, 'student');
  assert.ok(verifyPassword('Test@1234', u.password_hash));
  assert.equal(db.one("SELECT COUNT(*) AS n FROM user_roles WHERE user_id = ? AND role = 'student'", u.id).n, 1);
});

test('已有学号只更新姓名/班级/年级/性别，密码与状态不动', () => {
  const { db, admin } = setup();
  const r = importRoster(db, admin, { text: '老同学改名,20240002,2024级,数学 2 班,女' });
  assert.equal(r.updated, 1);
  assert.equal(r.created, 0);
  const u = db.one("SELECT * FROM users WHERE student_no = '20240002'");
  assert.equal(u.name, '老同学改名');
  assert.equal(u.class_name, '数学 2 班');
  assert.equal(u.gender, '女');
  assert.equal(u.password_hash, 'old', '重导名册不能把密码重置掉');
});

test('内容没变时算无变化，不写库也不发新密码', () => {
  const { db, admin } = setup();
  const r = importRoster(db, admin, { text: '老同学,20240002,2024级,数学 1 班,男' });
  assert.equal(r.unchanged, 1);
  assert.equal(r.initialPassword, null);
});

test('dryRun 只算结果，不写库', () => {
  const { db, admin } = setup();
  const r = importRoster(db, admin, { text: '张三,20240011,2024级,数学 1 班,男', dryRun: true });
  assert.equal(r.dryRun, true);
  assert.equal(r.created, 1);
  assert.equal(r.initialPassword, null);
  assert.equal(db.one("SELECT COUNT(*) AS n FROM users WHERE student_no = '20240011'").n, 0);
});

test('强制改密规则打开时，新账号带首改标记', () => {
  const { db, admin } = setup();
  db.run("UPDATE rules SET value = 'true' WHERE key = 'security.force_password_change'");
  importRoster(db, admin, { text: '张三,20240011,2024级,A 班,男', initialPassword: 'Test@1234' });
  assert.equal(db.one("SELECT must_change FROM users WHERE student_no = '20240011'").must_change, 1);
});

test('每次导入的初始密码不同（不是写死的常量）', () => {
  const a = setup();
  const b = setup();
  const ra = importRoster(a.db, a.admin, { text: '张三,20240011,2024级,A 班,男' });
  const rb = importRoster(b.db, b.admin, { text: '李四,20240012,2024级,A 班,女' });
  assert.notEqual(ra.initialPassword, rb.initialPassword);
  assert.ok(ra.initialPassword.length >= 8);
});

test('名册概览只统计学生，按班级分组，总数对得上', () => {
  const { db, admin } = setup();
  importRoster(db, admin, { text: '张三,20240011,2024级,数学 1 班,男\n李四,20240012,2024级,物理 1 班,女' });
  const s = rosterSummary(db, admin);
  assert.equal(s.total, 3); // 老同学 + 两个新同学（管理员是 admin，不算学生）
  assert.equal(s.byClass.find((x) => x.className === '数学 1 班').n, 2);
});

// ── 老师导入 ──────────────────────────────────────────────────────────

test('老师工号九位，八位学号被拒', () => {
  assert.equal(parseTeachers('工号,姓名\n202400002,王老师\n20240001,错老师').errors.length, 1);
  const { rows, errors } = parseTeachers('202400002,王老师');
  assert.equal(errors.length, 0);
  assert.equal(rows[0].no, '202400002');
});

test('导入老师授予 reviewer 角色，标「学工」再授 office', () => {
  const { db, admin } = setup();
  const r = importTeachers(db, admin, { text: '202400002,王老师\n202400003,学工李老师,学工' });
  assert.equal(r.created, 2);
  const w = db.one("SELECT * FROM users WHERE student_no = '202400002'");
  assert.equal(w.role_type, 'teacher');
  assert.equal(db.one("SELECT COUNT(*) AS n FROM user_roles WHERE user_id = ? AND role = 'reviewer'", w.id).n, 1);
  const l = db.one("SELECT * FROM users WHERE student_no = '202400003'");
  assert.equal(db.one("SELECT COUNT(*) AS n FROM user_roles WHERE user_id = ? AND role = 'office'", l.id).n, 1);
});
