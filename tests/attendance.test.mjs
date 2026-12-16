// 签到接入测试
//
// 重点在四条边界：
//   1. 版本裁决：重复不累计、新版本取代旧版本、旧版本不覆盖新版本、同版本冲突留证；
//   2. 学号对不上也照存（unmapped），不猜人、不丢记录，补正后能重处理；
//   3. 收到签到不等于认定劳动时——本模块一行 ledger 都不写；
//   4. 没签到的在生成草案时被标出来，但不扣时。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../core/db.mjs';
import { ensureRules } from '../modules/rules-default.mjs';
import {
  ingestEvents, attendanceSummary, remapUnmapped, ingestStatus
} from '../modules/attendance.mjs';
import { generateDrafts } from '../modules/records.mjs';

const AT = '2026-12-11T00:00:00.000Z';
const SRC = 'csv';

function setup() {
  const db = openDb(':memory:');
  ensureRules(db, AT);
  db.run("INSERT INTO users(id, student_no, name, class_name, password_hash, created_at) VALUES(1,'20240001','管理员','党政办','x',?)", AT);
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(1,'admin',?)", AT);
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(1,'office',?)", AT);
  for (let i = 2; i <= 4; i += 1) {
    db.run('INSERT INTO users(id, student_no, name, class_name, password_hash, created_at) VALUES(?,?,?,?,?,?)',
      i, `2024000${i}`, `同学${i}`, '数学 1 班', 'x', AT);
  }
  db.run("INSERT INTO applications(id, owner_id, title, current_stage, version, created_at, updated_at) VALUES(100,2,'活动','published',1,?,?)", AT, AT);
  db.run(
    `INSERT INTO activities(id, application_id, owner_id, title, place, place_key, start_at, end_at, status, version)
     VALUES(200,100,2,'活动','B205','b205',?,?, 'published',1)`, AT, AT
  );
  db.run("INSERT INTO posts(id, activity_id, name, duties, capacity, preset_minutes) VALUES(301,200,'引导','指路',2,120)");
  const admin = { id: 1 };
  return { db, admin };
}

const ev = (over = {}) => ({
  externalId: 'e-1', version: 1, kind: 'check_in',
  studentNo: '20240002', activityId: 200, occurredAt: '2026-12-20T08:55:00', ...over
});

// ── 收事件 ──────────────────────────────────────────────────────────────

test('正常事件入库：学生按学号匹配，时间按学校时区换算成 UTC', () => {
  const { db } = setup();
  const r = ingestEvents(db, { source: SRC, events: [ev()] });
  assert.equal(r.accepted, 1);
  const row = db.one('SELECT * FROM attendance_events');
  assert.equal(row.student_id, 2);
  assert.equal(row.status, 'valid');
  assert.equal(row.occurred_at, '2026-12-20T00:55:00.000Z', '08:55 北京时间 = 00:55Z');
});

test('收到签到不写统计：认定仍要管理员批准', () => {
  const { db } = setup();
  ingestEvents(db, { source: SRC, events: [ev()] });
  assert.equal(db.one('SELECT COUNT(*) AS n FROM ledger').n, 0);
  assert.equal(db.one('SELECT COUNT(*) AS n FROM participations').n, 0);
});

test('重复接收同版本同内容：忽略，不产生第二行', () => {
  const { db } = setup();
  assert.equal(ingestEvents(db, { source: SRC, events: [ev()] }).accepted, 1);
  const again = ingestEvents(db, { source: SRC, events: [ev()] });
  assert.equal(again.duplicated, 1);
  assert.equal(again.accepted, 0);
  assert.equal(db.one('SELECT COUNT(*) AS n FROM attendance_events').n, 1);
});

test('同版本内容不同：单独记冲突，先到的那条不被改', () => {
  const { db } = setup();
  ingestEvents(db, { source: SRC, events: [ev()] });
  const before = db.one('SELECT * FROM attendance_events');
  const r = ingestEvents(db, { source: SRC, events: [ev({ occurredAt: '2026-12-20T09:30:00' })] });

  assert.equal(r.conflicted, 1);
  assert.equal(db.one('SELECT COUNT(*) AS n FROM ingest_conflicts').n, 1);
  const after = db.one('SELECT * FROM attendance_events');
  assert.equal(after.occurred_at, before.occurred_at, '原记录不动');
  assert.equal(after.payload_sha256, before.payload_sha256);
});

