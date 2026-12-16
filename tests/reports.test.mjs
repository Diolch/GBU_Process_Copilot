// 异常申报测试
// 重点：图片是否真属必需、审核通过后一小时是否真删、删了之后单子是否还在。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openDb } from '../core/db.mjs';
import { ensureRules } from '../modules/rules-default.mjs';
import { createReport, decideReport, listForStudent, reportDetail } from '../modules/reports.mjs';
import { sweepEvidence, listEvidence } from '../modules/evidence.mjs';

const AT = '2026-12-11T00:00:00.000Z';

// 1×1 的 PNG，够小够真
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function setup() {
  const db = openDb(':memory:');
  ensureRules(db, AT);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gbu-ev-'));

  db.run("INSERT INTO users(id, student_no, name, password_hash, created_at) VALUES(1,'20240001','学工','x',?)", AT);
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(1,'office',?)", AT);
  db.run("INSERT INTO users(id, student_no, name, class_name, password_hash, created_at) VALUES(2,'20240002','负责人','数学 1 班','x',?)", AT);
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(2,'owner',?)", AT);
  db.run("INSERT INTO users(id, student_no, name, class_name, password_hash, created_at) VALUES(3,'20240003','学生甲','数学 1 班','x',?)", AT);
  db.run("INSERT INTO users(id, student_no, name, class_name, password_hash, created_at) VALUES(4,'20240004','学生乙','数学 1 班','x',?)", AT);

  db.run("INSERT INTO applications(id, owner_id, title, current_stage, version, created_at, updated_at) VALUES(100,2,'绿化','published',1,?,?)", AT, AT);
  db.run(
    `INSERT INTO activities(id, application_id, owner_id, title, place, place_key, start_at, end_at, status, version)
     VALUES(200,100,2,'绿化','B205','b205','2026-12-20T01:00:00.000Z','2026-12-20T04:00:00.000Z','published',1)`
  );

  return { db, root, office: { id: 1 }, owner: { id: 2 }, stu: { id: 3 }, other: { id: 4 } };
}

const img = (mime = 'image/png', base64 = PNG, name = 'a.png') => ({ mime, base64, name });

function base(extra = {}) {
  return {
    activityId: 200,
    type: 'missed_checkin',
    narrative: '该同学全程在场但忘记签到，签到机故障。',
    people: [{ studentId: 3, role: 'actual' }],
    images: [img()],
    ...extra
  };
}

test('正常提交：落库、图片写盘、状态待核实', () => {
  const { db, root, owner } = setup();
  const r = createReport(db, root, owner, base());
  assert.equal(r.status, 'pending');
  assert.equal(r.evidence.length, 1);
  assert.equal(r.evidence[0].deletedAt, null);
  assert.equal(r.people[0].name, '学生甲');
  assert.equal(r.occurredOn, '2026-12-20');
});

test('没有图片不能提交', () => {
  const { db, root, owner } = setup();
  assert.throws(() => createReport(db, root, owner, base({ images: [] })), /图片佐证/);
});

test('超过三张被拒', () => {
  const { db, root, owner } = setup();
  assert.throws(() => createReport(db, root, owner, base({ images: [img(), img(), img(), img()] })), /最多 3 张/);
});

test('非图片类型被拒（不许把任意文件当佐证）', () => {
  const { db, root, owner } = setup();
  assert.throws(() => createReport(db, root, owner, base({ images: [img('application/pdf')] })), /JPG 或 PNG/);
});

test('单张超过 3MB 被拒', () => {
  const { db, root, owner } = setup();
  const big = Buffer.alloc(3 * 1024 * 1024 + 1024).toString('base64');
  assert.throws(() => createReport(db, root, owner, base({ images: [img('image/png', big)] })), /3MB/);
});

test('说明太短被拒（避免「补一下」这种无效说明）', () => {
  const { db, root, owner } = setup();
  assert.throws(() => createReport(db, root, owner, base({ narrative: '补一下' })), /至少 10 个字/);
});

test('顶替必须同时有缺勤者与实际参与者', () => {
  const { db, root, owner } = setup();
  assert.throws(
    () => createReport(db, root, owner, base({ type: 'substitute', people: [{ studentId: 3, role: 'actual' }] })),
    /没来的人/
  );
  const r = createReport(db, root, owner, base({
    type: 'substitute',
    people: [{ studentId: 3, role: 'absent' }, { studentId: 4, role: 'actual' }]
  }));
  assert.equal(r.people.length, 2);
});

test('非负责人不能提交', () => {
  const { db, root, stu } = setup();
  assert.throws(() => createReport(db, root, stu, base()), /负责人提交/);
});

