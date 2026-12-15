// 报名与录取测试
// 重点是三件容易做错的事：名额口径、第一志愿优先、预览失效。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../core/db.mjs';
import { ensureRules } from '../modules/rules-default.mjs';
import {
  applyWorker, applyParticipant, updateVolunteers, setEligibility,
  generatePreview, confirmPreview, withdrawEnrollment,
  postStats, activityStats, listMine, listEnrollments
} from '../modules/recruitment.mjs';

const AT = '2026-12-11T00:00:00.000Z';
const HOUR = 3600_000;

function isoIn(hours) {
  return new Date(Date.now() + hours * HOUR).toISOString();
}

/**
 * 造一个已发布活动：
 *   岗位 301 引导，名额 2
 *   岗位 302 搬运，名额 1
 *   参与者名额 capacity
 */
function setup({ capacity = 3, startInHours = 72, status = 'published' } = {}) {
  const db = openDb(':memory:');
  ensureRules(db, AT);

  for (let i = 1; i <= 8; i += 1) {
    db.run('INSERT INTO users(id, student_no, name, password_hash, created_at) VALUES(?,?,?,?,?)',
      i, `2024000${i}`, `同学${i}`, 'x', AT);
  }
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(1,'admin',?)", AT);

  db.run(
    "INSERT INTO applications(id, owner_id, title, current_stage, version, created_at, updated_at) VALUES(100,1,'测试活动','published',1,?,?)",
    AT, AT
  );
  db.run(
    `INSERT INTO activities(id, application_id, owner_id, title, place, place_key, start_at, end_at,
                             participant_capacity, status, version)
     VALUES(200,100,1,'绿化养护','B205','b205',?,?,?,?,1)`,
    isoIn(startInHours), isoIn(startInHours + 3), capacity, status
  );
  db.run("INSERT INTO posts(id, activity_id, name, duties, capacity, preset_minutes) VALUES(301,200,'引导','引导与秩序',2,180)");
  db.run("INSERT INTO posts(id, activity_id, name, duties, capacity, preset_minutes) VALUES(302,200,'搬运','搬运与清点',1,240)");
  return db;
}

const owner = { id: 1, name: '负责人' };
const admin = { id: 1, name: '负责人' };
const s = (id) => ({ id, name: `同学${id}` });

test('活动未发布时不能报名', () => {
  const db = setup({ status: 'closed' });
  assert.throws(() => applyWorker(db, s(2), { activityId: 200, firstPostId: 301 }), /不能报名/);
  db.close();
});

test('第一志愿必选，第二志愿必须不同岗位', () => {
  const db = setup();
  assert.throws(() => applyWorker(db, s(2), { activityId: 200, firstPostId: null }), /第一志愿为必选/);
  assert.throws(() => applyWorker(db, s(2), { activityId: 200, firstPostId: 301, secondPostId: 301 }), /必须与第一志愿不同/);
  db.close();
});

test('志愿岗位必须属于本活动', () => {
  const db = setup();
  db.run("INSERT INTO applications(id, owner_id, title, current_stage, version, created_at, updated_at) VALUES(101,1,'别的活动','published',1,?,?)", AT, AT);
  db.run(`INSERT INTO activities(id, application_id, owner_id, title, place, place_key, start_at, end_at, participant_capacity, status, version)
          VALUES(201,101,1,'别的活动','B301','b301',?,?,5,'published',1)`, isoIn(72), isoIn(75));
  db.run("INSERT INTO posts(id, activity_id, name, duties, capacity, preset_minutes) VALUES(303,201,'别的岗位','x',1,60)");
  assert.throws(() => applyWorker(db, s(2), { activityId: 200, firstPostId: 303 }), /不属于本活动/);
  db.close();
});

test('同一活动只能有一份有效工作人员报名', () => {
  const db = setup();
  applyWorker(db, s(2), { activityId: 200, firstPostId: 301 });
  assert.throws(() => applyWorker(db, s(2), { activityId: 200, firstPostId: 302 }), /已经报名过/);
  db.close();
});

