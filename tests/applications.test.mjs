// 申请与审批状态机测试
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../core/db.mjs';
import {
  submitApplication, review, resubmit, withdraw, restore, listMine, listPendingFor, currentVersion
} from '../modules/applications.mjs';

const AT = '2026-12-11T00:00:00.000Z';

function setup() {
  const db = openDb(':memory:');
  db.run("INSERT INTO users(id, student_no, name, password_hash, created_at) VALUES(1,'20240001','申请人','x',?)", AT);
  db.run("INSERT INTO users(id, student_no, name, password_hash, created_at) VALUES(2,'20240002','一级审核老师','x',?)", AT);
  db.run("INSERT INTO users(id, student_no, name, password_hash, created_at) VALUES(3,'20240003','学工老师','x',?)", AT);
  db.run("INSERT INTO users(id, student_no, name, password_hash, created_at) VALUES(4,'20240004','无关同学','x',?)", AT);
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(1,'student',?)", AT);
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(2,'reviewer',?)", AT);
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(3,'office',?)", AT);
  db.run("UPDATE users SET role_type = 'teacher' WHERE id IN (2,3)");
  return db;
}

const owner = { id: 1, name: '申请人' };
const reviewer = { id: 2, name: '一级审核老师' };
const office = { id: 3, name: '学工老师' };
const stranger = { id: 4, name: '无关同学' };
const payload = { guide_teacher_id: 2, title: '绿化养护', posts: [{ name: '现场引导', duties: '引导', capacity: 2, hours: 3 }] };

function submit(db, extra = {}) {
  return submitApplication(db, owner, {
    title: '绿化养护', payload, reviewerId: 2, ...extra
  });
}

test('提交创建申请、方案版本与第一关待办', () => {
  const db = setup();
  const r = submit(db);
  assert.equal(r.stage, 'first');
  assert.equal(r.version, 1);
  const step = db.one('SELECT * FROM review_steps WHERE application_id = ?', r.applicationId);
  assert.equal(step.stage, 'first');
  assert.equal(step.status, 'pending');
  assert.equal(step.reviewer_id, 2);
  db.close();
});

test('不能把自己设为审核人', () => {
  const db = setup();
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(1,'reviewer',?)", AT);
  assert.throws(() => submit(db, { reviewerId: 1 }), /不能选择自己/);
  db.close();
});

test('没有审核权限的人不能被选为审核人', () => {
  const db = setup();
  assert.throws(() => submit(db, { reviewerId: 4 }), /不具备一级审核权限/);
  db.close();
});

test('同一请求键重复提交只产生一份申请', () => {
  const db = setup();
  const a = submit(db, { requestKey: 'req-001' });
  const b = submit(db, { requestKey: 'req-001' });
  assert.equal(a.applicationId, b.applicationId);
  assert.equal(db.one('SELECT COUNT(*) AS n FROM applications').n, 1);
  db.close();
});

test('一级通过后进入学工审核', () => {
  const db = setup();
  const { applicationId, version } = submit(db);
  const r = review(db, reviewer, { applicationId, action: 'pass', expectedVersion: version });
  assert.equal(r.stage, 'office');
  const steps = db.all('SELECT stage, status FROM review_steps WHERE application_id = ? ORDER BY id', applicationId);
  assert.deepEqual(steps.map((s) => `${s.stage}:${s.status}`), ['first:passed', 'office:pending']);
  db.close();
});

test('学工通过后进入待发布', () => {
  const db = setup();
  const a = submit(db);
  const afterFirst = review(db, reviewer, { applicationId: a.applicationId, action: 'pass', expectedVersion: 1 });
  const afterOffice = review(db, office, { applicationId: a.applicationId, action: 'pass', expectedVersion: afterFirst.version });
  assert.equal(afterOffice.stage, 'approved');
  db.close();
});

test('打回必须写原因', () => {
  const db = setup();
  const a = submit(db);
  assert.throws(
    () => review(db, reviewer, { applicationId: a.applicationId, action: 'return', reason: '   ', expectedVersion: 1 }),
    /必须填写原因/
  );
  db.close();
});