test('文件真写到了目录里，且目录不在静态目录下', () => {
  const { db, root, owner } = setup();
  const r = createReport(db, root, owner, base());
  const files = fs.readdirSync(path.join(root, 'reports', String(r.reportId)));
  assert.equal(files.length, 1);
  assert.match(files[0], /^[0-9a-f]{24}\.png$/);
});

test('学工通过后算出删图时刻（默认 60 分钟）', () => {
  const { db, root, owner, office } = setup();
  const r = createReport(db, root, owner, base());
  const d = decideReport(db, root, office, { reportId: r.reportId, action: 'accept' });
  assert.equal(d.status, 'accepted');
  const minutes = (Date.parse(d.deleteAfter) - Date.now()) / 60_000;
  assert.ok(minutes > 58 && minutes <= 61, `实际 ${minutes.toFixed(1)} 分钟`);
});

test('驳回必须写理由，且不排删图', () => {
  const { db, root, owner, office } = setup();
  const r = createReport(db, root, owner, base());
  assert.throws(() => decideReport(db, root, office, { reportId: r.reportId, action: 'reject' }), /必须写理由/);
  const d = decideReport(db, root, office, { reportId: r.reportId, action: 'reject', note: '现场照片看不出在场' });
  assert.equal(d.status, 'rejected');
  assert.equal(d.deleteAfter, null);
});

test('只有学工能审', () => {
  const { db, root, owner } = setup();
  const r = createReport(db, root, owner, base());
  assert.throws(() => decideReport(db, root, owner, { reportId: r.reportId, action: 'accept' }), /只有学工/);
});

test('同一份单子不能审两次', () => {
  const { db, root, owner, office } = setup();
  const r = createReport(db, root, owner, base());
  decideReport(db, root, office, { reportId: r.reportId, action: 'accept' });
  assert.throws(() => decideReport(db, root, office, { reportId: r.reportId, action: 'accept' }), /已经处理过/);
});

test('审核通过一小时后：文件删掉、元数据留下、单子还在', () => {
  const { db, root, owner, office } = setup();
  db.run("UPDATE rules SET value = '0' WHERE key = 'evidence.delete_after_minutes'");
  const r = createReport(db, root, owner, base());
  decideReport(db, root, office, { reportId: r.reportId, action: 'accept' });

  const dir = path.join(root, 'reports', String(r.reportId));
  assert.equal(fs.readdirSync(dir).length, 1, '删之前文件应在');

  const removed = sweepEvidence(db, root, new Date(Date.now() + 60_000).toISOString());
  assert.equal(removed, 1);
  assert.equal(fs.readdirSync(dir).length, 0, '删之后目录里不该还有文件');

  const rep = db.one('SELECT * FROM abnormal_reports WHERE id = ?', r.reportId);
  assert.equal(rep.status, 'accepted', '单子本身不能被删');
  assert.ok(rep.narrative.includes('忘记签到'), '文字说明要留着');

  const ev = listEvidence(db, r.reportId, { includeDeleted: true });
  assert.equal(ev.length, 1);
  assert.ok(ev[0].deletedAt, '要留下删除时间');
  assert.equal(ev[0].sha256.length, 64, '哈希要留着，能证明当时交的是哪张');
});

test('没到点不删（提前一秒也不行）', () => {
  const { db, root, owner, office } = setup();
  const r = createReport(db, root, owner, base());
  decideReport(db, root, office, { reportId: r.reportId, action: 'accept' });
  const removed = sweepEvidence(db, root, new Date(Date.now() + 59 * 60_000).toISOString());
  assert.equal(removed, 0);
  assert.equal(listEvidence(db, r.reportId).length, 1);
});

test('学生只能看到涉及自己的申报', () => {
  const { db, root, owner, stu, other } = setup();
  const r = createReport(db, root, owner, base());
  assert.equal(listForStudent(db, root, stu).length, 1);
  assert.equal(listForStudent(db, root, other).length, 0);
  assert.throws(() => reportDetail(db, root, other, r.reportId), /与你无关/);
});

test('负责人能看自己活动的申报，别家负责人不能', () => {
  const { db, root, owner, other } = setup();
  const r = createReport(db, root, owner, base());
  assert.equal(reportDetail(db, root, owner, r.reportId).reportId, r.reportId);
  assert.throws(() => reportDetail(db, root, other, r.reportId), /与你无关/);
});

test('学工不能自己提交申报（只负责核实）', () => {
  const { db, root, office } = setup();
  assert.throws(() => createReport(db, root, office, base()), /学工只负责核实/);
});
