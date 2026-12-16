// 发布后修改限制 + 联系方式自我维护
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../core/db.mjs';
import { ensureRules } from '../modules/rules-default.mjs';
import { publishActivity } from '../modules/publications.mjs';
import { startRevision, review } from '../modules/applications.mjs';
import { submitRevisionPlan, updateMyContact } from '../modules/views.mjs';

const AT = '2026-12-11T00:00:00.000Z';
const HOUR = 3600_000;

function localIn(h) {
  const d = new Date(Date.now() + h * HOUR + 8 * HOUR);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

const payload = (over = {}) => ({
  title: '绿化养护',
  category: 'campus_labor',
  contact_phone: '13800000000',
  background: 'x',
  content: 'y',
  process: '08:45 集合签到 → 11:30 签退解散',
  start_at: localIn(72),
  end_at: localIn(75),
  place: 'B205',
  place_note: '东门进',
  guide_teacher_id: 2,
  participant_capacity: 10,
  posts: [{ name: '引导', duties: '维持秩序', requirements: null, capacity: 2, preset_minutes: 180 }],
  ...over
});

function setup(over = {}) {
  const db = openDb(':memory:');
  ensureRules(db, AT);
  const u = (id, no, name) => db.run(
    'INSERT INTO users(id, student_no, name, password_hash, created_at) VALUES(?,?,?,?,?)', id, no, name, 'x', AT);
  u(1, '20240001', '负责人');
  u(2, '20240002', '一级审核老师');
  u(3, '20240003', '学工老师');
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(1,'student',?)", AT);
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(2,'reviewer',?)", AT);
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(3,'office',?)", AT);

  db.run("INSERT INTO applications(id, owner_id, title, current_stage, version, created_at, updated_at) VALUES(1,1,'绿化养护','approved',3,?,?)", AT, AT);
  db.run('INSERT INTO application_versions(id, application_id, version, payload, submitted_by, submitted_at) VALUES(1,1,1,?,1,?)',
    JSON.stringify(payload(over)), AT);
  db.run("INSERT INTO review_steps(application_id, stage, version_id, reviewer_id, status) VALUES(1,'first',1,2,'passed')");
  db.run("INSERT INTO review_steps(application_id, stage, version_id, reviewer_id, status) VALUES(1,'office',1,NULL,'passed')");
  db.run("UPDATE users SET role_type = 'teacher' WHERE id IN (2,3)");
  return db;
}

const owner = { id: 1, name: '负责人' };
const ver = (db) => db.one('SELECT version FROM applications WHERE id = 1').version;

test('发布后修改稿改岗位被拒，只改时间地点可通过', () => {
  const db = setup();
  const pub = publishActivity(db, owner, { applicationId: 1 });
  assert.ok(pub.activityId);

  startRevision(db, owner, { applicationId: 1, expectedVersion: ver(db) });

  assert.throws(
    () => submitRevisionPlan(db, owner, {
      applicationId: 1, expectedVersion: ver(db),
      body: { payload: { posts: [{ name: '改过的岗位', duties: 'x', capacity: 1, hours: 1 }] } }
    }),
    /只能修改开始时间/
  );

  const ok = submitRevisionPlan(db, owner, {
    applicationId: 1, expectedVersion: ver(db),
    body: { payload: { start_at: localIn(96), end_at: localIn(99), place: 'B301' } }
  });
  assert.equal(ok.stage, 'first');
  const p = JSON.parse(db.one('SELECT payload FROM application_versions ORDER BY version DESC LIMIT 1').payload);
  assert.equal(p.place, 'B301');
  assert.equal(p.posts[0].name, '引导');       // 岗位沿用原方案，没被改
  db.close();
});

test('联系方式：邮箱格式错被拒，正常保存后能读到', () => {
  const db = setup();
  const reviewer = { id: 2, name: '张老师' };
  assert.throws(() => updateMyContact(db, reviewer, { email: 'not-an-email' }), /邮箱格式/);

  const r = updateMyContact(db, reviewer, {
    email: 'zhang@gbu.edu.cn', wechat: 'zhang_gbu', note: '工作日 14:00–17:00 回复', public: true
  });
  assert.equal(r.saved, true);
  const row = db.one('SELECT work_email, work_wechat, contact_note, contact_public FROM users WHERE id = 2');
  assert.equal(row.work_email, 'zhang@gbu.edu.cn');
  assert.equal(row.contact_public, 1);

  // 关闭展示后，学生侧读到的联系方式为空
  updateMyContact(db, reviewer, { email: 'zhang@gbu.edu.cn', public: false });
  const hidden = db.one('SELECT contact_public FROM users WHERE id = 2');
  assert.equal(hidden.contact_public, 0);
  db.close();
});

test('修改稿只需一级通过，直接回到待发布', () => {
  const db = setup();
  publishActivity(db, owner, { applicationId: 1 });
  startRevision(db, owner, { applicationId: 1, expectedVersion: ver(db) });
  submitRevisionPlan(db, owner, {
    applicationId: 1, expectedVersion: ver(db),
    body: { payload: { start_at: localIn(96), end_at: localIn(99), place: 'B301' } }
  });

  const reviewer = { id: 2, name: '一级审核老师' };
  const r = review(db, reviewer, { applicationId: 1, action: 'pass', expectedVersion: ver(db) });
  assert.equal(r.stage, 'approved');                 // 不再进入 office
  assert.equal(db.all("SELECT 1 FROM review_steps WHERE application_id = 1 AND stage = 'office' AND status = 'pending'").length, 0);
  db.close();
});

test('开始前 24 小时内不允许改时间或地点', () => {
  // 活动 10 小时后开始：已进入 24 小时窗口
  const db = setup({ start_at: localIn(10), end_at: localIn(13) });
  publishActivity(db, owner, { applicationId: 1 });
  startRevision(db, owner, { applicationId: 1, expectedVersion: ver(db) });
  assert.throws(
    () => submitRevisionPlan(db, owner, {
      applicationId: 1, expectedVersion: ver(db),
      body: { payload: { start_at: localIn(20), end_at: localIn(23), place: 'B301' } }
    }),
    /24 小时内不能修改时间或地点/
  );
  db.close();
});

test('首发申请仍然走两级审核（有活动行的才免学工）', () => {
  const db = setup();
  // 没有活动行：模拟首发一级通过（用新版本号，避开对 version 1 的唯一约束）
  db.run("INSERT INTO application_versions(id, application_id, version, payload, submitted_by, submitted_at) VALUES(2,1,2,?,1,?)",
    JSON.stringify(payload()), AT);
  db.run("INSERT INTO review_steps(application_id, stage, version_id, reviewer_id, status) VALUES(1,'first',2,2,'pending')");
  db.run("UPDATE applications SET current_stage = 'first' WHERE id = 1");
  const reviewer = { id: 2, name: '一级审核老师' };
  const r = review(db, reviewer, { applicationId: 1, action: 'pass', expectedVersion: ver(db) });
  assert.equal(r.stage, 'office');
  db.close();
});
