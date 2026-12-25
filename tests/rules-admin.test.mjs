// 规则配置后台
//
// 关键一条：USED_BY_CODE 这份「哪些规则真在生效」的清单，必须与源码对得上。
// 对不上就意味着界面在骗人——标了「改了会生效」其实没代码读，或者相反。
// 所以这里直接扫源码里的 db.rule('...') 调用做反查。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../core/db.mjs';
import { ensureRules, DEFAULT_RULES } from '../modules/rules-default.mjs';
import { listRules, updateRule, resetRule, USED_BY_CODE } from '../modules/rules-admin.mjs';

const AT = '2026-12-11T00:00:00.000Z';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function setup() {
  const db = openDb(':memory:');
  ensureRules(db, AT);
  db.run("INSERT INTO users(id, student_no, name, password_hash, created_at) VALUES(1,'20240001','管理员','x',?)", AT);
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(1,'admin',?)", AT);
  db.run("INSERT INTO users(id, student_no, name, password_hash, created_at) VALUES(2,'20240002','学生','x',?)", AT);
  return { db, admin: { id: 1 }, stu: { id: 2 } };
}

test('列出全部规则：带中文名、状态、当前值', () => {
  const { db, admin } = setup();
  const list = listRules(db, admin);
  assert.equal(list.length, DEFAULT_RULES.length);
  const r = list.find((x) => x.key === 'labor_time.unit_hours');
  assert.equal(r.label, '劳动时最小单位（小时）');
  assert.equal(r.value, 0.5);
  assert.equal(r.type, 'number');
  assert.equal(r.statusText, '产品默认');
  assert.ok(r.source, '要显示依据');
});

test('待确认的规则显示「未设定」，不拿默认值冒充', () => {
  const { db, admin } = setup();
  const r = listRules(db, admin).find((x) => x.key === 'place.code_pattern');
  assert.equal(r.value, null);
  assert.equal(r.valueText, '未设定');
  assert.equal(r.status, 'unconfirmed');
});

test('没有代码在读的规则会被标出来（改了不生效）', () => {
  const { db, admin } = setup();
  const list = listRules(db, admin);
  const unused = list.filter((x) => !x.used);
  assert.ok(unused.length > 0, '应当存在未被代码读取的规则');
  assert.ok(unused.every((x) => /没有代码在读/.test(x.warning)));
  const used = list.find((x) => x.key === 'school.timezone_offset');
  assert.equal(used.used, true);
  assert.equal(used.warning, null);
});

test('USED_BY_CODE 与源码里的 db.rule 调用完全一致', () => {
  const files = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name);
      if (fs.statSync(p).isDirectory()) walk(p);
      else if (name.endsWith('.mjs') || name.endsWith('.js')) files.push(p);
    }
  };
  walk(path.join(root, 'modules'));
  walk(path.join(root, 'core'));
  files.push(path.join(root, 'server.mjs'));

  const found = new Set();
  for (const f of files) {
    if (f.endsWith('rules-admin.mjs')) continue; // 本身不算「在读」
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(/db\.rule\(\s*'([^']+)'\s*\)/g)) found.add(m[1]);
  }

  const declared = [...USED_BY_CODE].sort();
  const actual = [...found].sort();
  assert.deepEqual(actual, declared, 'USED_BY_CODE 与源码不一致：多标或少标了规则');
});

test('改一条规则：值变了、版本加一、状态转为已确认、写入审计', () => {
  const { db, admin } = setup();
  const r = updateRule(db, admin, { key: 'labor_time.unit_hours', value: 0.25 });
  assert.equal(r.value, 0.25);
  assert.equal(r.version, 2);

  const row = db.one("SELECT * FROM rules WHERE key = 'labor_time.unit_hours'");
  assert.equal(JSON.parse(row.value), 0.25);
  assert.equal(row.status, 'confirmed');
  assert.equal(row.updated_by, 1);
  assert.equal(row.source, '博士 2026-12-11：以 0.5 个小时为单位，不细到分钟', '依据不应被覆盖');

  const log = db.one("SELECT * FROM audit_log WHERE action = 'rule.update'");
  assert.ok(log, '要留审计');
  assert.match(log.detail, /0\.25/);

  // 读规则的地方立刻拿到新值
  assert.equal(db.rule('labor_time.unit_hours'), 0.25);
});

