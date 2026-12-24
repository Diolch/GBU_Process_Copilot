// 实时抢票报名测试
// 规则：学生自主报名，点击即录取；岗位/参与者互斥；工作人员最多两个岗位；满额直接拒绝。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../core/db.mjs';
import { ensureRules } from '../modules/rules-default.mjs';
import {
  applyWorker, applyParticipant, withdrawEnrollment, cancelEnrollment,
  postStats, activityStats, listMine
} from '../modules/recruitment.mjs';
import { myEnrollments as myEnrollmentsView } from '../modules/views.mjs';

const AT = '2026-12-11T00:00:00.000Z';
const HOUR = 3600_000;

function isoIn(hours) {
  return new Date(Date.now() + hours * HOUR).toISOString();
}

function setup({ participantCapacity = 3, post301Capacity = 2, post302Capacity = 1, status = 'published', startInHours = 72 } = {}) {
  const db = openDb(':memory:');
  ensureRules(db, AT);
  for (let i = 1; i <= 10; i += 1) {
    db.run('INSERT INTO users(id, student_no, name, password_hash, created_at) VALUES(?,?,?,?,?)',
      i, `202400${i}`, `同学${i}`, 'x', AT);
  }
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(1,'admin',?)", AT);
  db.run(
    "INSERT INTO applications(id, owner_id, title, current_stage, version, created_at, updated_at) VALUES(100,1,'测试活动','published',1,?,?)",
    AT, AT
  );
  db.run(
    `INSERT INTO activities(id, application_id, owner_id, title, place, place_key, start_at, end_at,
                            participant_capacity, status, version)
     VALUES(200,100,1,'实时抢票测试','B205','b205',?,?,?,?,1)`,
    isoIn(startInHours), isoIn(startInHours + 3), participantCapacity, status
  );
  db.run('INSERT INTO posts(id, activity_id, name, duties, capacity, preset_minutes) VALUES(301,200,\'引导\',\'引导与秩序\',?,180)', post301Capacity);
  db.run('INSERT INTO posts(id, activity_id, name, duties, capacity, preset_minutes) VALUES(302,200,\'搬运\',\'搬运与清点\',?,240)', post302Capacity);
  return db;
}

const s = (id) => ({ id, name: `同学${id}` });

function close(db) { db.close(); }

test('未发布活动不能抢票', () => {
  const db = setup({ status: 'closed' });
  assert.throws(() => applyWorker(db, s(2), { activityId: 200, postId: 301 }), /不能报名/);
  close(db);
});

test('工作人员点击岗位即录取并实时占用名额', () => {
  const db = setup({ post301Capacity: 2 });
  const r = applyWorker(db, s(2), { activityId: 200, postId: 301 });
  assert.equal(r.status, 'admitted');
  assert.equal(db.one('SELECT status FROM enrollments WHERE id = ?', r.enrollmentId).status, 'admitted');
  assert.deepEqual(postStats(db, 200, 301), {
    postId: 301, name: '引导', presetMinutes: 180, capacity: 2,
    admitted: 1, reserved: 0, remaining: 1
  });
  close(db);
});

test('同一工作人员最多两个岗位，第三次报名拒绝', () => {
  const db = setup({ post301Capacity: 2, post302Capacity: 2 });
  const first = applyWorker(db, s(2), { activityId: 200, postId: 301 });
  const second = applyWorker(db, s(2), { activityId: 200, postId: 302 });
  assert.equal(second.status, 'admitted');
  const row = db.one('SELECT admitted_post_id, second_admitted_post_id FROM enrollments WHERE id = ?', first.enrollmentId);
  assert.equal(row.admitted_post_id, 301);
  assert.equal(row.second_admitted_post_id, 302);
  assert.throws(() => applyWorker(db, s(2), { activityId: 200, postId: 301 }), /已经报名这个岗位/);
  assert.throws(() => applyWorker(db, s(2), { activityId: 200, postId: 302 }), /已经报名这个岗位/);
  close(db);
});

test('第三个不同岗位也被最多两个岗位规则拒绝', () => {
  const db = setup({ post301Capacity: 2, post302Capacity: 2 });
  db.run("INSERT INTO posts(id, activity_id, name, duties, capacity, preset_minutes) VALUES(303,200,'登记','登记',2,120)");
  applyWorker(db, s(2), { activityId: 200, postId: 301 });
  applyWorker(db, s(2), { activityId: 200, postId: 302 });
  assert.throws(() => applyWorker(db, s(2), { activityId: 200, postId: 303 }), /最多报名两个工作岗位/);
  close(db);
});

test('重复报名同一岗位拒绝且不增加占用', () => {
  const db = setup({ post301Capacity: 2 });
  applyWorker(db, s(2), { activityId: 200, postId: 301 });
  assert.throws(() => applyWorker(db, s(2), { activityId: 200, postId: 301 }), /已经报名这个岗位/);
  assert.equal(postStats(db, 200, 301).admitted, 1);
  close(db);
});

