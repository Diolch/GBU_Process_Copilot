import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../core/db.mjs';
import { ensureRules } from '../modules/rules-default.mjs';
import { submitApplication, review, grantOwner } from '../modules/applications.mjs';

test('student receives owner only after final approval; granting is idempotent', () => {
  const db = openDb(':memory:');
  try {
    ensureRules(db);
    const at = new Date().toISOString();
    for (const id of [1, 2, 3]) db.run('INSERT INTO users(id,student_no,name,password_hash,created_at) VALUES(?,?,?,?,?)', id, `2024000${id}`, `测试${id}`, 'x', at);
    for (const [id, role] of [[1,'student'],[2,'reviewer'],[3,'office']]) db.run('INSERT INTO user_roles(user_id,role,granted_at) VALUES(?,?,?)', id, role, at);
    db.run("UPDATE users SET role_type='teacher' WHERE id IN (2,3)");
    const owners = () => db.one("SELECT COUNT(*) AS n FROM user_roles WHERE user_id=1 AND role='owner'").n;
    const r = submitApplication(db, {id:1}, {title:'角色授予回归', reviewerId:2, payload:{title:'角色授予回归',guide_teacher_id:2}});
    assert.equal(r.stage, 'first');
    assert.equal(owners(), 0);
    review(db, {id:2}, {applicationId:r.applicationId, action:'pass', expectedVersion:1});
    assert.equal(owners(), 0);
    const app = db.one('SELECT version FROM applications WHERE id=?', r.applicationId);
    review(db, {id:3}, {applicationId:r.applicationId, action:'pass', expectedVersion:app.version});
    assert.equal(owners(), 1);
    grantOwner(db, 1);
    assert.equal(owners(), 1);
  } finally { db.close(); }
});
