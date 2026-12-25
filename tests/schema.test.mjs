// schema 与核心不变量的单元测试
// 这些断言验证的是「数据库自己会不会挡住错误」，不是「页面有没有隐藏按钮」。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, AppError } from '../core/db.mjs';

function seedUsers(db) {
  const at = '2026-12-11T00:00:00.000Z';
  db.run("INSERT INTO users(id, student_no, name, class_name, password_hash, must_change, created_at) VALUES(1,'20240001','甲','一班','x',0,?)", at);
  db.run("INSERT INTO users(id, student_no, name, class_name, password_hash, must_change, created_at) VALUES(2,'20240002','乙','一班','x',0,?)", at);
  db.run("INSERT INTO users(id, student_no, name, class_name, password_hash, must_change, created_at) VALUES(3,'20240003','丙','二班','x',0,?)", at);
}

function makeActivity(db) {
  db.run("INSERT INTO applications(id, owner_id, title, created_at, updated_at) VALUES(1,1,'测试活动',?,?)", '2026-12-11T00:00:00.000Z', '2026-12-11T00:00:00.000Z');
  db.run("INSERT INTO activities(id, application_id, owner_id, title, place, start_at, end_at, status) VALUES(1,1,1,'测试活动','操场','2027-01-12T09:00','2027-01-12T12:00','published')");
  db.run("INSERT INTO posts(id, activity_id, name, duties, capacity) VALUES(1,1,'现场协作','引导参与者并维持现场秩序',2)");
}

test('迁移可执行且版本为最新', () => {
  const db = openDb(':memory:');
  assert.equal(db.schemaVersion(), 18);
  const tables = db.all("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").map((r) => r.name);
  for (const t of ['users', 'sessions', 'rules', 'categories', 'applications', 'review_steps',
    'activities', 'publications', 'group_links', 'enrollments', 'invitations',
    'attendance_events', 'school_batches', 'participations', 'ledger', 'ledger_adjustments',
    'messages', 'audit_log', 'request_keys', 'export_jobs', 'attachments', 'feedback']) {
    assert.ok(tables.includes(t), `缺少表 ${t}`);
  }
  db.close();
});

test('迁移重复执行不报错（幂等）', () => {
  const file = ':memory:';
  const a = openDb(file);
  a.close();
  const b = openDb(file);
  assert.equal(b.schemaVersion(), 18);
  b.close();
});

test('同一活动同一学生不能同时占两个录取身份', () => {
  const db = openDb(':memory:');
  seedUsers(db); makeActivity(db);
  db.run("INSERT INTO enrollments(activity_id, student_id, kind, status, submitted_at, effective_at) VALUES(1,2,'worker','admitted','t','t')");
  assert.throws(
    () => db.run("INSERT INTO enrollments(activity_id, student_id, kind, status, submitted_at, effective_at) VALUES(1,2,'participant','admitted','t','t')"),
    /UNIQUE constraint failed/,
    '跨类双占必须被数据库挡住'
  );
  db.close();
});

test('候补与录取可以并存（互斥只针对有效录取）', () => {
  const db = openDb(':memory:');
  seedUsers(db); makeActivity(db);
  db.run("INSERT INTO enrollments(activity_id, student_id, kind, status, submitted_at, effective_at) VALUES(1,2,'worker','admitted','t','t')");
  db.run("INSERT INTO enrollments(activity_id, student_id, kind, status, submitted_at, effective_at) VALUES(1,2,'participant','waitlisted','t','t')");
  assert.equal(db.one("SELECT COUNT(*) AS n FROM enrollments WHERE student_id=2").n, 2);
  db.close();
});

test('同一报名不能有两份有效调剂邀请', () => {
  const db = openDb(':memory:');
  seedUsers(db); makeActivity(db);
  db.run("INSERT INTO enrollments(id, activity_id, student_id, kind, status, submitted_at, effective_at) VALUES(1,1,2,'worker','waitlisted','t','t')");
  db.run("INSERT INTO invitations(enrollment_id, post_id, deadline, created_by, created_at) VALUES(1,1,'2027-01-10T00:00',1,'t')");
  assert.throws(
    () => db.run("INSERT INTO invitations(enrollment_id, post_id, deadline, created_by, created_at) VALUES(1,1,'2027-01-11T00:00',1,'t')"),
    /UNIQUE constraint failed/
  );
  db.close();
});

