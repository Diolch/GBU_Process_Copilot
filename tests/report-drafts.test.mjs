// 申报草稿与按学号查人
// 草稿的意义只有一个：填到一半出去核对名单，回来字还在。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../core/db.mjs';
import { ensureRules } from '../modules/rules-default.mjs';
import { saveReportDraft, loadReportDraft, clearReportDraft, lookupStudent } from '../modules/views.mjs';

const AT = '2026-12-11T00:00:00.000Z';

function setup() {
  const db = openDb(':memory:');
  ensureRules(db, AT);
  db.run("INSERT INTO users(id, student_no, name, password_hash, created_at) VALUES(1,'20240001','管理员','x',?)", AT);
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(1,'admin',?)", AT);
  db.run("INSERT INTO users(id, student_no, name, password_hash, created_at) VALUES(2,'20240002','负责人','x',?)", AT);
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(2,'owner',?)", AT);
  db.run("INSERT INTO users(id, student_no, name, class_name, password_hash, created_at) VALUES(3,'20240003','学生甲','数学 1 班','x',?)", AT);
  db.run("INSERT INTO applications(id, owner_id, title, current_stage, version, created_at, updated_at) VALUES(100,2,'活动','published',1,?,?)", AT, AT);
  db.run(`INSERT INTO activities(id, application_id, owner_id, title, place, place_key, start_at, end_at, status, version)
          VALUES(200,100,2,'活动','B205','b205',?,?, 'published',1)`, AT, AT);
  return { db, admin: { id: 1 }, owner: { id: 2 } };
}

test('草稿存下来能原样读回', () => {
  const { db, owner } = setup();
  const payload = { type: 'missed_checkin', narrative: '写了半句', personId: '3' };
  saveReportDraft(db, owner, { activityId: 200, payload });
  const r = loadReportDraft(db, owner, { activityId: 200 });
  assert.deepEqual(r.draft.payload, payload);
  assert.ok(r.draft.updatedAt);
});

test('同一活动反复保存只留一份（不堆行）', () => {
  const { db, owner } = setup();
  saveReportDraft(db, owner, { activityId: 200, payload: { narrative: '第一版' } });
  saveReportDraft(db, owner, { activityId: 200, payload: { narrative: '第二版' } });
  assert.equal(db.one('SELECT COUNT(*) AS n FROM report_drafts').n, 1);
  assert.equal(loadReportDraft(db, owner, { activityId: 200 }).draft.payload.narrative, '第二版');
});

test('草稿按人分开：别人的草稿读不到', () => {
  const { db, owner, admin } = setup();
  saveReportDraft(db, owner, { activityId: 200, payload: { narrative: '负责人的' } });
  assert.equal(loadReportDraft(db, admin, { activityId: 200 }).draft, null);
});

test('不是负责人不能存草稿', () => {
  const { db, admin } = setup();
  assert.throws(() => saveReportDraft(db, admin, { activityId: 200, payload: {} }), /负责人/);
});

test('提交后可以清掉草稿', () => {
  const { db, owner } = setup();
  saveReportDraft(db, owner, { activityId: 200, payload: { narrative: 'x' } });
  clearReportDraft(db, owner, { activityId: 200 });
  assert.equal(loadReportDraft(db, owner, { activityId: 200 }).draft, null);
});

test('按学号查人：查得到就返回姓名班级，查不到报 404', () => {
  const { db, owner } = setup();
  const r = lookupStudent(db, owner, { studentNo: '20240003' });
  assert.equal(r.name, '学生甲');
  assert.equal(r.className, '数学 1 班');
  assert.throws(() => lookupStudent(db, owner, { studentNo: '20249999' }), /没有学号/);
});

test('学号格式不对直接拒，不去数据库里碰运气', () => {
  const { db, owner } = setup();
  assert.throws(() => lookupStudent(db, owner, { studentNo: '2024003' }), /八位/);
});
