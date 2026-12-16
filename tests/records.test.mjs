// 参与记录与批准测试
// 重点：只生成工作人员、缺席按已认可申报记 0、批准后才进正式统计、重复批准不翻倍。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../core/db.mjs';
import { ensureRules } from '../modules/rules-default.mjs';
import { generateDrafts, listRecords, approveRecords, formalRecords } from '../modules/records.mjs';
import { summary } from '../modules/hours.mjs';

const AT = '2026-12-11T00:00:00.000Z';

/** 活动已经结束（开始于 5 天前），岗位 301 预设 120 分钟。 */
function setup() {
  const db = openDb(':memory:');
  ensureRules(db, AT);

  db.run("INSERT INTO users(id, student_no, name, password_hash, created_at) VALUES(1,'20240001','学工','x',?)", AT);
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(1,'office',?)", AT);
  db.run("INSERT INTO users(id, student_no, name, class_name, password_hash, created_at) VALUES(2,'20240002','负责人','数学 1 班','x',?)", AT);
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(2,'owner',?)", AT);
  for (let i = 3; i <= 6; i += 1) {
    db.run('INSERT INTO users(id, student_no, name, class_name, password_hash, created_at) VALUES(?,?,?,?,?,?)',
      i, `2024000${i}`, `同学${i}`, '数学 1 班', 'x', AT);
  }

  const start = new Date(Date.now() - 5 * 86_400_000).toISOString();
  const end = new Date(Date.now() - 5 * 86_400_000 + 3 * 3600_000).toISOString();

  db.run("INSERT INTO applications(id, owner_id, title, current_stage, version, created_at, updated_at) VALUES(100,2,'已结束的活动','published',1,?,?)", AT, AT);
  db.run(
    `INSERT INTO activities(id, application_id, owner_id, title, place, place_key, start_at, end_at,
                             participant_capacity, status, version)
     VALUES(200,100,2,'已结束的活动','B205','b205',?,?,5,'published',1)`,
    start, end
  );
  db.run("INSERT INTO posts(id, activity_id, name, duties, capacity, preset_minutes) VALUES(301,200,'引导','指路',2,120)");

  const admit = (studentId, kind, postId = null) => db.run(
    `INSERT INTO enrollments(activity_id, student_id, kind, status, admitted_post_id, submitted_at, effective_at, version)
     VALUES(200,?,?, 'admitted', ?, ?, ?, 1)`,
    studentId, kind, postId, AT, AT
  );
  admit(3, 'worker', 301);
  admit(4, 'worker', 301);
  admit(5, 'participant');

  return { db, office: { id: 1 }, owner: { id: 2 } };
}

/** 造一份已认可的缺席申报（直接写库，单测关心的是记录侧的反应）。 */
function acceptedAbsence(db, studentId) {
  const r = db.run(
    `INSERT INTO abnormal_reports(activity_id, type, occurred_on, narrative, submitted_by, submitted_at,
                                  status, version, updated_at)
     VALUES(200,'other','2026-12-06','该同学没来，已核实。',2,?, 'accepted', 1, ?)`,
    AT, AT
  );
  const id = Number(r.lastInsertRowid);
  db.run("INSERT INTO abnormal_report_items(report_id, student_id, role) VALUES(?,?,'absent')", id, studentId);
  return id;
}

test('只为工作人员生成草案，参与者不生成', () => {
  const { db, office } = setup();
  const r = generateDrafts(db, office, 200);
  assert.equal(r.created, 2, '两名工作人员');
  assert.equal(r.skippedParticipants, 1);
  assert.match(r.participantNote, /参与者/);
  const rows = listRecords(db, office);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((x) => x.suggestedMinutes), [120, 120]);
});

test('重复生成不翻倍（幂等）', () => {
  const { db, office } = setup();
  generateDrafts(db, office, 200);
  const again = generateDrafts(db, office, 200);
  assert.equal(again.created, 0);
  assert.equal(again.kept, 2);
  assert.equal(db.one('SELECT COUNT(*) AS n FROM participations').n, 2);
});

test('活动没结束不能生成', () => {
  const { db, office } = setup();
  db.run("UPDATE activities SET end_at = ? WHERE id = 200", new Date(Date.now() + 86_400_000).toISOString());
  assert.throws(() => generateDrafts(db, office, 200), /还没结束/);
});

test('只有学工能生成和批准', () => {
  const { db, office, owner } = setup();
  assert.throws(() => generateDrafts(db, owner, 200), /只有学工/);
  generateDrafts(db, office, 200);
  const rows = listRecords(db, office);
  assert.throws(() => approveRecords(db, owner, { participationIds: [rows[0].participationId] }), /只有学工/);
});

test('已认可的缺席申报：建议值记 0 并标明原因', () => {
  const { db, office } = setup();
  acceptedAbsence(db, 4);
  const r = generateDrafts(db, office, 200);
  assert.equal(r.absent, 1);
  const rows = listRecords(db, office);
  const absent = rows.find((x) => x.studentId === 4);
  assert.equal(absent.suggestedMinutes, 0);
  assert.equal(absent.abnormal, true);
  assert.match(absent.abnormalNote, /缺席/);
});

test('批准后写入正式统计，学生端能看到', () => {
  const { db, office } = setup();
  generateDrafts(db, office, 200);
  const rows = listRecords(db, office);
  const res = approveRecords(db, office, { participationIds: rows.map((r) => r.participationId) });
  assert.equal(res.approved, 2);

  assert.equal(db.one('SELECT COUNT(*) AS n FROM ledger').n, 2);
  assert.equal(listRecords(db, office).length, 0, '批准后不再出现在待批清单');
  const s = summary(db, 3);
  assert.equal(s.totalMinutes, 120);
  assert.equal(formalRecords(db, { studentId: 3 })[0].title, '已结束的活动');
});

test('重复批准不会产生第二条正式记录', () => {
  const { db, office } = setup();
  generateDrafts(db, office, 200);
  const ids = listRecords(db, office).map((r) => r.participationId);
  approveRecords(db, office, { participationIds: ids });
  const again = approveRecords(db, office, { participationIds: ids });
  assert.equal(again.approved, 0);
  assert.equal(db.one('SELECT COUNT(*) AS n FROM ledger').n, 2);
  assert.equal(summary(db, 3).totalMinutes, 120);
});

test('整批事务：有一条不存在就整批不写', () => {
  const { db, office } = setup();
  generateDrafts(db, office, 200);
  const ids = listRecords(db, office).map((r) => r.participationId);
  assert.throws(() => approveRecords(db, office, { participationIds: [...ids, 9999] }), /不存在/);
  assert.equal(db.one('SELECT COUNT(*) AS n FROM ledger').n, 0, '不能只写一半');
});

test('学年按发生日期换算，不按批准日期', () => {
  const { db, office } = setup();
  generateDrafts(db, office, 200);
  const rows = listRecords(db, office);
  approveRecords(db, office, { participationIds: rows.map((r) => r.participationId) });
  const years = db.all('SELECT DISTINCT year FROM ledger').map((r) => r.year);
  assert.deepEqual(years, ['2026-2027']);
});
