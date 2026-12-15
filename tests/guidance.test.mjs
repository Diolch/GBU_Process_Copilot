// 入门引导内容的写入测试
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../core/db.mjs';
import { GUIDANCE_ITEMS, ensureGuidance } from '../modules/guidance-content.mjs';

const NOW = '2026-12-11T00:00:00.000Z';

test('首次写入示例内容，全部标记为示例', () => {
  const db = openDb(':memory:');
  const n = ensureGuidance(db, NOW);
  assert.equal(n, GUIDANCE_ITEMS.length);
  const rows = db.all('SELECT kind, title, example FROM guidance');
  assert.equal(rows.length, GUIDANCE_ITEMS.length);
  assert.ok(rows.every((r) => r.example === 1), '示例内容必须全部标记 example=1');
  db.close();
});

test('重复调用不重复写入（幂等）', () => {
  const db = openDb(':memory:');
  ensureGuidance(db, NOW);
  const second = ensureGuidance(db, NOW);
  assert.equal(second, 0);
  assert.equal(db.one('SELECT COUNT(*) AS n FROM guidance').n, GUIDANCE_ITEMS.length);
  db.close();
});

test('三类内容都存在，且岗位建议不止一条', () => {
  const db = openDb(':memory:');
  ensureGuidance(db, NOW);
  const byKind = db.all('SELECT kind, COUNT(*) AS n FROM guidance GROUP BY kind');
  const map = Object.fromEntries(byKind.map((r) => [r.kind, r.n]));
  assert.equal(map.process_guide, 1);
  assert.equal(map.plan_template, 1);
  assert.ok(map.post_suggestion >= 4, '岗位建议至少四条才够用');
  db.close();
});

test('内容不含承诺性的劳动时表述', () => {
  for (const item of GUIDANCE_ITEMS) {
    assert.ok(!/参加即可获得\s*\d/.test(item.body), `${item.title} 出现了承诺型表述`);
    assert.ok(!/保证.{0,4}\d+\s*小时/.test(item.body), `${item.title} 出现了保证型表述`);
  }
});

test('岗位建议都写了职责范围与能力要求', () => {
  const posts = GUIDANCE_ITEMS.filter((i) => i.kind === 'post_suggestion');
  for (const p of posts) {
    assert.ok(p.body.includes('职责范围'), `${p.title} 缺少职责范围`);
    assert.ok(p.body.includes('能力要求'), `${p.title} 缺少能力要求`);
  }
});
