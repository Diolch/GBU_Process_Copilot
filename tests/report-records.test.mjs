// 申报认可 → 落记录
//
// 口径（博士 2026-12-14）：
//   「参与者要么走异常申报获得劳动时，要么就没有劳动时。缺席自动记 0 规则启用。」
//
// 所以这一组测试守四件事：
//   1. 参与者只能从认可的申报拿到劳动时——建记录、进统计，学生端立刻看得到；
//   2. 没填建议劳动时就不猜数，如实留在 skipped 里；
//   3. 已正式记录的人只写差额（不覆盖原记录），净额算得对；
//   4. 缺席自动记 0 由规则决定，改规则就改行为。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openDb } from '../core/db.mjs';
import { ensureRules } from '../modules/rules-default.mjs';
import { createReport, decideReport } from '../modules/reports.mjs';
import { generateDrafts } from '../modules/records.mjs';
import { summary } from '../modules/hours.mjs';

const AT = '2026-12-11T00:00:00.000Z';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const img = { mime: 'image/png', base64: PNG, name: 'a.png' };

function setup() {
  const db = openDb(':memory:');
  ensureRules(db, AT);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gbu-rr-'));

  db.run("INSERT INTO users(id, student_no, name, class_name, password_hash, created_at) VALUES(1,'20240001','学工','党政办','x',?)", AT);
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(1,'office',?)", AT);
  db.run("INSERT INTO users(id, student_no, name, class_name, password_hash, created_at) VALUES(2,'20240002','负责人','数学 1 班','x',?)", AT);
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(2,'owner',?)", AT);
  db.run("INSERT INTO users(id, student_no, name, class_name, password_hash, created_at) VALUES(3,'20240003','学生甲','数学 1 班','x',?)", AT);
  db.run("INSERT INTO users(id, student_no, name, class_name, password_hash, created_at) VALUES(4,'20240004','学生乙','数学 2 班','x',?)", AT);

  db.run("INSERT INTO applications(id, owner_id, title, current_stage, version, created_at, updated_at) VALUES(100,2,'绿化','published',1,?,?)", AT, AT);
  db.run(
    `INSERT INTO activities(id, application_id, owner_id, title, place, place_key, start_at, end_at, status, version)
     VALUES(200,100,2,'绿化','B205','b205','2026-12-20T01:00:00.000Z','2026-12-20T04:00:00.000Z','published',1)`
  );
  db.run("INSERT INTO posts(id, activity_id, name, duties, capacity, preset_minutes) VALUES(301,200,'引导','指路',2,120)");

  const enroll = (studentId, kind, status = 'admitted', postId = null) => db.run(
    `INSERT INTO enrollments(activity_id, student_id, kind, status, admitted_post_id, submitted_at, effective_at, version)
     VALUES(200,?,?,?,?,?,?,1)`, studentId, kind, status, postId, AT, AT
  );
  enroll(3, 'participant');     // 参与者：不占岗位
  enroll(4, 'worker', 'admitted', 301);

  return { db, root, office: { id: 1 }, owner: { id: 2 } };
}

const base = (extra = {}) => ({
  activityId: 200, type: 'missed_checkin',
  narrative: '该同学全程在场但忘记签到，签到机当时没电。',
  people: [{ studentId: 3, role: 'actual', proposedMinutes: 90 }],
  images: [img], ...extra
});

const accept = (db, root, office, owner, input) => {
  const r = createReport(db, root, owner, input);
  return decideReport(db, root, office, { reportId: r.reportId, action: 'accept' });
};

test('参与者经认可的申报拿到劳动时：建记录、进统计，学生端看得到', () => {
  const { db, root, office, owner } = setup();
  const r = accept(db, root, office, owner, base());

  assert.equal(r.status, 'recorded');
  assert.equal(r.recorded.recorded, 1);

  const p = db.one('SELECT * FROM participations WHERE student_id = 3');
  assert.equal(p.source, 'activity');
  assert.equal(p.status, 'recorded');
  assert.equal(p.final_minutes, 90);
  assert.equal(p.ext_ref, `report:${db.one('SELECT id FROM abnormal_report_items').id}`);

  assert.equal(summary(db, 3).totalMinutes, 90, '学生端立刻看得到 1.5 小时');
  assert.equal(summary(db, 3).recordCount, 1);
});