test('一级打回后重提回到第一关', () => {
  const db = setup();
  const a = submit(db);
  review(db, reviewer, { applicationId: a.applicationId, action: 'return', reason: '流程不完整', expectedVersion: 1 });
  const app = db.one('SELECT current_stage FROM applications WHERE id = ?', a.applicationId);
  assert.equal(app.current_stage, 'returned_first');

  const re = resubmit(db, owner, { applicationId: a.applicationId, payload, expectedVersion: 2 });
  assert.equal(re.stage, 'first');
  assert.equal(re.version, 2);
  const step = db.one("SELECT reviewer_id FROM review_steps WHERE application_id = ? AND status='pending'", a.applicationId);
  assert.equal(step.reviewer_id, 2, '重提仍由原一级审核人处理');
  db.close();
});

test('学工打回后重提回到学工关，一级通过记录保留', () => {
  const db = setup();
  const a = submit(db);
  const s1 = review(db, reviewer, { applicationId: a.applicationId, action: 'pass', expectedVersion: 1 });
  review(db, office, { applicationId: a.applicationId, action: 'return', reason: '缺少安全预案', expectedVersion: s1.version });

  const app = db.one('SELECT current_stage FROM applications WHERE id = ?', a.applicationId);
  assert.equal(app.current_stage, 'returned_office');

  const re = resubmit(db, owner, { applicationId: a.applicationId, payload, expectedVersion: 3 });
  assert.equal(re.stage, 'office', '重提不得退回一级，只能回被打回的那一关');

  const firstSteps = db.all("SELECT status FROM review_steps WHERE application_id = ? AND stage='first'", a.applicationId);
  assert.equal(firstSteps[0].status, 'passed', '一级此前的通过结果必须保留');
  db.close();
});

test('终止后不能再审核，也不能发布', () => {
  const db = setup();
  const a = submit(db);
  review(db, reviewer, { applicationId: a.applicationId, action: 'terminate', reason: '方案不符合要求', expectedVersion: 1 });
  assert.equal(db.one('SELECT current_stage FROM applications WHERE id = ?', a.applicationId).current_stage, 'terminated');
  assert.throws(
    () => review(db, office, { applicationId: a.applicationId, action: 'pass', expectedVersion: 2 }),
    /不在审核环节/
  );
  db.close();
});

test('一级审核人也能终止', () => {
  const db = setup();
  const a = submit(db);
  review(db, reviewer, { applicationId: a.applicationId, action: 'terminate', reason: '主题与适用范围不符', expectedVersion: 1 });
  const actions = db.all("SELECT action, reason FROM review_actions WHERE actor_id = 2");
  assert.equal(actions[0].action, 'terminate');
  assert.ok(actions[0].reason.length > 0, '终止原因必须留存');
  db.close();
});

test('非分配的审核人不能处理该关', () => {
  const db = setup();
  db.run("INSERT INTO users(id, student_no, name, password_hash, created_at) VALUES(5,'20240005','另一位审核','x',?)", AT);
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(5,'reviewer',?)", AT);
  const a = submit(db);
  assert.throws(
    () => review(db, { id: 5, name: '另一位审核' }, { applicationId: a.applicationId, action: 'pass', expectedVersion: 1 }),
    /不是分配给你的审核任务/
  );
  db.close();
});

test('没有学工角色的人不能处理学工关', () => {
  const db = setup();
  const a = submit(db);
  const s1 = review(db, reviewer, { applicationId: a.applicationId, action: 'pass', expectedVersion: 1 });
  assert.throws(
    () => review(db, stranger, { applicationId: a.applicationId, action: 'pass', expectedVersion: s1.version }),
    /不能处理学工审核/
  );
  db.close();
});

test('撤销：全部通过前可撤，通过后不可撤', () => {
  const db = setup();
  const a = submit(db);
  const w = withdraw(db, owner, { applicationId: a.applicationId, reason: '时间冲突', expectedVersion: 1 });
  assert.equal(w.stage, 'withdrawn');

  const b = submit(db);
  const s1 = review(db, reviewer, { applicationId: b.applicationId, action: 'pass', expectedVersion: 1 });
  const s2 = review(db, office, { applicationId: b.applicationId, action: 'pass', expectedVersion: s1.version });
  assert.equal(s2.stage, 'approved');
  assert.throws(
    () => withdraw(db, owner, { applicationId: b.applicationId, reason: '不办了', expectedVersion: s2.version }),
    /已通过或已结束的申请不能撤销/
  );
  db.close();
});

test('别人不能撤销我的申请', () => {
  const db = setup();
  const a = submit(db);
  assert.throws(
    () => withdraw(db, stranger, { applicationId: a.applicationId, expectedVersion: 1 }),
    /只能操作自己的申请/
  );
  db.close();
});