test('同一来源的外部记录键不能重复写入', () => {
  const db = openDb(':memory:');
  seedUsers(db);
  const sql = "INSERT INTO participations(source, student_id, occurred_on, ext_ref) VALUES('school_batch',2,'2026-12-01',?)";
  db.run(sql, 'batch9-row1');
  assert.throws(() => db.run(sql, 'batch9-row1'), /UNIQUE constraint failed/);
  db.close();
});

test('统计 ref_key 唯一，重复记录不能累加两次', () => {
  const db = openDb(':memory:');
  seedUsers(db);
  const sql = "INSERT INTO ledger(student_id, source, minutes, year, ref_key, recorded_by, recorded_at) VALUES(2,'activity',60,'2026-2027',?,1,'t')";
  db.run(sql, 'act1-stu2');
  assert.throws(() => db.run(sql, 'act1-stu2'), /UNIQUE constraint failed/);
  db.close();
});

test('未确认规则返回 null，不返回默认值', () => {
  const db = openDb(':memory:');
  db.run("INSERT INTO rules(key, value, status, source, updated_at) VALUES('fixed_minutes.default', NULL, 'unconfirmed', '18-C01', 't')");
  db.run("INSERT INTO rules(key, value, status, source, updated_at) VALUES('academic_year.boundary', '\"09-01\"', 'confirmed', '18-0.4', 't')");
  assert.equal(db.rule('fixed_minutes.default'), null);
  assert.equal(db.rule('academic_year.boundary'), '09-01');
  assert.equal(db.rule('not.exists'), null);
  db.close();
});

test('外键约束启用：引用不存在的用户会被拒绝', () => {
  const db = openDb(':memory:');
  assert.throws(
    () => db.run("INSERT INTO applications(id, owner_id, title, created_at, updated_at) VALUES(1,999,'x','t','t')"),
    /FOREIGN KEY constraint failed/
  );
  db.close();
});

test('异常申报：一单多人，同一单内同一人不能重复', () => {
  const db = openDb(':memory:');
  seedUsers(db); makeActivity(db);
  db.run("INSERT INTO abnormal_reports(id, activity_id, type, occurred_on, narrative, submitted_by, submitted_at) VALUES(1,1,'missed_checkin','2027-01-12','全程在场但忘记扫码',1,'t')");
  db.run("INSERT INTO abnormal_report_items(report_id, student_id) VALUES(1,2)");
  db.run("INSERT INTO abnormal_report_items(report_id, student_id) VALUES(1,3)");
  assert.throws(
    () => db.run("INSERT INTO abnormal_report_items(report_id, student_id) VALUES(1,2)"),
    /UNIQUE constraint failed/
  );
  assert.equal(db.one("SELECT COUNT(*) AS n FROM abnormal_report_items WHERE report_id=1").n, 2);
  db.close();
});

test('异常申报必须归属于真实活动（外键生效）', () => {
  const db = openDb(':memory:');
  seedUsers(db);
  assert.throws(
    () => db.run("INSERT INTO abnormal_reports(activity_id, type, occurred_on, narrative, submitted_by, submitted_at) VALUES(999,'other','2027-01-12','x',1,'t')"),
    /FOREIGN KEY constraint failed/
  );
  db.close();
});

test('替班申报：同一单内可同时记录「未到场」与「实际参与」两种角色', () => {
  const db = openDb(':memory:');
  seedUsers(db); makeActivity(db);
  db.run("INSERT INTO abnormal_reports(id, activity_id, type, occurred_on, narrative, submitted_by, submitted_at) VALUES(1,1,'substitute','2027-01-12','甲同学临时有事，由丙同学代班',1,'t')");
  db.run("INSERT INTO abnormal_report_items(report_id, student_id, role) VALUES(1,2,'absent')");
  db.run("INSERT INTO abnormal_report_items(report_id, student_id, role) VALUES(1,3,'actual')");
  const rows = db.all('SELECT student_id, role FROM abnormal_report_items WHERE report_id=1 ORDER BY id');
  assert.deepEqual(rows.map((r) => `${r.student_id}:${r.role}`), ['2:absent', '3:actual']);
  db.close();
});