test('参与者没填建议劳动时：不猜数，如实列为未记录', () => {
  const { db, root, office, owner } = setup();
  const r = accept(db, root, office, owner, base({ people: [{ studentId: 3, role: 'actual' }] }));

  assert.equal(r.status, 'accepted', '只认可、不落记录');
  assert.equal(r.recorded.skipped.length, 1);
  assert.match(r.recorded.skipped[0].reason, /不能替他定数|不替他定数/);
  assert.equal(db.one('SELECT COUNT(*) AS n FROM ledger').n, 0);
  assert.equal(db.one('SELECT COUNT(*) AS n FROM participations').n, 0);
});

test('驳回不写任何记录', () => {
  const { db, root, office, owner } = setup();
  const rep = createReport(db, root, owner, base());
  const r = decideReport(db, root, office, { reportId: rep.reportId, action: 'reject', note: '与实际情况不符' });
  assert.equal(r.status, 'rejected');
  assert.equal(db.one('SELECT COUNT(*) AS n FROM ledger').n, 0);
});

test('工作人员已在草案里（未批准）：只改建议值，仍待批准', () => {
  const { db, root, office, owner } = setup();
  // 先造一条待批准的草案：直接把 participation 插成 submitted
  db.run(
    `INSERT INTO participations(source, activity_id, student_id, post_id, occurred_on,
                                suggested_minutes, status, ext_ref, submitted_by, submitted_at, version)
     VALUES('activity', 200, 4, 301, '2026-12-20', 120, 'submitted', 'act:200:stu:4', 1, ?, 1)`, AT
  );
  const r = accept(db, root, office, owner, base({ people: [{ studentId: 4, role: 'actual', proposedMinutes: 180 }] }));

  assert.equal(r.status, 'recorded');
  const p = db.one('SELECT * FROM participations WHERE student_id = 4');
  assert.equal(p.status, 'submitted', '仍等学工批准');
  assert.equal(p.suggested_minutes, 180, '建议值被改成申报给出的值');
  assert.equal(p.abnormal, 1);
  assert.equal(db.one('SELECT COUNT(*) AS n FROM ledger').n, 0, '批准前不入统计');
});

test('工作人员已正式记录：只写差额，原记录不动，净额对得上', () => {
  const { db, root, office, owner } = setup();
  // 已记录的参与记录 + 统计（120 分钟）
  const p = db.run(
    `INSERT INTO participations(source, activity_id, student_id, post_id, occurred_on,
                                suggested_minutes, final_minutes, status, ext_ref, submitted_by, submitted_at, version)
     VALUES('activity', 200, 4, 301, '2026-12-20', 120, 120, 'recorded', 'act:200:stu:4', 1, ?, 1)`, AT
  );
  const pid = Number(p.lastInsertRowid);
  db.run(
    `INSERT INTO ledger(student_id, source, participation_id, minutes, year, ref_key, recorded_by, recorded_at)
     VALUES(4, 'activity', ?, 120, '2026-2027', ?, 1, ?)`, pid, `part:${pid}`, AT
  );

  const r = accept(db, root, office, owner, base({ people: [{ studentId: 4, role: 'actual', proposedMinutes: 180 }] }));
  assert.equal(r.recorded.adjusted, 1);

  const part = db.one('SELECT * FROM participations WHERE id = ?', pid);
  assert.equal(part.final_minutes, 120, '原记录不被覆盖');
  const adj = db.one('SELECT * FROM ledger_adjustments');
  assert.equal(adj.delta_minutes, 60, '补 60 分钟');
  assert.equal(adj.report_id, r.reportId);
  assert.equal(adj.ref_key.endsWith(String(db.one('SELECT id FROM abnormal_report_items').id)), true, '幂等键绑定申报条目');

  assert.equal(summary(db, 4).totalMinutes, 180, '120 + 60 = 180');
});