test('乐观锁：旧版本号的操作被拒绝', () => {
  const db = setup();
  const a = submit(db);
  review(db, reviewer, { applicationId: a.applicationId, action: 'pass', expectedVersion: 1 });
  assert.throws(
    () => review(db, office, { applicationId: a.applicationId, action: 'pass', expectedVersion: 1 }),
    /已被他人更新/
  );
  db.close();
});

test('待办列表：审核人只看到自己的，学工看到学工关', () => {
  const db = setup();
  const a = submit(db);
  assert.equal(listPendingFor(db, reviewer).length, 1);
  assert.equal(listPendingFor(db, office).length, 0, '一级未通过前学工看不到');

  const s1 = review(db, reviewer, { applicationId: a.applicationId, action: 'pass', expectedVersion: 1 });
  assert.equal(listPendingFor(db, reviewer).length, 0);
  assert.equal(listPendingFor(db, office).length, 1);
  db.close();
});

test('我的申请列表可按更新时间排列，含版本数', () => {
  const db = setup();
  const a = submit(db);
  review(db, reviewer, { applicationId: a.applicationId, action: 'return', reason: '补充流程', expectedVersion: 1 });
  resubmit(db, owner, { applicationId: a.applicationId, payload, expectedVersion: 2 });
  const list = listMine(db, owner);
  assert.equal(list.length, 1);
  assert.equal(list[0].version_count, 2);
  assert.equal(list[0].current_stage, 'first');
  db.close();
});

test('当前方案取最新版本', () => {
  const db = setup();
  const a = submit(db);
  review(db, reviewer, { applicationId: a.applicationId, action: 'return', reason: 'x', expectedVersion: 1 });
  resubmit(db, owner, { applicationId: a.applicationId, payload: { ...payload, title: '改过' }, expectedVersion: 2 });
  const cur = currentVersion(db, a.applicationId);
  assert.equal(cur.version, 2);
  assert.equal(cur.payload.title, '改过');
  db.close();
});

// ── 撤回可恢复（博士 2026-12-14） ─────────────────────────────────────

test('撤回后恢复到原关卡，待办重新打开', () => {
  const db = setup();
  const a = submit(db);
  withdraw(db, owner, { applicationId: a.applicationId, expectedVersion: 1 });
  const back = restore(db, owner, { applicationId: a.applicationId, expectedVersion: 2 });
  assert.equal(back.stage, 'first');
  assert.equal(back.stepReopened, true);
  const step = db.one('SELECT status FROM review_steps WHERE application_id = ?', a.applicationId);
  assert.equal(step.status, 'pending');
  // 审核员重新看得到
  assert.equal(listPendingFor(db, reviewer).length, 1);
  db.close();
});

test('学工关撤回后恢复到学工关，不退回一级', () => {
  const db = setup();
  const a = submit(db);
  const p1 = review(db, reviewer, { applicationId: a.applicationId, action: 'pass', expectedVersion: 1 });
  assert.equal(p1.stage, 'office');
  withdraw(db, owner, { applicationId: a.applicationId, expectedVersion: p1.version });
  const back = restore(db, owner, { applicationId: a.applicationId, expectedVersion: p1.version + 1 });
  assert.equal(back.stage, 'office');
  assert.equal(listPendingFor(db, office).length, 1);
  assert.equal(listPendingFor(db, reviewer).length, 0);
  db.close();
});

test('未撤回的申请不能恢复；终止不可恢复', () => {
  const db = setup();
  const a = submit(db);
  assert.throws(() => restore(db, owner, { applicationId: a.applicationId, expectedVersion: 1 }), /只有已撤回/);

  const b = submit(db);
  const t = review(db, reviewer, {
    applicationId: b.applicationId, action: 'terminate', reason: '不符合要求', expectedVersion: 1
  });
  assert.equal(t.stage, 'terminated');
  assert.throws(
    () => restore(db, owner, { applicationId: b.applicationId, expectedVersion: t.version }),
    /只有已撤回/
  );
  db.close();
});

test('别人不能恢复我的申请', () => {
  const db = setup();
  const a = submit(db);
  withdraw(db, owner, { applicationId: a.applicationId, expectedVersion: 1 });
  assert.throws(
    () => restore(db, stranger, { applicationId: a.applicationId, expectedVersion: 2 }),
    /只能操作自己的申请/
  );
  db.close();
});
