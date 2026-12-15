// 站内消息的读取侧
//
// 重点验三件事：
//   1. 只能看到自己的消息（消息里有录取结果与联系方式，越权等于泄露名单）；
//   2. 同一事件不重复出现在收件箱（去重在投递层，这里确认真的不重复）；
//   3. 标已读不会顺手把别人的标掉。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../core/db.mjs';
import { ensureRules } from '../modules/rules-default.mjs';
import { notifyUser } from '../core/notify.mjs';
import { listInbox, unreadCount, markRead, readOne, categoryText } from '../modules/messages.mjs';

const AT = '2026-12-11T00:00:00.000Z';

function setup() {
  const db = openDb(':memory:');
  ensureRules(db, AT);
  db.run("INSERT INTO users(id, student_no, name, password_hash, created_at) VALUES(1,'20240001','学生甲','x',?)", AT);
  db.run("INSERT INTO users(id, student_no, name, password_hash, created_at) VALUES(2,'20240002','学生乙','x',?)", AT);
  return { db, a: { id: 1 }, b: { id: 2 } };
}

test('发出的消息能读到，类别显示成中文', () => {
  const { db, a } = setup();
  notifyUser(db, 1, { category: 'enrollment', eventKey: 'adm:200', title: '你被录取了', body: '搬运岗', link: '/activities/200' });
  const items = listInbox(db, a);
  assert.equal(items.length, 1);
  assert.equal(items[0].title, '你被录取了');
  assert.equal(items[0].categoryText, '报名与录取');
  assert.equal(items[0].read, false);
  assert.ok(items[0].createdAtText, '要给出按学校时区格式化过的时间');
  assert.equal(categoryText('unknown_key'), '通知', '未知类别不显示内部键名');
});

test('同一事件不会在收件箱里重复两次', () => {
  const { db, a } = setup();
  const payload = { category: 'activity', eventKey: 'moved:200:v2', title: '活动地点变更' };
  assert.equal(notifyUser(db, 1, payload), 1);
  assert.equal(notifyUser(db, 1, payload), 0, '第二次投递应被唯一键挡下');
  assert.equal(listInbox(db, a).length, 1);
});

test('只能看到自己的消息', () => {
  const { db, a, b } = setup();
  notifyUser(db, 1, { category: 'enrollment', eventKey: 'x1', title: '给甲的' });
  notifyUser(db, 2, { category: 'enrollment', eventKey: 'x2', title: '给乙的' });
  assert.deepEqual(listInbox(db, a).map((m) => m.title), ['给甲的']);
  assert.deepEqual(listInbox(db, b).map((m) => m.title), ['给乙的']);
});

test('未读数与自己相关，标已读后归零', () => {
  const { db, a, b } = setup();
  notifyUser(db, 1, { category: 'enrollment', eventKey: 'x1', title: '一' });
  notifyUser(db, 1, { category: 'enrollment', eventKey: 'x2', title: '二' });
  assert.equal(unreadCount(db, a), 2);
  assert.equal(unreadCount(db, b), 0);

  const r = markRead(db, a, {});
  assert.equal(r.marked, 2);
  assert.equal(r.unread, 0);
  assert.equal(unreadCount(db, a), 0);
});

test('只标记指定的几条，其余仍为未读', () => {
  const { db, a } = setup();
  notifyUser(db, 1, { category: 'enrollment', eventKey: 'x1', title: '一' });
  notifyUser(db, 1, { category: 'enrollment', eventKey: 'x2', title: '二' });
  const first = listInbox(db, a).find((m) => m.title === '一');
  const r = markRead(db, a, { ids: [first.id] });
  assert.equal(r.marked, 1);
  assert.equal(r.unread, 1);
  assert.equal(listInbox(db, a, { onlyUnread: true }).length, 1);
});

test('拿别人的消息 id 去标已读，改不动（不报错但也不生效）', () => {
  const { db, a, b } = setup();
  notifyUser(db, 2, { category: 'enrollment', eventKey: 'x1', title: '给乙的' });
  const other = listInbox(db, b)[0];
  const r = markRead(db, a, { ids: [other.id] });
  assert.equal(r.marked, 0);
  assert.equal(unreadCount(db, b), 1, '乙的消息不能被甲标掉');
});

test('读单条：本人的能看到并被标已读，别人的返回 null', () => {
  const { db, a, b } = setup();
  notifyUser(db, 1, { category: 'report', eventKey: 'r1', title: '申报已核实', link: '/my/reports' });
  const mine = listInbox(db, a)[0];
  const got = readOne(db, a, { id: mine.id });
  assert.equal(got.title, '申报已核实');
  assert.equal(got.categoryText, '异常申报');
  assert.equal(unreadCount(db, a), 0);
  assert.equal(readOne(db, b, { id: mine.id }), null, '别人的消息读不到');
});

test('未登录不能读收件箱', () => {
  const { db } = setup();
  assert.throws(() => listInbox(db, null), /请先登录/);
  assert.throws(() => markRead(db, null, {}), /请先登录/);
});

test('收件箱按时间倒序，新的在前', () => {
  const { db, a } = setup();
  notifyUser(db, 1, { category: 'enrollment', eventKey: 'old', title: '早的' });
  db.run("UPDATE messages SET created_at = '2026-12-01T00:00:00.000Z' WHERE title = '早的'");
  notifyUser(db, 1, { category: 'enrollment', eventKey: 'new', title: '晚的' });
  assert.deepEqual(listInbox(db, a).map((m) => m.title), ['晚的', '早的']);
});
