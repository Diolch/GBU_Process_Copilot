// 调剂邀请测试
// 重点：预留是否真占住名额、学生的同意是否真必要、失效后预留是否真释放。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../core/db.mjs';
import { ensureRules } from '../modules/rules-default.mjs';
import {
  sendInvitation, respondInvitation, revokeInvitation, expireInvitations,
  listForStudent, listForActivity, postStartAt
} from '../modules/invitations.mjs';
import { postStats } from '../modules/recruitment.mjs';
import { setActivityStatus } from '../modules/publications.mjs';

const AT = '2026-12-11T00:00:00.000Z';
const HOUR = 3600_000;

function isoIn(hours) {
  return new Date(Date.now() + hours * HOUR).toISOString();
}

function localIn(hours) {
  const d = new Date(Date.now() + hours * HOUR + 8 * HOUR);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

/** 活动 200：岗位 301 名额 2、302 名额 1；学生 2/3/4 为工作人员候补。 */
function setup({ postCapacity = 2, withWorkStart = false } = {}) {
  const db = openDb(':memory:');
  ensureRules(db, AT);

  for (let i = 1; i <= 6; i += 1) {
    db.run('INSERT INTO users(id, student_no, name, password_hash, created_at) VALUES(?,?,?,?,?)',
      i, `2024000${i}`, `同学${i}`, 'x', AT);
  }
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(1,'admin',?)", AT);

  db.run("INSERT INTO applications(id, owner_id, title, current_stage, version, created_at, updated_at) VALUES(100,1,'绿化养护','published',1,?,?)", AT, AT);
  db.run(
    `INSERT INTO activities(id, application_id, owner_id, title, place, place_key, start_at, end_at,
                             participant_capacity, status, version)
     VALUES(200,100,1,'绿化养护','B205','b205',?,?,10,'published',1)`,
    isoIn(72), isoIn(75)
  );
  db.run(
    'INSERT INTO posts(id, activity_id, name, duties, requirements, capacity, preset_minutes, work_start, work_end) VALUES(301,200,?,?,?,?,180,?,?)',
    '现场引导', '引导参与者、维持秩序', '不限', postCapacity,
    withWorkStart ? '09:00' : null, withWorkStart ? '12:00' : null
  );
  db.run("INSERT INTO posts(id, activity_id, name, duties, capacity, preset_minutes) VALUES(302,200,'物资搬运','搬运与清点',1,240)");

  for (const id of [2, 3, 4]) {
    db.run(
      "INSERT INTO enrollments(activity_id, student_id, kind, first_post_id, status, submitted_at, effective_at) VALUES(200,?, 'worker', 301, 'waitlisted', ?, ?)",
      id, AT, AT
    );
  }
  return db;
}

const owner = { id: 1, name: '负责人' };
const s = (id) => ({ id, name: `同学${id}` });

function enrollmentOf(db, studentId) {
  return db.one("SELECT * FROM enrollments WHERE activity_id = 200 AND student_id = ? AND kind = 'worker'", studentId);
}

test('只能对未录取的工作人员候补发邀请', () => {
  const db = setup();
  db.run("UPDATE enrollments SET status = 'admitted', admitted_post_id = 302 WHERE student_id = 2");
  assert.throws(() => sendInvitation(db, owner, {
    enrollmentId: enrollmentOf(db, 2).id, postId: 301, deadline: localIn(24)
  }), /尚未录取的候补/);
  db.close();
});

test('参与者报名不走调剂', () => {
  const db = setup();
  db.run("INSERT INTO enrollments(activity_id, student_id, kind, status, submitted_at, effective_at) VALUES(200,5,'participant','waitlisted',?,?)", AT, AT);
  const e = db.one("SELECT * FROM enrollments WHERE student_id = 5");
  assert.throws(() => sendInvitation(db, owner, { enrollmentId: e.id, postId: 301, deadline: localIn(24) }),
    /只针对工作人员/);
  db.close();
});

test('截止时间必填，且必须晚于当前时刻', () => {
  const db = setup();
  const e = enrollmentOf(db, 2);
  assert.throws(() => sendInvitation(db, owner, { enrollmentId: e.id, postId: 301 }), /截止时间/);
  assert.throws(() => sendInvitation(db, owner, {
    enrollmentId: e.id, postId: 301, deadline: localIn(-1)
  }), /必须晚于当前时刻/);
  db.close();
});

test('截止时间不得晚于岗位工作开始', () => {
  const db = setup({ withWorkStart: true });
  const act = db.one('SELECT * FROM activities WHERE id = 200');
  const post = db.one('SELECT * FROM posts WHERE id = 301');
  const startMs = postStartAt(db, act, post);
  // 活动在 72 小时后，岗位 09:00 开始；给一个晚于它的截止时间（活动开始后 1 小时）
  const tooLate = new Date(startMs + HOUR).toISOString();
  assert.throws(() => sendInvitation(db, owner, {
    enrollmentId: enrollmentOf(db, 2).id, postId: 301, deadline: tooLate
  }), /不能晚于该岗位工作开始/);
  db.close();
});

test('名额已满时不能发邀请', () => {
  const db = setup({ postCapacity: 1 });
  db.run("INSERT INTO enrollments(activity_id, student_id, kind, status, admitted_post_id, submitted_at, effective_at) VALUES(200,6,'worker','admitted',301,?,?)", AT, AT);
  assert.throws(() => sendInvitation(db, owner, {
    enrollmentId: enrollmentOf(db, 2).id, postId: 301, deadline: localIn(24)
  }), /已无名额可预留/);
  db.close();
});

test('邀请期间预留一个名额，计入容量占用', () => {
  const db = setup({ postCapacity: 1 });
  const before = postStats(db, 200, 301);
  assert.equal(before.remaining, 1);

  sendInvitation(db, owner, { enrollmentId: enrollmentOf(db, 2).id, postId: 301, deadline: localIn(24) });

  const after = postStats(db, 200, 301);
  assert.equal(after.reserved, 1);
  assert.equal(after.remaining, 0, '预留必须真正占住名额');
  assert.equal(after.admitted, 0, '但尚未录取');
  db.close();
});

test('已有待确认调剂时不能重发，必须先撤销', () => {
  const db = setup();
  const e = enrollmentOf(db, 2);
  sendInvitation(db, owner, { enrollmentId: e.id, postId: 301, deadline: localIn(24) });
  assert.throws(() => sendInvitation(db, owner, { enrollmentId: e.id, postId: 302, deadline: localIn(24) }),
    /已有一份待确认的调剂/);
  db.close();
});

test('学生接受：转为录取，预留释放，并收到消息', () => {
  const db = setup({ postCapacity: 1 });
  const e = enrollmentOf(db, 2);
  const inv = sendInvitation(db, owner, { enrollmentId: e.id, postId: 301, deadline: localIn(24) });

  const res = respondInvitation(db, s(2), { invitationId: inv.invitationId, accept: true });
  assert.equal(res.status, 'accepted');
  assert.equal(db.one('SELECT status FROM enrollments WHERE id = ?', e.id).status, 'admitted');
  assert.equal(db.one('SELECT admitted_post_id FROM enrollments WHERE id = ?', e.id).admitted_post_id, 301);

  const stats = postStats(db, 200, 301);
  assert.equal(stats.admitted, 1);
  assert.equal(stats.reserved, 0, '预留必须转成录取而不是并存');
  db.close();
});

test('学生拒绝：不录取，回到原候补，预留释放', () => {
  const db = setup({ postCapacity: 1 });
  const e = enrollmentOf(db, 2);
  const inv = sendInvitation(db, owner, { enrollmentId: e.id, postId: 301, deadline: localIn(24) });

  respondInvitation(db, s(2), { invitationId: inv.invitationId, accept: false });
  assert.equal(db.one('SELECT status FROM enrollments WHERE id = ?', e.id).status, 'waitlisted');
  assert.equal(postStats(db, 200, 301).remaining, 1);
  db.close();
});

test('未回应的邀请到期后失效并释放预留，不默认接受', () => {
  const db = setup({ postCapacity: 1 });
  const e = enrollmentOf(db, 2);
  const inv = sendInvitation(db, owner, { enrollmentId: e.id, postId: 301, deadline: localIn(24) });

  // 手工把截止时间推到过去，模拟时间流逝
  db.run('UPDATE invitations SET deadline = ? WHERE id = ?', new Date(Date.now() - HOUR).toISOString(), inv.invitationId);
  const n = expireInvitations(db, 200);
  assert.equal(n, 1);
  assert.equal(db.one('SELECT status FROM invitations WHERE id = ?', inv.invitationId).status, 'expired');
  assert.equal(db.one('SELECT status FROM enrollments WHERE id = ?', e.id).status, 'waitlisted');
  assert.equal(postStats(db, 200, 301).remaining, 1);
  db.close();
});

test('已占参与者名额时接受邀请：邀请失效，不双录', () => {
  const db = setup();
  const e = enrollmentOf(db, 3);
  const inv = sendInvitation(db, owner, { enrollmentId: e.id, postId: 301, deadline: localIn(24) });
  db.run("INSERT INTO enrollments(activity_id, student_id, kind, status, submitted_at, effective_at) VALUES(200,3,'participant','admitted',?,?)", AT, AT);

  const res = respondInvitation(db, s(3), { invitationId: inv.invitationId, accept: true });
  assert.equal(res.accepted, false);
  assert.equal(res.reason, 'seat_conflict');
  assert.equal(db.one('SELECT status FROM invitations WHERE id = ?', inv.invitationId).status, 'revoked');
  assert.equal(db.one("SELECT status FROM enrollments WHERE student_id = 3 AND kind = 'worker'").status, 'waitlisted');
  assert.equal(db.one("SELECT status FROM enrollments WHERE student_id = 3 AND kind = 'participant'").status, 'admitted',
    '原身份不被系统自动取消');
  db.close();
});

test('只能答复发给自己的调剂', () => {
  const db = setup();
  const inv = sendInvitation(db, owner, { enrollmentId: enrollmentOf(db, 2).id, postId: 301, deadline: localIn(24) });
  assert.throws(() => respondInvitation(db, s(3), { invitationId: inv.invitationId, accept: true }),
    /只能答复发给自己的调剂/);
  db.close();
});

test('重复答复同一结果返回原结果，不重复占位', () => {
  const db = setup();
  const e = enrollmentOf(db, 2);
  const inv = sendInvitation(db, owner, { enrollmentId: e.id, postId: 301, deadline: localIn(24) });
  respondInvitation(db, s(2), { invitationId: inv.invitationId, accept: true });
  const again = respondInvitation(db, s(2), { invitationId: inv.invitationId, accept: true });
  assert.equal(again.alreadyHandled, true);
  assert.equal(postStats(db, 200, 301).admitted, 1);
  db.close();
});

test('撤销邀请：释放预留、通知学生，学生仍在候补', () => {
  const db = setup({ postCapacity: 1 });
  const e = enrollmentOf(db, 2);
  const inv = sendInvitation(db, owner, { enrollmentId: e.id, postId: 301, deadline: localIn(24) });
  assert.throws(() => revokeInvitation(db, owner, { invitationId: inv.invitationId }), /必须填写原因/);

  revokeInvitation(db, owner, { invitationId: inv.invitationId, reason: '岗位调整' });
  assert.equal(db.one('SELECT status FROM enrollments WHERE id = ?', e.id).status, 'waitlisted');
  assert.equal(postStats(db, 200, 301).remaining, 1);
  const msg = db.one("SELECT * FROM messages WHERE recipient_id = 2 AND event_key LIKE 'invite.revoked%'");
  assert.ok(msg.body.includes('岗位调整'));
  db.close();
});

test('非负责人不能发邀请或撤销', () => {
  const db = setup();
  assert.throws(() => sendInvitation(db, s(2), {
    enrollmentId: enrollmentOf(db, 2).id, postId: 301, deadline: localIn(24)
  }), /只有活动负责人/);
  db.close();
});

test('学生端的邀请包含岗位职责、能力要求、工作时段与期限', () => {
  const db = setup({ withWorkStart: true });
  sendInvitation(db, owner, { enrollmentId: enrollmentOf(db, 2).id, postId: 301, deadline: localIn(24) });
  const list = listForStudent(db, s(2));
  assert.equal(list.length, 1);
  assert.equal(list[0].postName, '现场引导');
  assert.equal(list[0].duties, '引导参与者、维持秩序');
  assert.equal(list[0].requirements, '不限');
  assert.equal(list[0].workStart, '09:00');
  assert.ok(list[0].deadlineText);
  db.close();
});

test('负责人管理区列出邀请状态与学生信息', () => {
  const db = setup();
  sendInvitation(db, owner, { enrollmentId: enrollmentOf(db, 2).id, postId: 301, deadline: localIn(24) });
  const list = listForActivity(db, owner, 200);
  assert.equal(list.length, 1);
  assert.equal(list[0].status, 'pending');
  assert.equal(list[0].studentName, '同学2');
  db.close();
});

test('活动取消后邀请一并失效', () => {
  const db = setup({ postCapacity: 1 });
  const e = enrollmentOf(db, 2);
  const inv = sendInvitation(db, owner, { enrollmentId: e.id, postId: 301, deadline: localIn(24) });
  setActivityStatus(db, owner, { activityId: 200, status: 'cancelled', reason: '场地被征用', expectedVersion: 1 });
  assert.equal(db.one('SELECT status FROM invitations WHERE id = ?', inv.invitationId).status, 'expired');
  db.close();
});
