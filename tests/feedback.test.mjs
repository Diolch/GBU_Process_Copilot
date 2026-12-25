// 网页反馈问卷测试
// 覆盖：非管理员可多次提交、管理员不可提交 / 查看限制 / 评分与 500 字校验 /
// 匿名不存账号且列表不返回身份 / 非匿名显示姓名学号角色 / 倒序。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { openDb } from '../core/db.mjs';
import { submitFeedback, listFeedback, COMMENT_MAX } from '../modules/feedback.mjs';

const AT = '2026-12-25T01:00:00.000Z';

function setup() {
  const db = openDb(':memory:');
  const rows = [
    [1, '900000001', '管理员', 'admin'],
    [2, '20260001', '林秋白', 'student'],
    [3, '20260002', '周予安', 'student'],
    [4, '900000002', '张老师', 'teacher']
  ];
  for (const [id, no, name, roleType] of rows) {
    db.run('INSERT INTO users(id, student_no, name, role_type, password_hash, created_at) VALUES(?,?,?,?,?,?)',
      id, no, name, roleType, 'x', AT);
  }
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(1,'admin',?)", AT);
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(2,'student',?)", AT);
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(3,'student',?)", AT);
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(4,'teacher',?)", AT);
  return db;
}
const u = (db, id) => db.one('SELECT * FROM users WHERE id = ?', id);

test('反馈：学生与教师可多次提交，管理员不能提交', () => {
  const db = setup();
  const r1 = submitFeedback(db, u(db, 2), { easeScore: 5, needScore: 4, comment: '界面清爽', anonymous: false });
  const r2 = submitFeedback(db, u(db, 2), { easeScore: 4, needScore: 4, comment: '第二次反馈', anonymous: true });
  const r3 = submitFeedback(db, u(db, 4), { easeScore: 3, needScore: 2, comment: '', anonymous: false });
  assert.ok(r1.id < r2.id && r2.id < r3.id);
  assert.equal(db.one('SELECT COUNT(*) AS n FROM feedback').n, 3, '同一账号可多次提交，每次一条记录');
  assert.throws(() => submitFeedback(db, u(db, 1), { easeScore: 5, needScore: 5 }), e => e.status === 403 && e.code === 'ADMIN_NOT_APPLICABLE');
  assert.equal(db.one('SELECT COUNT(*) AS n FROM feedback').n, 3, '管理员提交被拒后不写入');
  db.close();
});

test('反馈：评分必须 1–5 整数，建议选填且最多 500 字', () => {
  const db = setup();
  for (const bad of [0, 6, 4.5, 'abc', null, undefined, true, '', '  ']) {
    assert.throws(() => submitFeedback(db, u(db, 2), { easeScore: bad, needScore: 3 }), /是否容易操作/, `easeScore=${JSON.stringify(bad)}`);
    assert.throws(() => submitFeedback(db, u(db, 2), { easeScore: 3, needScore: bad }), /是否满足需求/, `needScore=${JSON.stringify(bad)}`);
  }
  // 建议选填：不传 / 空串都可以
  const noComment = db.one('SELECT id FROM feedback WHERE id = ?', submitFeedback(db, u(db, 2), { easeScore: 1, needScore: 5 }).id);
  assert.ok(noComment);
  assert.equal(db.one('SELECT comment FROM feedback WHERE id = ?', noComment.id).comment, '');
  // 500 字上限（按字符数，包含中文）
  assert.ok(submitFeedback(db, u(db, 2), { easeScore: 3, needScore: 3, comment: '字'.repeat(COMMENT_MAX) }).id > 0);
  assert.throws(() => submitFeedback(db, u(db, 2), { easeScore: 3, needScore: 3, comment: '字'.repeat(COMMENT_MAX + 1) }),
    e => e.status === 400 && e.code === 'COMMENT_TOO_LONG');
  assert.throws(() => submitFeedback(db, u(db, 2), { easeScore: 3, needScore: 3, comment: 123 }), /格式不正确/);
  // 去掉首尾空白后再计字数
  assert.ok(submitFeedback(db, u(db, 2), { easeScore: 3, needScore: 3, comment: `  ${'字'.repeat(COMMENT_MAX)}  ` }).id > 0);
  db.close();
});

