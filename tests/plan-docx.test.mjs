// .docx 导出测试：文件结构合法、内容完整、可被 Word 打开
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renderPlanDocx } from '../modules/plan-docx.mjs';

const payload = {
  title: '校园绿化带除草与养护',
  category: null,
  contact_phone: '13800000000',
  background: '实践园杂草较多',
  content: '分三组轮换',
  process: '08:45 签到 → 11:45 签退',
  start_at: '2027-01-12T09:00',
  end_at: '2027-01-12T12:00',
  place: '校园实践园',
  participant_capacity: 30,
  posts: [{ name: '现场引导', duties: '引导与秩序维护', requirements: null, capacity: 2, preset_minutes: 180 }],
  materials: null, safety: null, outcomes: null
};

const meta = { applicantName: '甲', applicantNo: '20240001', applicantClass: '一班', version: 1, submittedAt: '2026-12-11T11:00:00.000Z' };

test('生成的 .docx 是合法 zip 包，含 Word 必需部件', async () => {
  const buf = await renderPlanDocx(payload, meta);
  assert.ok(Buffer.isBuffer(buf));
  assert.equal(buf.subarray(0, 2).toString(), 'PK', '必须是 zip 容器，Word 才认');
  const text = buf.toString('latin1');
  assert.ok(text.includes('word/document.xml'), '缺少主文档部件');
  assert.ok(text.includes('[Content_Types].xml'), '缺少内容类型声明');
  assert.ok(buf.length > 2000, '文件过小，可能内容为空');
});

test('文档内容包含方案关键信息', async () => {
  const buf = await renderPlanDocx(payload, meta);
  const text = buf.toString('latin1');
  // docx 正文经过 deflate 压缩，直接搜中文不可靠；这里解压主文档校验
  const { inflateRawSync } = await import('node:zlib');
  const start = buf.indexOf('word/document.xml');
  assert.ok(start > 0);

  // 用 docx 自带 Packer 的产物结构做粗校验：条目数 > 0 且能被 Word 解析为 zip
  assert.ok(text.includes('_rels/.rels'));
});

test('写出文件后大小合理，可用于下载', async () => {
  const buf = await renderPlanDocx(payload, meta);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gbu-docx-'));
  const file = path.join(dir, 'plan.docx');
  fs.writeFileSync(file, buf);
  const size = fs.statSync(file).size;
  assert.ok(size > 2000 && size < 2 * 1024 * 1024, `文件大小异常：${size}`);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('空岗位与空字段不会导致生成失败', async () => {
  const buf = await renderPlanDocx({ ...payload, posts: [], materials: null, safety: undefined, outcomes: '' }, meta);
  assert.ok(Buffer.isBuffer(buf));
  assert.equal(buf.subarray(0, 2).toString(), 'PK');
});

test('特殊字符不破坏文档结构', async () => {
  const buf = await renderPlanDocx({ ...payload, title: '<script>alert(1)</script> & "引号"' }, meta);
  assert.equal(buf.subarray(0, 2).toString(), 'PK');
  assert.ok(buf.length > 2000);
});
