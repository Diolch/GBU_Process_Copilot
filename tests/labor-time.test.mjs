// 劳动时差额计算规则测试
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../core/db.mjs';
import { effectiveNet, absenceDelta, substituteSuggestedMinutes } from '../modules/labor-time.mjs';

function setup() {
  const db = openDb(':memory:');
  const at = '2026-12-11T00:00:00.000Z';
  db.run("INSERT INTO users(id, student_no, name, password_hash, created_at) VALUES(1,'20240001','管理员','x',?)", at);
  db.run("INSERT INTO users(id, student_no, name, password_hash, created_at) VALUES(2,'20240002','甲','x',?)", at);
  db.run("INSERT INTO users(id, student_no, name, password_hash, created_at) VALUES(3,'20240003','丙','x',?)", at);
  db.run("INSERT INTO applications(id, owner_id, title, created_at, updated_at) VALUES(1,1,'活动',?,?)", at, at);
  db.run("INSERT INTO activities(id, application_id, owner_id, title, place, start_at, end_at) VALUES(1,1,1,'活动','操场','2027-01-12T09:00','2027-01-12T12:00')");
  db.run("INSERT INTO participations(id, source, activity_id, student_id, occurred_on, status) VALUES(1,'activity',1,2,'2027-01-12','recorded')");
  return db;
}

function record(db, minutes, key) {
  db.run(
    "INSERT INTO ledger(student_id, source, participation_id, minutes, year, ref_key, recorded_by, recorded_at) VALUES(2,'activity',1,?,'2026-2027',?,1,'t')",
    minutes, key
  );
}

test('从未记录 → 不产生差额（不额外减）', () => {
  const db = setup();
  assert.equal(effectiveNet(db, 1), 0);
  assert.equal(absenceDelta(db, 1), 0);
  db.close();
});

test('已记录 60 分钟 → 减 60', () => {
  const db = setup();
  record(db, 60, 'k1');
  assert.equal(effectiveNet(db, 1), 60);
  assert.equal(absenceDelta(db, 1), -60);
  db.close();
});

test('已记录 60 且已有过 −15 调整 → 减的是净额 45，不是最初的 60', () => {
  const db = setup();
  record(db, 60, 'k1');
  db.run(
    "INSERT INTO ledger_adjustments(ledger_id, delta_minutes, reason, approved_by, approved_at, ref_key) VALUES(1,-15,'前次更正',1,'t','adj1')"
  );
  assert.equal(effectiveNet(db, 1), 45);
  assert.equal(absenceDelta(db, 1), -45, '不得按最初值 60 再减一次');
  db.close();
});

test('净额已经是 0（缺席已记录 0）→ 不重复减', () => {
  const db = setup();
  record(db, 0, 'k0');
  assert.equal(effectiveNet(db, 1), 0);
  assert.equal(absenceDelta(db, 1), 0);
  db.close();
});

test('部分参与只记了 30 → 减 30', () => {
  const db = setup();
  record(db, 30, 'k30');
  assert.equal(absenceDelta(db, 1), -30);
  db.close();
});

test('替班者继承预设值；预设缺失时返回 null 而非 0', () => {
  assert.equal(substituteSuggestedMinutes(60), 60);
  assert.equal(substituteSuggestedMinutes(0), 0);
  assert.equal(substituteSuggestedMinutes(null), null);
  assert.equal(substituteSuggestedMinutes(undefined), null);
  assert.equal(substituteSuggestedMinutes(-10), null);
  assert.equal(substituteSuggestedMinutes('60'), null);
});
