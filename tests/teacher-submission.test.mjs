import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../core/db.mjs';
import { ensureRules } from '../modules/rules-default.mjs';
import { submitApplication, review, startRevision, submitRevision } from '../modules/applications.mjs';
import { publishActivity, approvedVersion } from '../modules/publications.mjs';

function setup(role) {
  const db = openDb(':memory:'); ensureRules(db);
  const at = new Date().toISOString();
  for (const id of [1,2]) db.run('INSERT INTO users(id,student_no,name,password_hash,created_at) VALUES(?,?,?,?,?)', id, `2024000${id}`, `测试${id}`, 'x', at);
  db.run('INSERT INTO user_roles(user_id,role,granted_at) VALUES(1,?,?)', role, at);
  db.run("INSERT INTO user_roles(user_id,role,granted_at) VALUES(2,'office',?)", at);
  db.run("UPDATE users SET role_type = 'teacher' WHERE id = 2");
  const payload = { guide_teacher_id: 2, title: '教师劳动实践', contact_phone: '13800000000', background: '实践', content: '维护', process: '集合、劳动、签退', start_at: new Date(Date.now()+72*3600000).toISOString(), end_at: new Date(Date.now()+75*3600000).toISOString(), place: 'B205', participant_capacity: 10, posts: [{ name:'引导', duties:'引导', capacity:1, preset_minutes:180 }] };
  return { db, payload, actor:{id:1} };
}
for (const role of ['teacher','reviewer']) test(`${role} submits directly to office; cannot publish before approval`, () => {
  const {db,payload,actor} = setup(role);
  const r = submitApplication(db,actor,{title:payload.title,payload});
  assert.equal(r.stage,'office');
  assert.throws(()=>publishActivity(db,actor,{applicationId:r.applicationId}), e=>e.code==='NOT_APPROVED');
  review(db,{id:2},{applicationId:r.applicationId,action:'pass',expectedVersion:1});
  assert.ok(publishActivity(db,actor,{applicationId:r.applicationId}).activityId);
  db.close();
});
for (const role of ['office','admin']) test(`${role} exemption is audited; new revision publishes its exact version`, () => {
  const {db,payload,actor} = setup(role);
  const r = submitApplication(db,actor,{title:payload.title,payload});
  assert.equal(r.stage,'approved');
  assert.equal(db.one('SELECT COUNT(*) AS n FROM review_steps').n,0);
  assert.ok(publishActivity(db,actor,{applicationId:r.applicationId}).activityId);
  const app=db.one('SELECT * FROM applications WHERE id=?',r.applicationId);
  const rev=startRevision(db,actor,{applicationId:r.applicationId,expectedVersion:app.version});
  submitRevision(db,actor,{applicationId:r.applicationId,expectedVersion:rev.version,payload:{...payload,place:'B206'}});
  assert.equal(approvedVersion(db,r.applicationId).payload.place,'B206');
  assert.equal(publishActivity(db,actor,{applicationId:r.applicationId}).approvedVersion,2);
  db.close();
});