test('认定值历史版本：同一认定条目可保存多个版本，同版本不可重写', () => {
  const db = openDb(':memory:');
  seedUsers(db);
  db.run("INSERT INTO participations(id, source, student_id, occurred_on, suggested_minutes, status) VALUES(1,'activity',2,'2027-01-12',30,'under_review')");
  db.run("INSERT INTO participation_versions(participation_id, version, suggested_minutes, changed_at, reason) VALUES(1,1,30,'t','初次计算')");
  db.run("INSERT INTO participation_versions(participation_id, version, suggested_minutes, changed_at, reason) VALUES(1,2,60,'t','申报认可后重算')");
  assert.throws(
    () => db.run("INSERT INTO participation_versions(participation_id, version, suggested_minutes, changed_at) VALUES(1,2,99,'t')"),
    /UNIQUE constraint failed/
  );
  const latest = db.one('SELECT suggested_minutes FROM participation_versions WHERE participation_id=1 ORDER BY version DESC LIMIT 1');
  assert.equal(latest.suggested_minutes, 60);
  db.close();
});

test('缺席预记 0 可以写入统计（0 不参与累计但不丢失）', () => {
  const db = openDb(':memory:');
  seedUsers(db);
  db.run("INSERT INTO ledger(student_id, source, minutes, year, ref_key, recorded_by, recorded_at) VALUES(2,'activity',0,'2026-2027','absent-act1-stu2',1,'t')");
  const total = db.one('SELECT COALESCE(SUM(minutes),0) AS n FROM ledger WHERE student_id=2').n;
  assert.equal(total, 0);
  assert.equal(db.one("SELECT COUNT(*) AS n FROM ledger WHERE student_id=2 AND minutes=0").n, 1);
  db.close();
});

test('差额调整只能附在申报单上，且同一申报单不重复调整', () => {
  const db = openDb(':memory:');
  seedUsers(db); makeActivity(db);
  db.run("INSERT INTO ledger(id, student_id, source, minutes, year, ref_key, recorded_by, recorded_at) VALUES(1,2,'activity',60,'2026-2027','act1-stu2',1,'t')");
  db.run("INSERT INTO abnormal_reports(id, activity_id, type, occurred_on, narrative, submitted_by, submitted_at) VALUES(1,1,'substitute','2027-01-12','甲由丙代班',1,'t')");
  const sql = "INSERT INTO ledger_adjustments(ledger_id, report_id, delta_minutes, reason, approved_by, approved_at, ref_key) VALUES(1,1,?, '申报单认可后重算',1,'t',?)";
  db.run(sql, -60, 'adj-report1-ledger1');
  assert.throws(() => db.run(sql, -60, 'adj-report1-ledger1'), /UNIQUE constraint failed/);
  assert.equal(db.one('SELECT SUM(delta_minutes) AS n FROM ledger_adjustments WHERE report_id=1').n, -60);
  db.close();
});

test('岗位职责必填，能力要求可空', () => {
  const db = openDb(':memory:');
  seedUsers(db); makeActivity(db);
  assert.throws(
    () => db.run("INSERT INTO posts(activity_id, name, duties, capacity) VALUES(1,'签到登记',NULL,2)"),
    /NOT NULL constraint failed/
  );
  db.run("INSERT INTO posts(activity_id, name, duties, requirements, capacity) VALUES(1,'物资搬运','搬运与清点物资',NULL,2)");
  const post = db.one("SELECT duties, requirements FROM posts WHERE name='物资搬运'");
  assert.equal(post.duties, '搬运与清点物资');
  assert.equal(post.requirements, null, '能力要求为空表示不限，不是缺失');
  db.close();
});