test('退出后可以重新报名，时间按重新提交计', () => {
  const db = setup();
  const a = applyWorker(db, s(2), { activityId: 200, firstPostId: 301 });
  withdrawEnrollment(db, s(2), { enrollmentId: a.enrollmentId });
  const b = applyWorker(db, s(2), { activityId: 200, firstPostId: 302 });
  assert.equal(b.status, 'pending');
  assert.ok(b.effectiveAt >= a.effectiveAt);
  db.close();
});

test('已录取参与者不能再报工作人员（互斥）', () => {
  const db = setup();
  applyParticipant(db, s(2), { activityId: 200 });
  assert.throws(() => applyWorker(db, s(2), { activityId: 200, firstPostId: 301 }), /不能同时报名工作人员/);
  db.close();
});

test('已录取工作人员不能再报参与者（互斥）', () => {
  const db = setup();
  const a = applyWorker(db, s(2), { activityId: 200, firstPostId: 301 });
  db.run("UPDATE enrollments SET status='admitted', admitted_post_id=301 WHERE id=?", a.enrollmentId);
  assert.throws(() => applyParticipant(db, s(2), { activityId: 200 }), /不能同时占参与者名额/);
  db.close();
});

test('参与者有名额即录取，满额进候补并排队', () => {
  const db = setup({ capacity: 1 });
  const first = applyParticipant(db, s(2), { activityId: 200 });
  assert.equal(first.status, 'admitted');
  const second = applyParticipant(db, s(3), { activityId: 200 });
  assert.equal(second.status, 'waitlisted');
  const third = applyParticipant(db, s(4), { activityId: 200 });
  assert.equal(third.status, 'waitlisted');
  assert.equal(db.one('SELECT queue_seq FROM enrollments WHERE id = ?', second.enrollmentId).queue_seq, 1);
  assert.equal(db.one('SELECT queue_seq FROM enrollments WHERE id = ?', third.enrollmentId).queue_seq, 2);
  db.close();
});

test('参与者录取后，本人的工作人员候补失去自动占位资格', () => {
  const db = setup({ capacity: 5 });
  applyWorker(db, s(2), { activityId: 200, firstPostId: 301 });
  applyParticipant(db, s(2), { activityId: 200 });
  const worker = db.one("SELECT * FROM enrollments WHERE student_id = 2 AND kind = 'worker'");
  assert.equal(worker.status, 'withdrawn');
  assert.ok(worker.eligibility_note.includes('参与者名额'));
  db.close();
});

test('参与者退出后按候补顺序自动递补并发消息', () => {
  const db = setup({ capacity: 1 });
  const a = applyParticipant(db, s(2), { activityId: 200 });
  const b = applyParticipant(db, s(3), { activityId: 200 });
  assert.equal(b.status, 'waitlisted');

  const res = withdrawEnrollment(db, s(2), { enrollmentId: a.enrollmentId });
  assert.equal(res.backfilled.studentId, 3);
  assert.equal(db.one('SELECT status FROM enrollments WHERE id = ?', b.enrollmentId).status, 'admitted');
  const msg = db.one('SELECT * FROM messages WHERE recipient_id = 3');
  assert.ok(msg.title.includes('递补'));
  db.close();
});

test('递补时跳过已占工作人员名额的候补者', () => {
  const db = setup({ capacity: 1 });
  const a = applyParticipant(db, s(2), { activityId: 200 });
  const b = applyParticipant(db, s(3), { activityId: 200 });   // 候补 1
  const c = applyParticipant(db, s(4), { activityId: 200 });   // 候补 2

  // 3 号后来成为工作人员并被录取
  db.run("INSERT INTO enrollments(activity_id, student_id, kind, status, admitted_post_id, submitted_at, effective_at) VALUES(200,3,'worker','admitted',302,?,?)", AT, AT);

  const res = withdrawEnrollment(db, s(2), { enrollmentId: a.enrollmentId });
  assert.equal(res.backfilled.studentId, 4, '应跳过 3 号');
  assert.equal(db.one('SELECT status FROM enrollments WHERE id = ?', b.enrollmentId).status, 'withdrawn');
  assert.ok(db.one('SELECT eligibility_note FROM enrollments WHERE id = ?', b.enrollmentId).eligibility_note.includes('跳过'));
  assert.equal(db.one('SELECT status FROM enrollments WHERE id = ?', c.enrollmentId).status, 'admitted');
  db.close();
});

