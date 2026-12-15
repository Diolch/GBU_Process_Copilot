// 规则注册表：默认值写入、幂等、不覆盖管理员修改
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../core/db.mjs';
import { DEFAULT_RULES, ensureRules, describeRule } from '../modules/rules-default.mjs';

const NOW = '2026-12-11T00:00:00.000Z';

test('首次写入全部默认规则', () => {
  const db = openDb(':memory:');
  const n = ensureRules(db, NOW);
  assert.equal(n, DEFAULT_RULES.length);
  assert.equal(db.one('SELECT COUNT(*) AS n FROM rules').n, DEFAULT_RULES.length);
  db.close();
});

test('重复调用不重复写入', () => {
  const db = openDb(':memory:');
  ensureRules(db, NOW);
  assert.equal(ensureRules(db, NOW), 0);
  db.close();
});

test('不覆盖管理员后来修改的值', () => {
  const db = openDb(':memory:');
  ensureRules(db, NOW);
  db.run("UPDATE rules SET value = '1', status = 'confirmed' WHERE key = 'labor_time.unit_hours'");
  ensureRules(db, NOW);
  const rule = describeRule(db, 'labor_time.unit_hours');
  assert.equal(rule.value, 1, '管理员改成 1 小时后，重跑默认值不得把它改回 0.5');
  assert.equal(rule.status, 'confirmed');
  db.close();
});

test('未确认项取值为 null，不冒充默认', () => {
  const db = openDb(':memory:');
  ensureRules(db, NOW);
  const penalty = describeRule(db, 'absence.penalty');
  assert.equal(penalty.value, null);
  assert.equal(penalty.status, 'unconfirmed');
  db.close();
});

test('关键参数都能读到，且带来源依据', () => {
  const db = openDb(':memory:');
  ensureRules(db, NOW);
  for (const key of ['labor_time.unit_hours', 'academic_year.start_month', 'absence.auto_zero',
    'substitute.inherit', 'review.approver_role', 'export.detail_include_pending']) {
    const r = describeRule(db, key);
    assert.notEqual(r.status, 'missing', `${key} 未写入`);
    assert.ok(r.source, `${key} 缺少来源依据`);
  }
  assert.equal(describeRule(db, 'labor_time.unit_hours').value, 0.5);
  assert.equal(describeRule(db, 'academic_year.start_month').value, 9);
  assert.equal(describeRule(db, 'review.approver_role').value, 'admin');
  db.close();
});

test('每条默认规则都标注了状态与来源', () => {
  for (const r of DEFAULT_RULES) {
    assert.ok(['confirmed', 'product_default', 'unconfirmed'].includes(r.status), `${r.key} 状态不合法`);
    assert.ok(r.source && r.source.length > 4, `${r.key} 缺少来源说明`);
  }
});