test('新版本取代旧版本：旧行留着，指向新行', () => {
  const { db } = setup();
  ingestEvents(db, { source: SRC, events: [ev()] });
  const old = db.one('SELECT * FROM attendance_events');
  const r = ingestEvents(db, { source: SRC, events: [ev({ version: 2, occurredAt: '2026-12-20T09:05:00' })] });

  assert.equal(r.accepted, 1);
  const rows = db.all('SELECT * FROM attendance_events ORDER BY external_version');
  assert.equal(rows.length, 2, '两版都在');
  assert.equal(rows[0].occurred_at, old.occurred_at, '旧行内容没被覆盖');
  assert.equal(rows[0].superseded_by, rows[1].id, '旧行指向新行');
  assert.equal(rows[1].superseded_by, null);
});

test('旧版本后到：不覆盖新数据，报 stale', () => {
  const { db } = setup();
  ingestEvents(db, { source: SRC, events: [ev({ version: 3 })] });
  const r = ingestEvents(db, { source: SRC, events: [ev({ version: 2, occurredAt: '2026-12-20T07:00:00' })] });
  assert.equal(r.stale, 1);
  assert.equal(r.accepted, 0);
  assert.equal(db.one('SELECT COUNT(*) AS n FROM attendance_events').n, 1, '低版本没有插入');
});

test('学号查不到：照存，标 unmapped 并写明原因', () => {
  const { db } = setup();
  const r = ingestEvents(db, { source: SRC, events: [ev({ studentNo: '20249999' })] });
  assert.equal(r.accepted, 1);
  const row = db.one('SELECT * FROM attendance_events');
  assert.equal(row.student_id, null);
  assert.equal(row.status, 'unmapped');
  assert.match(row.reject_reason, /没有学号/);
  assert.ok(row.payload.includes('20249999'), '原始上报内容要留着');
});

test('学号格式不对：也存，但原因不同', () => {
  const { db } = setup();
  ingestEvents(db, { source: SRC, events: [ev({ studentNo: '123' })] });
  assert.match(db.one('SELECT * FROM attendance_events').reject_reason, /八位/);
});

test('活动不存在：丢掉引用但保留记录', () => {
  const { db } = setup();
  ingestEvents(db, { source: SRC, events: [ev({ activityId: 999 })] });
  const row = db.one('SELECT * FROM attendance_events');
  assert.equal(row.activity_id, null);
  assert.match(row.reject_reason, /活动 999 不存在/);
  assert.equal(row.student_id, 2, '人还是认出来了');
});

test('缺字段的条目拒收，但不影响同批其他条目', () => {
  const { db } = setup();
  const r = ingestEvents(db, {
    source: SRC,
    events: [ev(), { externalId: 'e-2', kind: 'check_in' }, ev({ externalId: 'e-3', kind: 'eat' })]
  });
  assert.equal(r.accepted, 1);
  assert.equal(r.rejected, 2);
  assert.equal(db.one('SELECT COUNT(*) AS n FROM attendance_events').n, 1);
  assert.match(r.results[1].reason, /发生时间/);
  assert.match(r.results[2].reason, /check_in/);
});

test('单批超过 200 条直接拒，不半途写', () => {
  const { db } = setup();
  const many = Array.from({ length: 201 }, (_, i) => ev({ externalId: `x-${i}` }));
  assert.throws(() => ingestEvents(db, { source: SRC, events: many }), /最多 200 条/);
  assert.equal(db.one('SELECT COUNT(*) AS n FROM attendance_events').n, 0);
});

test('补正：学生后来导进名册，重跑一次就归位', () => {
  const { db, admin } = setup();
  ingestEvents(db, { source: SRC, events: [ev({ studentNo: '20248888' })] });
  assert.equal(db.one('SELECT student_id FROM attendance_events').student_id, null);

  db.run("INSERT INTO users(id, student_no, name, password_hash, created_at) VALUES(9,'20248888','后到的','x',?)", AT);
  const r = remapUnmapped(db, admin, {});
  assert.equal(r.fixed, 1);
  const row = db.one('SELECT * FROM attendance_events');
  assert.equal(row.student_id, 9);
  assert.equal(row.status, 'valid');
  assert.equal(row.reject_reason, null);
});