// ── 两轮录取 ────────────────────────────────────────────────────────────

function enroll(db, id, first, second, at) {
  const r = applyWorker(db, s(id), { activityId: 200, firstPostId: first, secondPostId: second });
  // 固定有效时间，便于验证排序
  db.run('UPDATE enrollments SET effective_at = ? WHERE id = ?', at, r.enrollmentId);
  setEligibility(db, owner, { enrollmentId: r.enrollmentId, eligibility: 'ok', expectedVersion: 1 });
  return r.enrollmentId;
}

test('第一轮按第一志愿与有效时间录满', () => {
  const db = setup();
  enroll(db, 2, 301, null, '2026-12-10T01:00:00.000Z');
  enroll(db, 3, 301, null, '2026-12-10T02:00:00.000Z');
  enroll(db, 4, 301, null, '2026-12-10T03:00:00.000Z');   // 301 只有 2 个位

  const { snapshot } = generatePreview(db, owner, { activityId: 200 });
  const admitted = snapshot.assigned.filter((a) => a.postId === 301);
  assert.equal(admitted.length, 2);
  assert.deepEqual(admitted.map((a) => a.studentId), [2, 3], '按时间先到先得');
  assert.equal(snapshot.waitlisted.length, 1);
  db.close();
});

test('第二轮只补空位，且第一志愿优先于第二志愿', () => {
  const db = setup();
  // 2 号第一志愿 301（早），3 号第一志愿 301，4 号第一志愿 302 但 302 满
  enroll(db, 2, 301, null, '2026-12-10T01:00:00.000Z');
  enroll(db, 3, 302, 301, '2026-12-10T02:00:00.000Z');   // 第一志愿 302 空，先录 302
  enroll(db, 4, 302, null, '2026-12-10T03:00:00.000Z');  // 302 已满，无第二志愿
  enroll(db, 5, 301, null, '2026-12-10T04:00:00.000Z');  // 301 剩 1 个位

  const { snapshot } = generatePreview(db, owner, { activityId: 200 });
  const byStudent = Object.fromEntries(snapshot.assigned.map((a) => [a.studentId, a]));
  assert.equal(byStudent[2].postId, 301);
  assert.equal(byStudent[2].round, 1);
  assert.equal(byStudent[3].postId, 302);
  assert.equal(byStudent[3].round, 1);
  assert.equal(byStudent[5].postId, 301);
  assert.equal(byStudent[5].round, 1);
  assert.equal(byStudent[4], undefined, '302 已满且无第二志愿，进候补');
  assert.ok(snapshot.waitlisted.some((w) => w.studentId === 4));
  db.close();
});

test('第二志愿补空位：第一轮没录上的人进第二轮', () => {
  const db = setup();
  // 301 名额 2：2、3 号占满；4 号第一志愿 301 落选，第二志愿 302 有空
  enroll(db, 2, 301, null, '2026-12-10T01:00:00.000Z');
  enroll(db, 3, 301, null, '2026-12-10T02:00:00.000Z');
  enroll(db, 4, 301, 302, '2026-12-10T03:00:00.000Z');

  const { snapshot } = generatePreview(db, owner, { activityId: 200 });
  const four = snapshot.assigned.find((a) => a.studentId === 4);
  assert.equal(four.postId, 302);
  assert.equal(four.round, 2, '第二轮补位');
  db.close();
});

test('资格未核对者不进可公布名单，资格不符被排除并留原因', () => {
  const db = setup();
  const a = applyWorker(db, s(2), { activityId: 200, firstPostId: 301 });  // 不核对
  const b = applyWorker(db, s(3), { activityId: 200, firstPostId: 301 });
  setEligibility(db, owner, { enrollmentId: b.enrollmentId, eligibility: 'no', note: '未修过相关课程', expectedVersion: 1 });

  const { snapshot } = generatePreview(db, owner, { activityId: 200 });
  assert.equal(snapshot.assigned.length, 0);
  assert.ok(snapshot.excluded.some((x) => x.enrollmentId === a.enrollmentId && x.kind === 'unchecked'));
  assert.ok(snapshot.excluded.some((x) => x.enrollmentId === b.enrollmentId && x.kind === 'ineligible'));
  db.close();
});