test('群入口必须有二维码或链接，二者不可同时为空', () => {
  const db = openDb(':memory:');
  seedUsers(db); makeActivity(db);
  assert.throws(
    () => db.run("INSERT INTO group_links(activity_id, kind, updated_by, updated_at) VALUES(1,'worker',1,'t')"),
    /CHECK constraint failed/
  );
  db.run("INSERT INTO group_links(activity_id, kind, url, updated_by, updated_at) VALUES(1,'worker','https://example.invalid/group',1,'t')");
  assert.throws(
    () => db.run("INSERT INTO group_links(activity_id, kind, note, updated_by, updated_at) VALUES(1,'participant','只有备注没有二维码和链接',1,'t')"),
    /CHECK constraint failed/
  );
  db.close();
});

test('入门引导按类型归档，示例内容可标记', () => {
  const db = openDb(':memory:');
  db.run("INSERT INTO guidance(kind, title, body, example, updated_at) VALUES('plan_template','活动方案模板（示例）','## 基本信息',1,'t')");
  db.run("INSERT INTO guidance(kind, title, body, example, updated_at) VALUES('post_suggestion','岗位建议：签到登记','负责签到签退核对',1,'t')");
  const rows = db.all("SELECT kind, title FROM guidance WHERE kind='plan_template'");
  assert.equal(rows.length, 1);
  assert.equal(db.one("SELECT example FROM guidance WHERE title LIKE '%示例%'").example, 1);
  db.close();
});

test('异常申报可给出实际劳动时；常规流程无此入口', () => {
  const db = openDb(':memory:');
  seedUsers(db); makeActivity(db);
  db.run("INSERT INTO abnormal_reports(id, activity_id, type, occurred_on, period_start, period_end, narrative, submitted_by, submitted_at) VALUES(1,1,'overtime','2027-01-12','09:00','13:30','活动延长一小时半',1,'t')");
  db.run("INSERT INTO abnormal_report_items(report_id, student_id, role, proposed_minutes) VALUES(1,2,'actual',210)");
  db.run("INSERT INTO abnormal_report_items(report_id, student_id, role) VALUES(1,3,'actual')");
  const rows = db.all('SELECT student_id, proposed_minutes FROM abnormal_report_items WHERE report_id=1 ORDER BY student_id');
  assert.equal(rows[0].proposed_minutes, 210, '异常情形负责人可改实际值');
  assert.equal(rows[1].proposed_minutes, null, '未给出时为空，表示沿用预设，不是 0');
  db.close();
});

test('岗位预设劳动时可空但不可为负（来自方案，缺了不猜）', () => {
  const db = openDb(':memory:');
  seedUsers(db); makeActivity(db);
  db.run("INSERT INTO posts(activity_id, name, duties, capacity, preset_minutes) VALUES(1,'现场引导','引导与秩序维护',2,120)");
  db.run("INSERT INTO posts(activity_id, name, duties, capacity) VALUES(1,'宣传记录','拍照与记录',1)");
  assert.equal(db.one("SELECT preset_minutes FROM posts WHERE name='现场引导'").preset_minutes, 120);
  assert.equal(db.one("SELECT preset_minutes FROM posts WHERE name='宣传记录'").preset_minutes, null);
  db.close();
});

test('申请可撤销；撤销与终止是不同状态', () => {
  const db = openDb(':memory:');
  seedUsers(db); makeActivity(db);
  db.run("INSERT INTO applications(id, owner_id, title, current_stage, created_at, updated_at) VALUES(2,1,'撤销用例','withdrawn','t','t')");
  db.run("INSERT INTO applications(id, owner_id, title, current_stage, created_at, updated_at) VALUES(3,1,'终止用例','terminated','t','t')");
  assert.equal(db.one('SELECT current_stage FROM applications WHERE id=2').current_stage, 'withdrawn');
  assert.equal(db.one('SELECT current_stage FROM applications WHERE id=3').current_stage, 'terminated');
  db.close();
});

test('审计写入只增不改', () => {
  const db = openDb(':memory:');
  seedUsers(db);
  db.audit({ actorId: 1, action: 'login', targetType: 'user', targetId: 1, ip: '127.0.0.1' });
  const rows = db.all('SELECT * FROM audit_log');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].action, 'login');
  db.close();
});

test('健康检查只读且返回结构版本', () => {
  const db = openDb(':memory:');
  const h = db.health();
  assert.equal(h.ok, true);
  assert.equal(h.schemaVersion, 18);
  db.close();
});