test('岗位满额后后来的学生不能报名', () => {
  const db = setup({ post301Capacity: 1 });
  applyWorker(db, s(2), { activityId: 200, postId: 301 });
  assert.throws(() => applyWorker(db, s(3), { activityId: 200, postId: 301 }), /名额已满/);
  assert.equal(postStats(db, 200, 301).remaining, 0);
  close(db);
});

test('参与者点击即录取，参与者满额直接拒绝不进候补', () => {
  const db = setup({ participantCapacity: 1 });
  const first = applyParticipant(db, s(2), { activityId: 200 });
  assert.equal(first.status, 'admitted');
  assert.throws(() => applyParticipant(db, s(3), { activityId: 200 }), /参与者名额已满/);
  assert.equal(db.one("SELECT COUNT(*) AS n FROM enrollments WHERE kind='participant' AND status='waitlisted'").n, 0);
  assert.equal(activityStats(db, 200).participantRemaining, 0);
  close(db);
});

test('工作人员和参与者在同一活动只能二选一', () => {
  const db = setup();
  applyParticipant(db, s(2), { activityId: 200 });
  assert.throws(() => applyWorker(db, s(2), { activityId: 200, postId: 301 }), /不能同时报名工作人员/);
  const worker = applyWorker(db, s(3), { activityId: 200, postId: 301 });
  assert.equal(worker.status, 'admitted');
  assert.throws(() => applyParticipant(db, s(3), { activityId: 200 }), /不能同时占参与者名额/);
  close(db);
});

test('报名岗位必须属于当前活动', () => {
  const db = setup();
  db.run("INSERT INTO applications(id, owner_id, title, current_stage, version, created_at, updated_at) VALUES(101,1,'其他活动','published',1,?,?)", AT, AT);
  db.run("INSERT INTO activities(id, application_id, owner_id, title, place, place_key, start_at, end_at, participant_capacity, status, version) VALUES(201,101,1,'其他活动','B301','b301',?,?,2,'published',1)", isoIn(72), isoIn(75));
  db.run("INSERT INTO posts(id, activity_id, name, duties, capacity, preset_minutes) VALUES(303,201,'其他岗位','登记',1,60)");
  assert.throws(() => applyWorker(db, s(2), { activityId: 200, postId: 303 }), /不属于本活动/);
  close(db);
});

test('我的报名返回两个实际岗位而不是历史第二志愿', () => {
  const db = setup({ post301Capacity: 2, post302Capacity: 2 });
  applyWorker(db, s(2), { activityId: 200, postId: 301 });
  applyWorker(db, s(2), { activityId: 200, postId: 302 });
  const mine = listMine(db, s(2));
  assert.equal(mine.length, 1);
  assert.equal(mine[0].status, 'admitted');
  assert.equal(mine[0].admittedPost.name, '引导');
  assert.equal(mine[0].secondAdmittedPost.name, '搬运');
  close(db);
});

test('我的报名标记签到窗口是否已开始（开放签到后才显示签到/签退状态）', () => {
  const db = setup();
  applyParticipant(db, s(2), { activityId: 200 });
  const before = myEnrollmentsView(db, s(2)).find((it) => it.activityId === 200);
  assert.equal(before.checkinStarted, false);
  // 活动开始后：签到窗口（默认开始前 20 分钟开放）已开始
  db.run('UPDATE activities SET start_at = ?, end_at = ? WHERE id = 200', isoIn(-1), isoIn(2));
  const during = myEnrollmentsView(db, s(2)).find((it) => it.activityId === 200);
  assert.equal(during.checkinStarted, true);
  close(db);
});

test('退出后岗位名额实时释放，其他学生可以抢到', () => {
  const db = setup({ post301Capacity: 1 });
  const first = applyWorker(db, s(2), { activityId: 200, postId: 301 });
  assert.equal(postStats(db, 200, 301).remaining, 0);
  withdrawEnrollment(db, s(2), { enrollmentId: first.enrollmentId });
  assert.equal(postStats(db, 200, 301).remaining, 1);
  const next = applyWorker(db, s(3), { activityId: 200, postId: 301 });
  assert.equal(next.status, 'admitted');
  close(db);
});

test('报名截止后不能抢票', () => {
  const db = setup({ startInHours: 1 });
  assert.throws(() => applyWorker(db, s(2), { activityId: 200, postId: 301 }), /截止/);
  close(db);
});