test('反馈：匿名提交不保存账号，管理台列表显示匿名且不泄漏身份', () => {
  const db = setup();
  const anon = submitFeedback(db, u(db, 2), { easeScore: 4, needScore: 5, comment: '匿名建议', anonymous: true });
  assert.equal(db.one('SELECT user_id FROM feedback WHERE id = ?', anon.id).user_id, null, '匿名记录库内不存账号');
  assert.equal(db.one('SELECT COUNT(*) AS n FROM audit_log').n, 0, '匿名提交不写带账号的审计记录');
  const { items, total, anonymousCount } = listFeedback(db, u(db, 1));
  assert.equal(total, 1);
  assert.equal(anonymousCount, 1);
  assert.equal(items[0].anonymous, true);
  assert.equal(items[0].submitter, null);
  const dump = JSON.stringify(items);
  assert.ok(!dump.includes('林秋白') && !dump.includes('20260001'), '匿名记录不得带出姓名/学号');
  assert.equal(items[0].comment, '匿名建议');
  db.close();
});

test('反馈：非匿名记录显示姓名、学号与角色；列表按时间倒序且仅管理员可查看', () => {
  const db = setup();
  const first = submitFeedback(db, u(db, 2), { easeScore: 5, needScore: 5, comment: '第一次', anonymous: false });
  const second = submitFeedback(db, u(db, 4), { easeScore: 3, needScore: 2, anonymous: false });
  assert.equal(db.one('SELECT user_id FROM feedback WHERE id = ?', first.id).user_id, 2);
  assert.equal(db.one('SELECT user_id FROM feedback WHERE id = ?', second.id).user_id, 4);
  const { items, total } = listFeedback(db, u(db, 1));
  assert.equal(total, 2);
  assert.equal(items[0].id, second.id, '按提交时间倒序（最新在前）');
  assert.equal(items[0].anonymous, false);
  assert.deepEqual(items[0].submitter, { name: '张老师', studentNo: '900000002', roleText: '教师' });
  assert.equal(items[1].submitter.name, '林秋白');
  assert.equal(items[1].submitter.studentNo, '20260001');
  assert.equal(items[1].submitter.roleText, '学生');
  assert.ok(items[0].createdAtText);
  for (const actor of [u(db, 2), u(db, 4)]) {
    assert.throws(() => listFeedback(db, actor), e => e.status === 403 && e.code === 'NOT_ADMIN');
  }
  db.close();
});

test('前端：右上角反馈入口在退出按钮左侧且管理员不显示；管理台含反馈板块与三道题', () => {
  const src = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const layout = src.slice(src.indexOf('function layout(inner, active)'), src.indexOf('function bindLogout()'));
  const fbPos = layout.indexOf('id="feedback-open"');
  const logoutPos = layout.indexOf('id="logout"');
  assert.ok(fbPos > 0 && logoutPos > 0 && fbPos < logoutPos, '反馈按钮应在退出按钮之前');
  assert.ok(layout.includes("isAdmin(u) ? '' : '<button class=\"ghost tiny\" id=\"feedback-open\">反馈</button>'"));
  for (const needle of ['您觉得该网站是否容易操作？', '该网站是否满足了您的需求？', '您有什么其他建议吗？', '匿名提交', '500']) {
    assert.ok(src.includes(needle), needle);
  }
  assert.ok(src.includes("api('/api/feedback'"), '提交接口');
  const admin = src.slice(src.indexOf('async function renderAdmin(message'), src.indexOf('async function renderAdminReport('));
  assert.ok(admin.includes("api('/api/admin/feedback'"), '管理台读取反馈');
  assert.ok(admin.includes('<h2>反馈</h2>') && admin.includes('feedbackBlock'), '管理台有独立反馈板块');
});