test('接入状态能回答「昨天那批到了吗」', () => {
  const { db, admin } = setup();
  ingestEvents(db, { source: SRC, events: [ev(), ev({ externalId: 'e-2', studentNo: '20249999' })] });
  const s = ingestStatus(db, admin);
  assert.equal(s.batches.length, 1);
  assert.equal(s.batches[0].accepted, 2);
  assert.equal(s.batches[0].total, 2);
  assert.ok(s.batches[0].receivedAtText);
  assert.equal(s.unmapped, 1);
});

test('签到概况只统计当前有效事件，被取代的不算', () => {
  const { db } = setup();
  ingestEvents(db, { source: SRC, events: [ev()] });
  ingestEvents(db, { source: SRC, events: [ev({ version: 2, occurredAt: '2026-12-20T09:05:00' })] });
  const sum = attendanceSummary(db, 200);
  const s = sum.get(2);
  assert.equal(s.count, 1, '旧版本不计入');
  assert.equal(s.checkIn, '2026-12-20T01:05:00.000Z');
});

// ── 与记录生成的衔接 ────────────────────────────────────────────────────

function endedActivitySetup() {
  const { db, admin } = setup();
  const start = new Date(Date.now() - 5 * 86_400_000).toISOString();
  const end = new Date(Date.now() - 5 * 86_400_000 + 3 * 3600_000).toISOString();
  db.run('UPDATE activities SET start_at = ?, end_at = ? WHERE id = 200', start, end);
  const admit = (sid) => db.run(
    `INSERT INTO enrollments(activity_id, student_id, kind, status, admitted_post_id, submitted_at, effective_at, version)
     VALUES(200,?,'worker','admitted',301,?,?,1)`, sid, AT, AT
  );
  admit(2); admit(3);
  return { db, admin };
}

test('本场有签到数据：没签到的人被标出来，但不扣时', () => {
  const { db, admin } = endedActivitySetup();
  const day = new Date(Date.now() - 5 * 86_400_000);
  const at = (h, m) => `${day.toISOString().slice(0, 10)}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00`;

  ingestEvents(db, { source: SRC, events: [
    { externalId: 'a1', version: 1, kind: 'check_in', studentNo: '20240002', activityId: 200, occurredAt: at(8, 55) },
    { externalId: 'a2', version: 1, kind: 'check_out', studentNo: '20240002', activityId: 200, occurredAt: at(12, 0) }
  ] });

  const r = generateDrafts(db, admin, 200);
  assert.equal(r.hasAttendanceData, true);
  assert.equal(r.noCheck, 1, '3 号没签到被标出来');

  const no2 = db.one("SELECT * FROM participations WHERE student_id = 2");
  const no3 = db.one("SELECT * FROM participations WHERE student_id = 3");
  assert.equal(no2.abnormal, 0);
  assert.match(no2.abnormal_note, /签到 .* 签退 /);
  assert.equal(no3.abnormal, 1);
  assert.match(no3.abnormal_note, /没有签到记录/);
  assert.equal(no3.suggested_minutes, 120, '没记录不等于没来，不扣时');
});

test('有签到没签退：标出来请核对，仍按预设值', () => {
  const { db, admin } = endedActivitySetup();
  const day = new Date(Date.now() - 5 * 86_400_000).toISOString().slice(0, 10);
  ingestEvents(db, { source: SRC, events: [
    { externalId: 'b1', version: 1, kind: 'check_in', studentNo: '20240002', activityId: 200, occurredAt: `${day}T08:55:00` },
    { externalId: 'b2', version: 1, kind: 'check_in', studentNo: '20240003', activityId: 200, occurredAt: `${day}T08:56:00` }
  ] });
  const r = generateDrafts(db, admin, 200);
  assert.equal(r.halfCheck, 2);
  assert.equal(db.one('SELECT suggested_minutes FROM participations WHERE student_id = 2').suggested_minutes, 120);
});

test('整场没有签到数据：不判断谁没到场，只在结果里说明', () => {
  const { db, admin } = endedActivitySetup();
  const r = generateDrafts(db, admin, 200);
  assert.equal(r.hasAttendanceData, false);
  assert.equal(r.noCheck, 0);
  assert.match(r.attendanceNote, /没有接入签到数据/);
  assert.equal(db.one("SELECT abnormal FROM participations WHERE student_id = 3").abnormal, 0);
});
