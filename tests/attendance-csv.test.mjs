// 签到表导入（CSV）与设备上报的对照
//
// 重点不在「能不能导入」，而在三条：
//   1. 一行不合格整份不导 —— 漏一行等于一个人少算劳动时，而他不会知道被漏了；
//   2. 整份重导不会翻倍（同一文件第二次全是 duplicate）；
//   3. 改了时间后重导，新版本取代旧版本，旧行留着。
// 另外：只有管理员能导（入口已移到管理员端，用于补录历史数据）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../core/db.mjs';
import { ensureRules } from '../modules/rules-default.mjs';
import { importAttendanceCsv, attendanceSummary } from '../modules/attendance.mjs';

const AT = '2026-12-20T00:00:00.000Z'; // 活动当天（北京时间）

function setup() {
  const db = openDb(':memory:');
  ensureRules(db, AT);
  db.run("INSERT INTO users(id, student_no, name, class_name, password_hash, created_at) VALUES(1,'20240001','管理员','党政办','x',?)", AT);
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(1,'admin',?)", AT);
  db.run("INSERT INTO users(id, student_no, name, class_name, password_hash, created_at) VALUES(2,'20240002','负责人','数学 1 班','x',?)", AT);
  db.run("INSERT INTO users(id, student_no, name, class_name, password_hash, created_at) VALUES(3,'20240003','同学3','数学 1 班','x',?)", AT);
  db.run("INSERT INTO users(id, student_no, name, class_name, password_hash, created_at) VALUES(4,'20240004','同学4','数学 1 班','x',?)", AT);
  db.run("INSERT INTO applications(id, owner_id, title, current_stage, version, created_at, updated_at) VALUES(100,2,'活动','published',1,?,?)", AT, AT);
  // 活动开始于 2026-12-20 08:30（北京时间）= 00:30Z
  db.run(
    `INSERT INTO activities(id, application_id, owner_id, title, place, place_key, start_at, end_at, status, version)
     VALUES(200,100,2,'活动','B205','b205','2026-12-20T00:30:00.000Z','2026-12-20T04:00:00.000Z', 'published',1)`
  );
  return { db, admin: { id: 1 }, owner: { id: 2 }, other: { id: 3 } };
}

const CSV = [
  '学号,类型,时间',
  '20240003,签到,08:55',
  '20240003,签退,12:00',
  '20240004,签到,2026-12-20 09:02'
].join('\n');

test('导入成功：三个人次入库，学号按名册匹配', () => {
  const { db, admin } = setup();
  const r = importAttendanceCsv(db, admin, { activityId: 200, text: CSV });
  assert.equal(r.imported, true);
  assert.equal(r.total, 3);
  assert.equal(r.accepted, 3);
  assert.equal(db.one('SELECT COUNT(*) AS n FROM attendance_events').n, 3);
  const sum = attendanceSummary(db, 200);
  assert.equal(sum.get(3).count, 2);
  assert.equal(sum.get(4).count, 1);
});

test('只写时刻时，日期取活动当天（纸质签到表常只写几点几分）', () => {
  const { db, admin } = setup();
  importAttendanceCsv(db, admin, { activityId: 200, text: '学号,类型,时间\n20240003,签到,08:55' });
  assert.equal(db.one('SELECT occurred_at FROM attendance_events').occurred_at, '2026-12-20T00:55:00.000Z');
});

test('整份重导：全部算重复，不翻倍', () => {
  const { db, admin } = setup();
  importAttendanceCsv(db, admin, { activityId: 200, text: CSV });
  const again = importAttendanceCsv(db, admin, { activityId: 200, text: CSV });
  assert.equal(again.duplicated, 3);
  assert.equal(again.accepted, 0);
  assert.equal(db.one('SELECT COUNT(*) AS n FROM attendance_events').n, 3);
});

test('改了时间后重导：新版本取代旧版本，旧行还在', () => {
  const { db, admin } = setup();
  importAttendanceCsv(db, admin, { activityId: 200, text: '学号,类型,时间\n20240003,签到,08:55' });
  importAttendanceCsv(db, admin, { activityId: 200, text: '学号,类型,时间\n20240003,签到,08:40' });

  const rows = db.all('SELECT * FROM attendance_events ORDER BY external_version');
  assert.equal(rows.length, 2, '两版都在');
  assert.equal(rows[0].superseded_by, rows[1].id);
  assert.equal(attendanceSummary(db, 200).get(3).checkIn, '2026-12-20T00:40:00.000Z', '以新版本为准');
});

test('一行不合格就整份不导，并指出是哪一行', () => {
  const { db, admin } = setup();
  const r = importAttendanceCsv(db, admin, {
    activityId: 200,
    text: '学号,类型,时间\n20240003,签到,08:55\n123,签到,09:00\n20240004,吃饭,09:10'
  });
  assert.equal(r.imported, false);
  assert.equal(r.errors.length, 2);
  assert.equal(r.errors[0].line, 3);
  assert.match(r.errors[0].reason, /八位/);
  assert.equal(r.errors[1].line, 4);
  assert.match(r.errors[1].reason, /看不懂/);
  assert.equal(db.one('SELECT COUNT(*) AS n FROM attendance_events').n, 0, '整份都没写库');
});

test('预览只统计不写库', () => {
  const { db, admin } = setup();
  const r = importAttendanceCsv(db, admin, { activityId: 200, text: CSV, dryRun: true });
  assert.equal(r.dryRun, true);
  assert.equal(r.checkIn, 2);
  assert.equal(r.checkOut, 1);
  assert.equal(r.people, 2);
  assert.equal(db.one('SELECT COUNT(*) AS n FROM attendance_events').n, 0);
});

test('不在名册的学号：照存并提示补名册之后能归位', () => {
  const { db, admin } = setup();
  const r = importAttendanceCsv(db, admin, { activityId: 200, text: '学号,类型,时间\n20249999,签到,08:55' });
  assert.equal(r.accepted, 1);
  assert.equal(r.unmatched, 1);
  assert.match(r.note, /重新匹配/);
  assert.equal(db.one('SELECT status FROM attendance_events').status, 'unmapped');
});

test('非管理员不能导（负责人也不行）', () => {
  const { db, owner } = setup();
  assert.throws(() => importAttendanceCsv(db, owner, { activityId: 200, text: CSV }), /管理员/);
});

test('管理员可以导', () => {
  const { db, admin } = setup();
  assert.equal(importAttendanceCsv(db, admin, { activityId: 200, text: CSV }).accepted, 3);
});

test('兼容从 Excel 直接粘贴的制表符', () => {
  const { db, admin } = setup();
  const r = importAttendanceCsv(db, admin, { activityId: 200, text: '20240003\t签到\t08:55' });
  assert.equal(r.accepted, 1);
});

test('空文件如实说，不静默成功', () => {
  const { db, admin } = setup();
  const r = importAttendanceCsv(db, admin, { activityId: 200, text: '学号,类型,时间\n' });
  assert.equal(r.imported, false);
  assert.match(r.errors[0].reason, /没有可导入的行/);
});