test('布尔规则只收 true/false，数字规则只收数字', () => {
  const { db, admin } = setup();
  assert.throws(() => updateRule(db, admin, { key: 'security.force_password_change', value: 'yes' }), /只能填「开」或「关」/);
  assert.throws(() => updateRule(db, admin, { key: 'labor_time.unit_hours', value: '半天' }), /要填数字/);
  assert.equal(updateRule(db, admin, { key: 'security.force_password_change', value: true }).value, true);
});

test('整数规则拒小数，小数规则允许小数', () => {
  const { db, admin } = setup();
  assert.throws(() => updateRule(db, admin, { key: 'password.min_length', value: 8.5 }), /要填整数/);
  assert.equal(updateRule(db, admin, { key: 'labor_time.unit_hours', value: 0.25 }).value, 0.25);
});

test('明显不合理的值当场拒', () => {
  const { db, admin } = setup();
  assert.throws(() => updateRule(db, admin, { key: 'password.min_length', value: 3 }), /6–64/);
  assert.throws(() => updateRule(db, admin, { key: 'school.timezone_offset', value: '8' }), /\+08:00/);
  assert.throws(() => updateRule(db, admin, { key: 'place.code_pattern', value: '^[A-Z' }), /不是合法的正则/);
  assert.throws(() => updateRule(db, admin, { key: 'place.conflict_boundary', value: '随便' }), /half_open 或 closed/);
});

test('写对的正则能用：填进去之后 db.rule 读得出原样', () => {
  const { db, admin } = setup();
  updateRule(db, admin, { key: 'place.code_pattern', value: '^[A-Z]\\d{3}$' });
  assert.equal(db.rule('place.code_pattern'), '^[A-Z]\\d{3}$');
});

test('重置回默认：值恢复、状态回到出厂状态', () => {
  const { db, admin } = setup();
  updateRule(db, admin, { key: 'labor_time.unit_hours', value: 1 });
  assert.equal(db.rule('labor_time.unit_hours'), 1);

  const r = resetRule(db, admin, { key: 'labor_time.unit_hours' });
  assert.equal(r.value, 0.5);
  assert.equal(db.rule('labor_time.unit_hours'), 0.5);
  assert.equal(db.one("SELECT status FROM rules WHERE key = 'labor_time.unit_hours'").status, 'product_default');
});

test('不存在的规则给 404，非管理员给 403', () => {
  const { db, admin, stu } = setup();
  assert.throws(() => updateRule(db, admin, { key: 'nope.rule', value: 1 }), /没有这条规则/);
  assert.throws(() => listRules(db, stu), /只有管理员/);
  assert.throws(() => updateRule(db, stu, { key: 'labor_time.unit_hours', value: 1 }), /只有管理员/);
  assert.throws(() => resetRule(db, stu, { key: 'labor_time.unit_hours' }), /只有管理员/);
});

test('数字规则最小值为 0：任何数字规则不收负数，0 可保存；密码最短长度仍为 6–64', () => {
  const { db, admin } = setup();
  const numericKeys = DEFAULT_RULES.filter((r) => typeof r.value === 'number').map((r) => r.key);
  assert.ok(numericKeys.length >= 10);
  for (const key of numericKeys) {
    assert.throws(() => updateRule(db, admin, { key, value: -1 }), /负数|6–64|非负整数/, key);
  }
  for (const key of [
    'enrollment.worker_close_hours_before_start', 'enrollment.participant_close_hours_before_start',
    'activity.publish_minimum_lead_minutes', 'activity.revise_deadline_hours',
    'activity.cancel_deadline_hours', 'activity.schedule_adjust_limit',
    'academic_year.start_month', 'academic_year.start_day', 'checkin.max_window'
  ]) {
    assert.equal(updateRule(db, admin, { key, value: 0 }).value, 0, `${key} 应允许 0`);
  }
  assert.throws(() => updateRule(db, admin, { key: 'password.min_length', value: 0 }), /6–64/);
  assert.equal(updateRule(db, admin, { key: 'password.min_length', value: 6 }).value, 6);
  db.close();
});
