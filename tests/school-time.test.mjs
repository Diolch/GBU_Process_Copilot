// 表单值换算：UTC 存储 ↔ 学校本地 datetime-local 值
//
// 单独测这一条，是因为它错了也不会报错：默认截止时间会悄悄偏移几个小时。
// 这类错误在页面上看起来完全正常，只有到截止那一刻才暴露。

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { toSchoolInput, toUtcIso, formatSchoolTime } from '../modules/school-time.mjs';

test('UTC 串按 +08:00 转成本地表单值', () => {
  assert.equal(toSchoolInput('2026-12-19T01:00:00.000Z'), '2026-12-19T09:00');
});

test('跨日：UTC 前一天晚上要落到第二天早上', () => {
  assert.equal(toSchoolInput('2026-12-18T20:30:00.000Z'), '2026-12-19T04:30');
});

test('表单值再转回 UTC 与原值一致（往返不丢精度）', () => {
  const iso = '2026-12-19T01:00:00.000Z';
  const input = toSchoolInput(iso);
  assert.equal(toUtcIso(input), iso);
});

test('本地表单值不带时区时按学校时区解释，不按容器时区', () => {
  // 同一天同一钟点，两种写法必须落在同一时刻
  assert.equal(toUtcIso('2026-12-19T09:00'), toUtcIso('2026-12-19T09:00:00+08:00'));
});

test('换一个偏移，显示值跟着变（不能写死 +08:00）', () => {
  assert.equal(toSchoolInput('2026-12-19T01:00:00.000Z', '+00:00'), '2026-12-19T01:00');
  assert.equal(toSchoolInput('2026-12-19T01:00:00.000Z', '+09:00'), '2026-12-19T10:00');
});

test('不可解析的输入返回空串，不返回「现在」', () => {
  assert.equal(toSchoolInput(''), '');
  assert.equal(toSchoolInput(null), '');
  assert.equal(toSchoolInput('不是时间'), '');
});

test('展示串与表单值是同一时刻（不会出现页面上差一小时）', () => {
  const iso = '2026-12-19T00:45:00.000Z';
  assert.equal(toSchoolInput(iso), '2026-12-19T08:45');
  assert.equal(formatSchoolTime(iso), '2026-12-19 周六 08:45');
});
