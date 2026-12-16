// 方案表单：校验、单位显示、申请表生成、规则覆盖
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PLAN_FIELDS, POST_FIELDS, validatePlanForm, renderPlanDocument } from '../modules/plan-form.mjs';
import { extractStructured } from '../modules/plan-extract.mjs';

const goodInput = {
  title: '校园绿化带除草与养护',
  category: 'campus_labor',
  contact_phone: '13800000000',
  background: '实践园杂草较多，影响使用',
  content: '分三组轮换除草、修剪、补种',
  process: '08:45 集合签到 → 09:00 分组 → 11:30 回收 → 11:45 签退',
  start_at: '2027-01-12T09:00',
  end_at: '2027-01-12T12:00',
  place: '校园实践园',
  guide_teacher_id: 7,
  participant_capacity: 30,
  posts: [{ name: '现场引导', duties: '引导与秩序维护', capacity: 2, hours: 3 }]
};

test('指导老师固定必填：留空报错，填入存用户 id，填非整数报错', () => {
  const empty = validatePlanForm({ ...goodInput, guide_teacher_id: null });
  assert.ok(empty.errors.some((e) => e.includes('指导老师') && e.includes('必填')));

  const filled = validatePlanForm({ ...goodInput, guide_teacher_id: 7 });
  assert.equal(filled.payload.guide_teacher_id, 7);

  const bad = validatePlanForm({ ...goodInput, guide_teacher_id: '张老师' });
  assert.ok(bad.errors.some((e) => e.includes('指导老师')));
});

test('场地说明选填，随申请表导出但不能为空字符串', () => {
  const r = validatePlanForm({ ...goodInput, place_note: '  东门进，三楼左转  ' });
  assert.equal(r.payload.place_note, '东门进，三楼左转');
  const doc = renderPlanDocument(r.payload, { applicantName: '卢方子琨' });
  assert.ok(doc.includes('场地说明'));
  assert.ok(doc.includes('东门进，三楼左转'));
});

test('完整表单通过校验，时长按小时输入并换算为内部分钟', () => {  const { errors, payload, unitHours } = validatePlanForm(goodInput);
  assert.deepEqual(errors, []);
  assert.equal(unitHours, 0.5);
  assert.equal(payload.posts[0].hours, 3);
  assert.equal(payload.posts[0].preset_minutes, 180);
  assert.equal(payload.category, 'campus_labor');
});

test('只填数字，不给单位；2.5 小时可接受', () => {
  const { errors, payload } = validatePlanForm({
    ...goodInput,
    posts: [{ name: '签到', duties: '签到核对', capacity: 1, hours: 2.5 }]
  });
  assert.deepEqual(errors, []);
  assert.equal(payload.posts[0].preset_minutes, 150);
});

test('不足半个单位被提示，但不改数', () => {
  const { warnings, errors, payload } = validatePlanForm({
    ...goodInput,
    posts: [{ name: '签到', duties: '签到核对', capacity: 1, hours: 1.7 }]
  });
  assert.deepEqual(errors, []);
  assert.equal(warnings.length, 1);
  assert.equal(payload.posts[0].preset_minutes, 102, '102 分钟原样保留，不四舍五入成 90 或 120');
});

test('单位粒度可由规则覆盖（例如改成 1 小时）', () => {
  const { errors, warnings } = validatePlanForm(
    { ...goodInput, posts: [{ name: '签到', duties: '核对', capacity: 1, hours: 1.5 }] },
    { unitHours: 1 }
  );
  assert.deepEqual(errors, []);
  assert.equal(warnings.length, 1, '1.5 小时不是 1 小时整数倍，应提示');
});

test('POST_FIELDS 明确标注能力要求为选填', () => {
  const req = POST_FIELDS.find((f) => f.key === 'requirements');
  assert.ok(req.label.includes('选填'), '标签必须写明选填，避免被当成漏填');
  assert.equal(req.required, false);
  const hours = POST_FIELDS.find((f) => f.key === 'hours');
  assert.equal(hours.unit, '小时');
  assert.equal(hours.step, 0.5, '表单步长默认 0.5 小时');
});