test('生成预览不改变学生状态、不发消息、不占名额', () => {
  const db = setup();
  enroll(db, 2, 301, null, '2026-12-10T01:00:00.000Z');
  generatePreview(db, owner, { activityId: 200 });
  assert.equal(db.one("SELECT status FROM enrollments WHERE student_id = 2 AND kind='worker'").status, 'pending');
  assert.equal(db.one('SELECT COUNT(*) AS n FROM messages').n, 0);
  assert.equal(postStats(db, 200, 301).admitted, 0);
  db.close();
});

test('生成新预览会让旧预览失效', () => {
  const db = setup();
  enroll(db, 2, 301, null, '2026-12-10T01:00:00.000Z');
  const p1 = generatePreview(db, owner, { activityId: 200 });
  const p2 = generatePreview(db, owner, { activityId: 200 });
  assert.equal(db.one('SELECT status FROM allocation_previews WHERE id = ?', p1.previewId).status, 'superseded');
  assert.equal(db.one('SELECT status FROM allocation_previews WHERE id = ?', p2.previewId).status, 'active');
  assert.throws(() => confirmPreview(db, owner, { activityId: 200, previewId: p1.previewId }), /已被新预览取代/);
  db.close();
});

test('预览之后有人报名，确认时报失效', () => {
  const db = setup();
  enroll(db, 2, 301, null, '2026-12-10T01:00:00.000Z');
  const p = generatePreview(db, owner, { activityId: 200 });
  enroll(db, 3, 301, null, '2026-12-10T02:00:00.000Z');
  assert.throws(() => confirmPreview(db, owner, { activityId: 200, previewId: p.previewId }),
    /报名或资格有变化/);
  db.close();
});

test('确认公布：录取、候补、拒绝一次落库并发消息', () => {
  const db = setup();
  enroll(db, 2, 301, null, '2026-12-10T01:00:00.000Z');
  enroll(db, 3, 302, null, '2026-12-10T02:00:00.000Z');
  const p = generatePreview(db, owner, { activityId: 200 });
  // 让预览后的状态与生成时一致：先把 4 号的报名放在预览前
  const res = confirmPreview(db, owner, { activityId: 200, previewId: p.previewId });
  assert.equal(res.assignedCount, 2);
  assert.equal(db.one("SELECT status FROM enrollments WHERE student_id=2 AND kind='worker'").status, 'admitted');
  assert.equal(db.one("SELECT admit_round FROM enrollments WHERE student_id=3 AND kind='worker'").admit_round, 1);
  assert.equal(db.one("SELECT COUNT(*) AS n FROM messages WHERE category='enrollment'").n, 2);
  db.close();
});

test('重复确认同一预览返回原结果，不重复占位', () => {
  const db = setup();
  enroll(db, 2, 301, null, '2026-12-10T01:00:00.000Z');
  const p = generatePreview(db, owner, { activityId: 200 });
  confirmPreview(db, owner, { activityId: 200, previewId: p.previewId });
  const again = confirmPreview(db, owner, { activityId: 200, previewId: p.previewId });
  assert.equal(again.alreadyConfirmed, true);
  assert.equal(postStats(db, 200, 301).admitted, 1);
  assert.equal(db.one('SELECT COUNT(*) AS n FROM messages').n, 1);
  db.close();
});

test('名额口径：报名人数不计入已占名额', () => {
  const db = setup();
  enroll(db, 2, 301, null, '2026-12-10T01:00:00.000Z');
  enroll(db, 3, 301, null, '2026-12-10T02:00:00.000Z');
  const stats = activityStats(db, 200);
  const post = stats.posts.find((p) => p.postId === 301);
  assert.equal(post.admitted, 0);
  assert.equal(post.remaining, 2, '尚未录取时剩余仍是满的');
  assert.equal(stats.workerApplied, 2, '报名人数单独统计');
  db.close();
});