test('取消报名：截止前工作人员可取消，名额立即释放并按未报名处理、可重新报名', () => {
  const db = setup({ post301Capacity: 1 });
  const r = applyWorker(db, s(2), { activityId: 200, postId: 301 });
  assert.equal(postStats(db, 200, 301).remaining, 0);
  // 截止前「我的报名」给出可取消标记与截止时间
  const before = myEnrollmentsView(db, s(2)).find((it) => it.activityId === 200);
  assert.ok(before?.canCancel);
  assert.ok(before.cancelDeadlineText);

  const c = cancelEnrollment(db, s(2), { enrollmentId: r.enrollmentId });
  assert.equal(c.status, 'withdrawn');
  assert.equal(db.one('SELECT status FROM enrollments WHERE id = ?', r.enrollmentId).status, 'withdrawn');
  assert.equal(postStats(db, 200, 301).remaining, 1);
  // 按未报名处理：活动页/我的报名都不再显示为已报名
  assert.equal(myEnrollmentsView(db, s(2)).some((it) => it.activityId === 200), false);
  // 本人重新报名复用同一行，不会多出重复记录
  const again = applyWorker(db, s(2), { activityId: 200, postId: 301 });
  assert.equal(again.status, 'admitted');
  assert.equal(again.enrollmentId, r.enrollmentId);
  assert.equal(db.one('SELECT COUNT(*) AS n FROM enrollments WHERE activity_id = 200 AND student_id = 2').n, 1);
  close(db);
});

test('取消报名：参与者取消后释放名额，可重新报名为工作人员', () => {
  const db = setup({ participantCapacity: 1 });
  const p = applyParticipant(db, s(2), { activityId: 200 });
  assert.equal(activityStats(db, 200).participantRemaining, 0);
  cancelEnrollment(db, s(2), { enrollmentId: p.enrollmentId });
  assert.equal(activityStats(db, 200).participantRemaining, 1);
  assert.equal(db.one('SELECT status FROM enrollments WHERE id = ?', p.enrollmentId).status, 'withdrawn');
  const w = applyWorker(db, s(2), { activityId: 200, postId: 301 });
  assert.equal(w.status, 'admitted');
  close(db);
});

test('取消报名：只能取消自己的报名，已取消不能再取消', () => {
  const db = setup();
  const r = applyWorker(db, s(2), { activityId: 200, postId: 301 });
  assert.throws(() => cancelEnrollment(db, s(3), { enrollmentId: r.enrollmentId }), /只能取消自己的报名/);
  assert.throws(() => cancelEnrollment(db, { id: 1 }, { enrollmentId: 999999 }), /报名记录不存在/);
  cancelEnrollment(db, s(2), { enrollmentId: r.enrollmentId });
  assert.throws(() => cancelEnrollment(db, s(2), { enrollmentId: r.enrollmentId }), /已不处于有效状态/);
  close(db);
});

test('取消报名：截止后不能取消，截止前按工作人员/参与者各自的截止时间判定', () => {
  const db = setup({ startInHours: 6, participantCapacity: 2 });
  const w = applyWorker(db, s(2), { activityId: 200, postId: 301 });
  const p = applyParticipant(db, s(3), { activityId: 200 });
  // 工作人员提前 2 小时截止（仍开放）；参与者提前 8 小时截止（已过）
  db.run("UPDATE rules SET value = '2' WHERE key = 'enrollment.worker_close_hours_before_start'");
  db.run("UPDATE rules SET value = '8' WHERE key = 'enrollment.participant_close_hours_before_start'");
  assert.throws(() => cancelEnrollment(db, s(3), { enrollmentId: p.enrollmentId }),
    /参与者报名已于 .* 截止，不能再取消报名/);
  assert.equal(db.one('SELECT status FROM enrollments WHERE id = ?', p.enrollmentId).status, 'admitted');
  assert.equal(cancelEnrollment(db, s(2), { enrollmentId: w.enrollmentId }).status, 'withdrawn');
  close(db);

  const db2 = setup({ startInHours: 6, post301Capacity: 2 });
  const w2 = applyWorker(db2, s(2), { activityId: 200, postId: 301 });
  db2.run("UPDATE rules SET value = '8' WHERE key = 'enrollment.worker_close_hours_before_start'");
  assert.throws(() => cancelEnrollment(db2, s(2), { enrollmentId: w2.enrollmentId }),
    /工作人员报名已于 .* 截止，不能再取消报名/);
  assert.equal(db2.one('SELECT status FROM enrollments WHERE id = ?', w2.enrollmentId).status, 'admitted');
  const after = myEnrollmentsView(db2, s(2)).find((it) => it.activityId === 200);
  assert.equal(after?.canCancel, false);
  close(db2);
});

test('统计同时反映岗位剩余、参与者剩余和工作人员实际占用', () => {
  const db = setup({ participantCapacity: 2, post301Capacity: 2, post302Capacity: 2 });
  applyWorker(db, s(2), { activityId: 200, postId: 301 });
  applyWorker(db, s(2), { activityId: 200, postId: 302 });
  applyParticipant(db, s(3), { activityId: 200 });
  const stats = activityStats(db, 200);
  assert.equal(stats.workerSeats, 2);
  assert.equal(stats.workerApplied, 2);
  assert.equal(stats.participantRemaining, 1);
  assert.equal(stats.posts.find((p) => p.postId === 301).remaining, 1);
  assert.equal(stats.posts.find((p) => p.postId === 302).remaining, 1);
  close(db);
});
