// 导出测试
// 重点：只出已记录的、范围真的生效、CSV 遇到逗号引号不串列、中文不乱码。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../core/db.mjs';
import { ensureRules } from '../modules/rules-default.mjs';
import { buildDetail, buildSummary, toCsv } from '../modules/export.mjs';

const AT = '2026-12-11T00:00:00.000Z';

function setup() {
  const db = openDb(':memory:');
  ensureRules(db, AT);
  db.run("INSERT INTO users(id, student_no, name, class_name, password_hash, created_at) VALUES(1,'20240001','管理员','党政办','x',?)", AT);
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(1,'admin',?)", AT);
  db.run("INSERT INTO users(id, student_no, name, class_name, password_hash, created_at) VALUES(4,'20240004','学工老师','学工办','x',?)", AT);
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(4,'office',?)", AT);
  db.run("INSERT INTO users(id, student_no, name, class_name, grade, gender, password_hash, created_at) VALUES(2,'20240002','张三','数学 1 班','2024级','男','x',?)", AT);
  db.run("INSERT INTO users(id, student_no, name, class_name, grade, gender, password_hash, created_at) VALUES(3,'20240003','李四, 小名','物理 1 班','2023级','女','x',?)", AT);
  db.run("INSERT INTO applications(id, owner_id, title, current_stage, version, created_at, updated_at) VALUES(100,1,'绿化','published',1,?,?)", AT, AT);
  db.run(`INSERT INTO activities(id, application_id, owner_id, title, place, place_key, start_at, end_at, status, version)
          VALUES(200,100,1,'绿化','B205','b205',?,?, 'published',1)`, AT, AT);

  let seq = 0;
  const rec = (studentId, minutes, year, source = 'activity', activityId = 200) => {
    seq += 1;
    const p = db.run(
      `INSERT INTO participations(source, activity_id, student_id, occurred_on, suggested_minutes, final_minutes, status, ext_ref)
       VALUES('activity', ?, ?, '2026-12-06', ?, ?, 'recorded', ?)`,
      activityId, studentId, minutes, minutes, `act:${activityId}:stu:${studentId}:${seq}`
    );
    const pid = Number(p.lastInsertRowid);
    db.run(
      `INSERT INTO ledger(student_id, source, participation_id, minutes, year, ref_key, recorded_by, recorded_at)
       VALUES(?,?,?,?,?,?,1,?)`,
      studentId, source, pid, minutes, year, `part:${pid}`, AT
    );
  };
  rec(2, 120, '2026-2027');
  rec(2, 90, '2026-2027');
  rec(3, 60, '2025-2026');
  return { db, admin: { id: 1 }, office: { id: 4 } };
}

test('汇总：一个人一行，合计与条数对得上', () => {
  const { db, admin } = setup();
  const r = buildSummary(db, admin, {});
  assert.equal(r.rows.length, 2);
  const zhang = r.rows.find((x) => x[0] === '张三');
  // 列顺序：姓名、学号、年级、班级、性别、学年、记录条数、合计劳动时
  assert.equal(zhang[6], 2, '两条记录');
  assert.equal(zhang[7], '3.5', '共 3.5 小时');
});

test('按学年过滤只出该学年', () => {
  const { db, admin } = setup();
  const r = buildSummary(db, admin, { year: '2025-2026' });
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0][0].startsWith('李四'), true);
});

test('按年级过滤生效', () => {
  const { db, admin } = setup();
  const r = buildSummary(db, admin, { grade: '2024级' });
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0][0], '张三');
});

test('按班级过滤生效', () => {
  const { db, admin } = setup();
  const r = buildDetail(db, admin, { className: '数学 1 班' });
  assert.equal(r.rows.length, 2);
  // 明细列顺序：姓名、学号、年级、班级、性别、学年、劳动日期、活动、来源、劳动时、记录时间
  assert.ok(r.rows.every((x) => x[3] === '数学 1 班'));
});

test('列多选只导出勾选的列', () => {
  const { db, admin } = setup();
  const r = buildSummary(db, admin, {}, ['name', 'studentNo', 'hours']);
  assert.deepEqual(r.headers, ['姓名', '学号', '合计劳动时（小时）']);
  assert.equal(r.rows[0].length, 3);
});

test('来源过滤生效；不选就是不限', () => {
  const { db, admin } = setup();
  assert.equal(buildDetail(db, admin, { source: 'cafe' }).rows.length, 0);
  assert.equal(buildDetail(db, admin, {}).rows.length, 3);
});

test('CSV 带 BOM，Excel 打开中文不乱码', () => {
  const { db, admin } = setup();
  const csv = toCsv(buildDetail(db, admin, {}));
  assert.equal(csv.charCodeAt(0), 0xFEFF);
  assert.ok(csv.includes('\r\n'));
});

test('名字里有逗号也不会串列（按 CSV 规则加引号）', () => {
  const { db, admin } = setup();
  const csv = toCsv(buildDetail(db, admin, { className: '物理 1 班' }));
  assert.ok(csv.includes('"李四, 小名"'), csv.split('\r\n')[1]);
});

test('学工可以导出，普通教师/学生不可导出', () => {
  const { db, office } = setup();
  assert.equal(buildSummary(db, office, {}).rows.length, 2);
  assert.throws(() => buildSummary(db, { id: 2 }, {}), /管理员或学工/);
});