test('确认时容量不足则整批不生效', () => {
  const db = setup();
  enroll(db, 2, 302, null, '2026-12-10T01:00:00.000Z');
  const p = generatePreview(db, owner, { activityId: 200 });
  // 预览后有人被手工占掉 302 的唯一名额（模拟并发）
  db.run("INSERT INTO enrollments(activity_id, student_id, kind, status, admitted_post_id, submitted_at, effective_at) VALUES(200,7,'worker','admitted',302,?,?)", AT, AT);
  // 同时改变 digest 之外的容量事实：直接改岗位容量会改 digest，故此处改的是 enrollments → digest 已变
  assert.throws(() => confirmPreview(db, owner, { activityId: 200, previewId: p.previewId }),
    /报名或资格有变化|名额不足/);
  db.close();
});

test('非负责人不能生成或公布名单', () => {
  const db = setup();
  assert.throws(() => generatePreview(db, s(2), { activityId: 200 }), /只有活动负责人/);
  db.close();
});

test('负责人只能看自己活动的报名', () => {
  const db = setup();
  assert.throws(() => listEnrollments(db, s(2), 200), /只能查看本人负责活动/);
  db.close();
});

test('我的报名汇总身份、志愿与结果', () => {
  const db = setup();
  applyWorker(db, s(2), { activityId: 200, firstPostId: 301, secondPostId: 302, experience: '搬过器材' });
  const mine = listMine(db, s(2));
  assert.equal(mine.length, 1);
  assert.equal(mine[0].kind, 'worker');
  assert.equal(mine[0].firstPost.name, '引导');
  assert.equal(mine[0].secondPost.name, '搬运');
  assert.equal(mine[0].status, 'pending');
  db.close();
});

test('改志愿会更新有效时间（重新排序）', () => {
  const db = setup();
  const a = applyWorker(db, s(2), { activityId: 200, firstPostId: 301 });
  db.run("UPDATE enrollments SET effective_at = '2026-12-10T00:00:00.000Z' WHERE id = ?", a.enrollmentId);
  const r = updateVolunteers(db, s(2), {
    enrollmentId: a.enrollmentId, firstPostId: 302, expectedVersion: 1
  });
  assert.ok(r.effectiveAt > '2026-12-10T00:00:00.000Z', '改志愿后按新时间排队');
  db.close();
});

test('已进候补的报名不能改志愿', () => {
  const db = setup();
  const a = applyWorker(db, s(2), { activityId: 200, firstPostId: 301 });
  db.run("UPDATE enrollments SET status='waitlisted' WHERE id=?", a.enrollmentId);
  assert.throws(() => updateVolunteers(db, s(2), {
    enrollmentId: a.enrollmentId, firstPostId: 302, expectedVersion: 1
  }), /不能改志愿/);
  db.close();
});

test('资格不符必须写原因', () => {
  const db = setup();
  const a = applyWorker(db, s(2), { activityId: 200, firstPostId: 301 });
  assert.throws(() => setEligibility(db, owner, {
    enrollmentId: a.enrollmentId, eligibility: 'no', expectedVersion: 1
  }), /必须写明原因/);
  db.close();
});

test('报名截止后不能再报名', () => {
  // 截止时点：活动开始前 2 小时（博士 2026-12-14 下调）
  const db = setup({ startInHours: 1 });    // 距开始 1 小时 < 提前 2 小时
  assert.throws(() => applyWorker(db, s(2), { activityId: 200, firstPostId: 301 }), /截止/);
  db.close();
});

test('开始前 3 小时仍可报名（24 小时禁改时间地点，但不冻结报名）', () => {
  const db = setup({ startInHours: 3 });
  const r = applyWorker(db, s(2), { activityId: 200, firstPostId: 301 });
  assert.ok(r.enrollmentId);
  db.close();
});

// ── 工作人员空岗补齐（博士 2026-12-14：工作人员也由系统补齐） ──────────

