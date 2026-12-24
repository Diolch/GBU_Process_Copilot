import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../core/db.mjs';
import { ensureRules } from '../modules/rules-default.mjs';
import { generateDrafts, listRecords, listEndedActivities, approveRecords, importHoursBatch } from '../modules/records.mjs';
import { decideReport, decideReportsBatch } from '../modules/reports.mjs';

const AT = '2026-01-01T00:00:00.000Z';
function setup(t) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  ensureRules(db, AT);
  for (const [id, role] of [[1, 'admin'], [2, 'office'], [3, 'owner'], [4, null]]) {
    db.run('INSERT INTO users(id, student_no, name, password_hash, created_at) VALUES(?,?,?,?,?)', id, `2024000${id}`, `User ${id}`, 'x', AT);
    if (role) db.run('INSERT INTO user_roles(user_id, role, granted_at) VALUES(?,?,?)', id, role, AT);
  }
  db.run("INSERT INTO applications(id, owner_id, title, current_stage, version, created_at, updated_at) VALUES(100,3,'Ended','published',1,?,?)", AT, AT);
  db.run("INSERT INTO activities(id, application_id, owner_id, title, place, place_key, start_at, end_at, status, version) VALUES(200,100,3,'Ended','A','a',?,?,'published',1)", AT, AT);
  db.run("INSERT INTO posts(id, activity_id, name, duties, capacity, preset_minutes) VALUES(301,200,'Work','Work',1,120)");
  db.run("INSERT INTO enrollments(activity_id, student_id, kind, status, admitted_post_id, submitted_at, effective_at, version) VALUES(200,4,'worker','admitted',301,?,?,1)", AT, AT);
  return { db, admin: { id: 1 }, office: { id: 2 }, owner: { id: 3 } };
}
const denied = (fn) => assert.throws(fn, e => e.status === 403 && e.code === 'NOT_AUTHORIZED');

test('office-only can discover ended activities, generate, read pending and approve; admin retains read-only access', t => {
  const { db, admin, office, owner } = setup(t);
  assert.equal(listEndedActivities(db, office)[0].activityId, 200);
  assert.equal(listEndedActivities(db, admin).length, 1);
  denied(() => listEndedActivities(db, owner));
  denied(() => generateDrafts(db, admin, 200));
  generateDrafts(db, office, 200);
  const ids = listRecords(db, office).map(r => r.participationId);
  assert.equal(ids.length, 1);
  assert.equal(listRecords(db, admin).length, 1);
  denied(() => listRecords(db, owner));
  denied(() => approveRecords(db, admin, { participationIds: ids }));
  assert.equal(db.one('SELECT COUNT(*) AS n FROM ledger').n, 0);
  assert.equal(approveRecords(db, office, { participationIds: ids }).approved, 1);
  assert.equal(db.one('SELECT recorded_by FROM ledger').recorded_by, office.id);
  assert.equal(listRecords(db, office).length, 0);
});

test('batch import permits office only, rejects admin and others, validates whole file and remains idempotent', t => {
  const { db, admin, office, owner } = setup(t);
  denied(() => importHoursBatch(db, owner, {}));
  denied(() => importHoursBatch(db, admin, {}));
  assert.throws(() => importHoursBatch(db, office, {}), e => e.code === 'TITLE_REQUIRED');
  const input = {title:'过往劳动',workDate:'2026-01-01',hours:2,text:'20240004,User 4,2024级'};
  const invalid = importHoursBatch(db, office, {...input,text:input.text+'\n99999999,不存在,2024级'});
  assert.equal(invalid.imported,false);
  assert.equal(db.one('SELECT COUNT(*) AS n FROM ledger').n,0);
  assert.equal(importHoursBatch(db, office, input).recorded,1);
  assert.equal(db.one('SELECT recorded_by FROM ledger').recorded_by,office.id);
  assert.equal(importHoursBatch(db, office, input).recorded,0);
  assert.equal(importHoursBatch(db, office, {...input,title:'学工补录'}).recorded,1);
});

test('abnormal report accept/reject and batch decisions reject admin-only before any side effect', t => {
  const { db, admin, office, owner } = setup(t);
  for (const action of ['accept', 'reject']) {
    for (const actor of [admin, owner]) {
      denied(() => decideReport(db, null, actor, { reportId: 999, action }));
      denied(() => decideReportsBatch(db, null, actor, { reportIds: [999], action }));
    }
    assert.throws(() => decideReport(db, null, office, { reportId: 999, action }), e => e.code === 'REPORT_NOT_FOUND');
    assert.throws(() => decideReportsBatch(db, null, office, { reportIds: [999], action }), e => e.code === 'REPORT_NOT_FOUND');
  }
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(1,'office',?)", AT);
  assert.throws(() => decideReport(db, null, admin, { reportId: 999, action: 'accept' }), e => e.code === 'REPORT_NOT_FOUND');
});

test('office abnormal batch decisions record reviewer and ledger actor, and roll back a failed batch', t => {
  const { db, office } = setup(t);
  const add = () => {
    const r = db.run("INSERT INTO abnormal_reports(activity_id,type,occurred_on,narrative,submitted_by,submitted_at,status,version,updated_at) VALUES(200,'other','2026-01-01','Evidence checked',3,?,'pending',1,?)", AT, AT);
    const id = Number(r.lastInsertRowid);
    db.run("INSERT INTO abnormal_report_items(report_id,student_id,role,proposed_minutes) VALUES(?,4,'actual',120)", id);
    return id;
  };
  const first = add();
  assert.throws(() => decideReportsBatch(db, null, office, { reportIds: [first, 999], action: 'accept' }), e => e.code === 'REPORT_NOT_FOUND');
  assert.equal(db.one('SELECT status FROM abnormal_reports WHERE id = ?', first).status, 'pending');
  assert.equal(db.one('SELECT COUNT(*) AS n FROM ledger').n, 0);
  const result = decideReportsBatch(db, null, office, { reportIds: [first], action: 'accept' });
  assert.equal(result.decided, 1);
  assert.equal(db.one('SELECT reviewer_id FROM abnormal_reports WHERE id = ?', first).reviewer_id, office.id);
  assert.equal(db.one('SELECT recorded_by FROM ledger').recorded_by, office.id);
  const second = add();
  assert.equal(decideReport(db, null, office, { reportId: second, action: 'reject', note: 'Not verified' }).status, 'rejected');
});
