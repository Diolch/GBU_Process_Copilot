// 方案导出与界面称呼
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderPlanHtml, escapeHtml } from '../modules/plan-export.mjs';
import { roleLabel, actorLabel, stageLabel } from '../modules/labels.mjs';
import { validatePlanForm } from '../modules/plan-form.mjs';

const payload = {
  title: '校园绿化带除草与养护',
  category: 'campus_labor',
  contact_phone: '13800000000',
  background: '实践园杂草较多',
  content: '分三组轮换',
  process: '08:45 签到 → 11:45 签退',
  start_at: '2027-01-12T09:00',
  end_at: '2027-01-12T12:00',
  place: '校园实践园',
  participant_capacity: 30,
  posts: [{ name: '现场引导', duties: '引导与秩序维护', requirements: null, capacity: 2, preset_minutes: 180 }],
  materials: null,
  safety: null,
  outcomes: null
};

const meta = { applicantName: '甲', applicantNo: '20240001', applicantClass: '一班', version: 1, submittedAt: '2026-12-11T11:00:00.000Z' };

test('导出的文档自包含：无脚本、无外部资源', () => {
  const html = renderPlanHtml(payload, meta);
  assert.ok(html.startsWith('<!doctype html>'));
  assert.ok(!/<script/i.test(html), '导出内容不得含脚本');
  assert.ok(!/<link/i.test(html), '不得依赖外部样式');
  assert.ok(!/https?:\/\//.test(html), '不得引用外部地址，离线必须能打开');
});

test('含打印样式与 A4 页面设置，可直接另存为 PDF', () => {
  const html = renderPlanHtml(payload, meta);
  assert.ok(html.includes('@page'));
  assert.ok(html.includes('A4'));
});

test('用户输入被转义，注入内容不会破坏版面', () => {
  const evil = { ...payload, title: '<img src=x onerror=alert(1)>', background: '</td><script>x</script>' };
  const html = renderPlanHtml(evil, meta);
  assert.ok(!html.includes('<img src=x'), '尖括号必须被转义');
  assert.ok(html.includes('&lt;img src=x'));
  assert.equal(escapeHtml('<b>&"'), '&lt;b&gt;&amp;&quot;');
  assert.equal(escapeHtml("'"), '&#39;');
});

test('岗位与基本信息都进入文档，空项显示破折号', () => {
  const html = renderPlanHtml(payload, meta);
  assert.ok(html.includes('现场引导'));
  assert.ok(html.includes('3 小时'));
  assert.ok(html.includes('| 活动类别') === false);
  assert.ok(html.includes('校园实践园'));
  assert.ok(!html.includes('undefined'));
  assert.ok(!html.includes('null'));
});

test('能力要求留空显示不限', () => {
  const html = renderPlanHtml(payload, meta);
  assert.ok(html.includes('不限'));
});

test('导出的文档不含系统角色标签', () => {
  const html = renderPlanHtml(payload, meta);
  assert.ok(!html.includes('管理员'), '用户端文档不得出现系统角色词');
  assert.ok(!html.includes('审核员端'));
});

test('称呼：优先姓名，不把角色词当主语', () => {
  assert.equal(actorLabel({ name: '张伟' }), '张伟');
  assert.equal(actorLabel({ name: '张伟', role: 'reviewer' }, { withRole: true }), '张伟（一级审核人）');
  assert.equal(actorLabel(null), '—');
  assert.ok(!actorLabel({ name: '张伟', role: 'admin' }, { withRole: true }).startsWith('审核老师'));
});

test('流程节点名保留，用于显示进度停在哪', () => {
  assert.equal(stageLabel('first'), '一级审核');
  assert.equal(stageLabel('office'), '学工审核');
  assert.equal(stageLabel('withdrawn'), '已撤销');
  assert.equal(stageLabel('unknown-stage'), '—');
});

test('未知角色返回 null，不凭空造称呼', () => {
  assert.equal(roleLabel('somebody'), null);
});

test('表单校验后的 payload 能直接导出', () => {
  const { payload: p, errors } = validatePlanForm({
    title: '测试活动', category: 'campus_labor', contact_phone: '13800000000', background: 'b', content: 'c',
    process: 'p', start_at: '2027-01-12T09:00', end_at: '2027-01-12T12:00',
    place: '场地', guide_teacher_id: 7, participant_capacity: 10,
    posts: [{ name: '签到', duties: '核对', capacity: 1, hours: 1.5 }]
  });
  assert.deepEqual(errors, []);
  const html = renderPlanHtml(p, meta);
  assert.ok(html.includes('1.5 小时'));
});