/** 直接把某人做成某岗位的已录取/候补，绕开两轮算法，单测补齐逻辑本身。 */
function seat(db, studentId, { postId, status, queueSeq = null, first = postId, second = null }) {
  const r = db.run(
    `INSERT INTO enrollments(activity_id, student_id, kind, first_post_id, second_post_id,
                             eligibility, status, admitted_post_id, queue_seq, submitted_at, effective_at, version)
     VALUES(200,?,'worker',?,?,'ok',?,?,?,?,?,1)`,
    studentId, first, second, status, status === 'admitted' ? postId : null, queueSeq, AT, AT
  );
  return Number(r.lastInsertRowid);
}

test('工作人员退出后，同岗位候补按顺位自动补上', () => {
  const db = setup();
  const a = seat(db, 3, { postId: 301, status: 'admitted' });
  const b = seat(db, 4, { postId: 301, status: 'waitlisted', queueSeq: 2 });
  const c = seat(db, 5, { postId: 301, status: 'waitlisted', queueSeq: 1 });

  const res = withdrawEnrollment(db, s(3), { enrollmentId: a });
  assert.equal(res.backfilled.studentId, 5, '候补第 1 位先补');
  assert.equal(db.one('SELECT status FROM enrollments WHERE id = ?', c).status, 'admitted');
  assert.equal(db.one('SELECT admitted_post_id FROM enrollments WHERE id = ?', c).admitted_post_id, 301);
  assert.equal(db.one('SELECT admit_round FROM enrollments WHERE id = ?', c).admit_round, 0, '递补不算第几轮');
  assert.equal(db.one('SELECT queue_seq FROM enrollments WHERE id = ?', c).queue_seq, null);
  assert.equal(db.one('SELECT status FROM enrollments WHERE id = ?', b).status, 'waitlisted', '另一个人不受影响');
  const msg = db.one('SELECT * FROM messages WHERE recipient_id = 5');
  assert.ok(msg.title.includes('递补'));
  db.close();
});

test('补齐优先取第一志愿就是该岗位的人', () => {
  const db = setup();
  const a = seat(db, 3, { postId: 301, status: 'admitted' });
  const secondChoice = seat(db, 4, { postId: 301, status: 'waitlisted', queueSeq: 1, first: 302, second: 301 });
  const firstChoice = seat(db, 5, { postId: 301, status: 'waitlisted', queueSeq: 5 });

  const res = withdrawEnrollment(db, s(3), { enrollmentId: a });
  assert.equal(res.backfilled.studentId, 5, '第一志愿填报该岗位的人优先');
  assert.equal(db.one('SELECT status FROM enrollments WHERE id = ?', secondChoice).status, 'waitlisted');
  assert.equal(db.one('SELECT status FROM enrollments WHERE id = ?', firstChoice).status, 'admitted');
  db.close();
});

test('没有合格候补时空岗就空着，不硬塞人', () => {
  const db = setup();
  const a = seat(db, 3, { postId: 301, status: 'admitted' });
  const bad = seat(db, 4, { postId: 301, status: 'waitlisted', queueSeq: 1 });
  db.run("UPDATE enrollments SET eligibility = 'no' WHERE id = ?", bad);

  const res = withdrawEnrollment(db, s(3), { enrollmentId: a });
  assert.equal(res.backfilled, null);
  assert.equal(db.one('SELECT status FROM enrollments WHERE id = ?', bad).status, 'waitlisted');
  assert.equal(postStats(db, 200, 301).remaining, 2, '空出来的名额如实显示（该岗名额 2，已录 0）');
  db.close();
});

test('已占其他身份录取的人不会被补进工作人员岗位', () => {
  const db = setup();
  const a = seat(db, 3, { postId: 301, status: 'admitted' });
  const dup = seat(db, 4, { postId: 301, status: 'waitlisted', queueSeq: 1 });
  // 4 号已作为参与者被录取：一个人不能同时占两类名额
  db.run("INSERT INTO enrollments(activity_id, student_id, kind, status, submitted_at, effective_at) VALUES(200,4,'participant','admitted',?,?)", AT, AT);

  const res = withdrawEnrollment(db, s(3), { enrollmentId: a });
  assert.equal(res.backfilled, null, '已占参与者名额的人不该被补成工作人员');
  assert.equal(db.one('SELECT status FROM enrollments WHERE id = ?', dup).status, 'waitlisted');
  db.close();
});
