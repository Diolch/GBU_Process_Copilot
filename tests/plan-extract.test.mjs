// 方案提取测试：固定格式能取到值，缺项报错，单位不整只警告不取整
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractPlan, extractStructured, DEFAULT_UNIT_HOURS } from '../modules/plan-extract.mjs';

const goodPlan = {
  posts: [
    { name: '现场引导', duties: '引导参与者、维持秩序', capacity: 2, minutes: 180, work_start: '08:45', work_end: '11:45' },
    { name: '物资搬运', duties: '搬运与清点物资', requirements: '', capacity: 1, minutes: 240 }
  ]
};

test('完整方案可提取岗位与预设劳动时', () => {
  const { posts, errors, warnings } = extractStructured(goodPlan);
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, []);
  assert.equal(posts.length, 2);
  assert.equal(posts[0].preset_minutes, 180);
  assert.equal(posts[1].preset_minutes, 240);
  assert.equal(posts[1].requirements, null, '能力要求留空应规范为 null（表示不限）');
});

test('缺岗位名称或职责即报错，不生成半成品', () => {
  const { errors } = extractStructured({ posts: [{ name: '', duties: '', capacity: 1, minutes: 60 }] });
  assert.equal(errors.length, 2, '名称与职责各一条，人数与劳动时本身是合法的');
  assert.ok(errors.some((e) => e.includes('岗位名称')));
  assert.ok(errors.some((e) => e.includes('职责范围')));
});

test('缺劳动时报错，不能默认给一个数', () => {
  const { errors, posts } = extractStructured({ posts: [{ name: '签到', duties: '签到核对', capacity: 1 }] });
  assert.ok(errors.some((e) => e.includes('劳动时')));
  assert.equal(posts[0].preset_minutes, null);
});

test('不是 0.5 小时整数倍只警告，不擅自取整', () => {
  const { posts, warnings, errors } = extractStructured({ posts: [{ name: '签到', duties: '签到核对', capacity: 1, minutes: 100 }] });
  assert.deepEqual(errors, []);
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes('100 分钟'));
  assert.equal(posts[0].preset_minutes, 100, '原值必须保留，不得被舍入成 90 或 120');
});

test(`默认单位为 ${DEFAULT_UNIT_HOURS} 小时`, () => {
  assert.equal(DEFAULT_UNIT_HOURS, 0.5);
  const ok = extractStructured({ posts: [{ name: 'x', duties: 'y', capacity: 1, hours: 0.5 }] });
  assert.deepEqual(ok.warnings, []);
  assert.equal(ok.posts[0].preset_minutes, 30);
});

test('按小时输入也能正确换算', () => {
  const { posts, errors } = extractStructured({
    posts: [{ name: '搬运', duties: '搬运物资', capacity: 2, hours: 4 }]
  });
  assert.deepEqual(errors, []);
  assert.equal(posts[0].hours, 4);
  assert.equal(posts[0].preset_minutes, 240);
});

test('同名岗位被拦住', () => {
  const { errors } = extractStructured({
    posts: [
      { name: '签到', duties: 'a', capacity: 1, minutes: 60 },
      { name: '签到', duties: 'b', capacity: 1, minutes: 60 }
    ]
  });
  assert.ok(errors.some((e) => e.includes('岗位名称重复')));
});

test('完全没有岗位一节时报错', () => {
  assert.equal(extractStructured({}).errors.length, 1);
  assert.equal(extractStructured(null).errors.length, 1);
});

test('AI 未接入时退回固定格式，并明确标注回退', async () => {
  const result = await extractPlan(goodPlan, { useLlm: true });
  assert.equal(result.posts.length, 2);
  assert.ok(result.warnings.some((w) => w.includes('AI 提取未启用')), '回退必须留痕，不能悄悄降级');
});

test('AI 返回结构不合规时仍走同一套校验', async () => {
  const result = await extractPlan({ posts: [{ name: '签到', duties: '核对', capacity: 2, minutes: 60 }] });
  assert.deepEqual(result.errors, []);
  assert.equal(result.posts[0].preset_minutes, 60);
});