test('缺席且自动记 0 开启：已记录的人被扣回原值', () => {
  const { db, root, office, owner } = setup();
  const p = db.run(
    `INSERT INTO participations(source, activity_id, student_id, post_id, occurred_on,
                                suggested_minutes, final_minutes, status, ext_ref, submitted_by, submitted_at, version)
     VALUES('activity', 200, 4, 301, '2026-12-20', 120, 120, 'recorded', 'act:200:stu:4', 1, ?, 1)`, AT
  );
  const pid = Number(p.lastInsertRowid);
  db.run(
    `INSERT INTO ledger(student_id, source, participation_id, minutes, year, ref_key, recorded_by, recorded_at)
     VALUES(4, 'activity', ?, 120, '2026-2027', ?, 1, ?)`, pid, `part:${pid}`, AT
  );

  const r = accept(db, root, office, owner, base({ type: 'other', people: [{ studentId: 4, role: 'absent' }] }));
  assert.equal(r.recorded.adjusted, 1);
  assert.equal(db.one('SELECT delta_minutes FROM ledger_adjustments').delta_minutes, -120);
  assert.equal(summary(db, 4).totalMinutes, 0, '扣成 0，不是负的');
  assert.equal(db.one('SELECT final_minutes FROM participations WHERE id = ?', pid).final_minutes, 120, '原记录仍不动');
});

test('把 absence.auto_zero 关掉：缺席不再自动扣成 0', () => {
  const { db, root, office, owner } = setup();
  db.run(`UPDATE rules SET value = 'false' WHERE key = 'absence.auto_zero'`);

  const p = db.run(
    `INSERT INTO participations(source, activity_id, student_id, post_id, occurred_on,
                                suggested_minutes, final_minutes, status, ext_ref, submitted_by, submitted_at, version)
     VALUES('activity', 200, 4, 301, '2026-12-20', 120, 120, 'recorded', 'act:200:stu:4', 1, ?, 1)`, AT
  );
  const pid = Number(p.lastInsertRowid);
  db.run(
    `INSERT INTO ledger(student_id, source, participation_id, minutes, year, ref_key, recorded_by, recorded_at)
     VALUES(4, 'activity', ?, 120, '2026-2027', ?, 1, ?)`, pid, `part:${pid}`, AT
  );

  const r = accept(db, root, office, owner, base({ type: 'other', people: [{ studentId: 4, role: 'absent' }] }));
  assert.equal(r.recorded.adjusted, 0, '没有差额');
  assert.equal(summary(db, 4).totalMinutes, 120, '沿用原值，交给人核对');
});

test('生成草案同样读 absence.auto_zero：关掉时缺席不再记 0', () => {
  const { db, office } = setup();
  const past = new Date(Date.now() - 5 * 86_400_000).toISOString();
  db.run('UPDATE activities SET start_at = ?, end_at = ? WHERE id = 200', past, past);
  db.run(`UPDATE rules SET value = 'false' WHERE key = 'absence.auto_zero'`);

  // 一条已认可的缺席申报（走 decideReport 之前的状态即可）
  const rep = db.run(
    `INSERT INTO abnormal_reports(activity_id, type, occurred_on, narrative, submitted_by, submitted_at, status, version, updated_at)
     VALUES(200,'other','2026-12-20','缺席说明写够十个字以上',2,?, 'accepted', 1, ?)`, AT, AT
  );
  db.run(
    "INSERT INTO abnormal_report_items(report_id, student_id, role, result) VALUES(?,4,'absent','accepted')",
    Number(rep.lastInsertRowid)
  );

  const r = generateDrafts(db, office, 200);
  const row = db.one("SELECT suggested_minutes, abnormal_note FROM participations WHERE student_id = 4");
  assert.equal(row.suggested_minutes, 120, '不自动记 0，按预设值');
  assert.match(row.abnormal_note, /未开启自动记 0/);
  assert.equal(r.absent, 1, '仍然算一条缺席');
});

test('一份申报同时给参与者与工作人员：两人各自落位', () => {
  const { db, root, office, owner } = setup();
  const r = accept(db, root, office, owner, base({
    people: [
      { studentId: 3, role: 'actual', proposedMinutes: 90 },
      { studentId: 4, role: 'actual' }
    ]
  }));
  assert.equal(r.recorded.recorded, 2, '参与者新建、工作人员按预设值');
  assert.equal(summary(db, 3).totalMinutes, 90);
  assert.equal(summary(db, 4).totalMinutes, 120, '工作人员沿用岗位预设 120');
});