test('必填项可由规则覆盖：学校确认后物资改为必填', () => {
  const loose = validatePlanForm(goodInput);
  assert.deepEqual(loose.errors, [], '默认不强制物资');

  const strict = validatePlanForm(goodInput, { requiredOverrides: { 'plan.required.materials': true } });
  assert.ok(strict.errors.some((e) => e.includes('物资与预算')), '覆盖为必填后应报错');
});

test('必填缺失逐项报出，且指出是哪一栏', () => {
  const { errors } = validatePlanForm({ ...goodInput, title: '', place: '   ' });
  assert.equal(errors.length, 2);
  assert.ok(errors.includes('活动主题：必填'));
  assert.ok(errors.includes('活动场地：必填'));
});

test('结束时间不晚于开始时间被拒', () => {
  const { errors } = validatePlanForm({ ...goodInput, end_at: '2027-01-12T09:00' });
  assert.ok(errors.some((e) => e.includes('必须晚于开始时间')));
});

test('没有岗位不能提交', () => {
  const { errors } = validatePlanForm({ ...goodInput, posts: [] });
  assert.ok(errors.some((e) => e.includes('至少需要一个岗位')));
});

test('表单与提取器口径一致：填的表能直接取出预设值', () => {
  const { payload } = validatePlanForm(goodInput);
  const { posts, errors } = extractStructured(payload);
  assert.deepEqual(errors, []);
  assert.equal(posts[0].preset_minutes, 180);
});

test('申请表用「小时」显示，空项显示破折号，能力要求显示不限', () => {
  const { payload } = validatePlanForm({
    ...goodInput,
    posts: [{ name: '场地清理', duties: '清理与还原', capacity: 3, hours: 1, requirements: '' }]
  });
  const doc = renderPlanDocument(payload, {
    applicantName: '甲', applicantNo: '20240001', applicantClass: '一班',
    version: 1, submittedAt: '2026-12-11T11:00:00.000Z'
  });
  assert.ok(doc.includes('| 1 小时 |'), '120 分钟应显示为 1 小时');
  assert.ok(doc.includes('| 不限 |'));
  assert.ok(doc.includes('| 活动分类 | 校园劳动 |'));
  assert.ok(!doc.includes('undefined'));
  assert.ok(!doc.includes('null'));
  assert.ok(!/\d+\s*分钟/.test(doc), '申请表不应出现分钟，单位统一为小时');
});

test('申请表明示「不是参加即得」', () => {
  const { payload } = validatePlanForm(goodInput);
  const doc = renderPlanDocument(payload, {});
  assert.ok(doc.includes('不是参加即得'));
});

test('字段定义完整：每个字段都有标签、类型、帮助文本', () => {
  for (const f of PLAN_FIELDS) {
    assert.ok(f.key && f.label && f.type, `字段定义不完整：${JSON.stringify(f)}`);
    assert.ok(typeof f.help === 'string' && f.help.length > 4, `${f.label} 缺少面向新手的说明`);
  }
  for (const f of POST_FIELDS) {
    assert.ok(f.key && f.label, `岗位子字段定义不完整：${JSON.stringify(f)}`);
  }
});

test('开始时间不能早于当前时间（now 由参数传入，不依赖真实时钟）', () => {
  const now = Date.parse('2027-01-10T00:00:00+08:00');
  const past = validatePlanForm(
    { ...goodInput, start_at: '2027-01-09T09:00', end_at: '2027-01-09T12:00' }, { now });
  assert.ok(past.errors.some((e) => e.includes('不能早于当前时间')));

  const future = validatePlanForm(
    { ...goodInput, start_at: '2027-01-11T09:00', end_at: '2027-01-11T12:00' }, { now });
  assert.equal(future.errors.filter((e) => e.includes('不能早于')).length, 0);

  const reversed = validatePlanForm(
    { ...goodInput, start_at: '2027-01-11T12:00', end_at: '2027-01-11T09:00' }, { now });
  assert.ok(reversed.errors.some((e) => e.includes('必须晚于开始时间')));
});
