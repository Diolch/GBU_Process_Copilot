// 生成样例文件，用于检查导出效果（不参与运行时）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderPlanDocx } from '../modules/plan-docx.mjs';
import { renderPlanHtml } from '../modules/plan-export.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(here, '..', 'docs');

const payload = {
  title: '校园绿化带除草与养护',
  category: null,
  contact_phone: '138 0000 0000',
  background: '校园实践园东侧的绿化带自入秋后杂草丛生，枯枝堆积影响观感，也影响后续补种。希望通过一次集中作业恢复基本面貌，同时让参与者了解常见地被植物的养护方法。',
  content: '分为除草、修剪、补种三组轮换作业，每组配一名引导人员。除草组负责清理人行道两侧杂草；修剪组负责剪除枯枝并集中堆放；补种组负责在裸露地块补种地被植物。',
  process: '08:45 实践园入口集合签到 → 09:00 分组、发放工具与手套 → 09:15 各组作业 → 11:30 回收工具、集中清运 → 11:45 签退、解散',
  start_at: '2027-01-12T09:00',
  end_at: '2027-01-12T12:00',
  place: '校园实践园东侧绿化带',
  participant_capacity: 30,
  posts: [
    { name: '现场引导', duties: '引导参与者到达指定作业区，维持现场秩序，处理临时问询', requirements: '表达清楚，能持续站立', capacity: 2, preset_minutes: 180, work_start: '08:45', work_end: '11:45' },
    { name: '物资搬运与清点', duties: '搬运工具与物资到场，按组发放，结束后回收清点', requirements: '能搬运 10 公斤物品', capacity: 2, preset_minutes: 210, work_start: '08:30', work_end: '12:00' },
    { name: '场地清理与收尾', duties: '清理作业区垃圾，还原设施，检查遗留物品', requirements: null, capacity: 3, preset_minutes: 90, work_start: '11:30', work_end: '13:00' }
  ],
  materials: '手套 40 副、垃圾袋 20 个、修枝剪 6 把（现有）、饮用水 2 箱。预计支出 200 元，由学院活动经费列支。',
  safety: '作业前提醒佩戴手套，禁止使用修枝剪嬉闹。现场配备急救包，若有人划伤立即清洗包扎并联系校医院。雨天顺延。',
  outcomes: '恢复绿化带基本面貌，形成一份地被植物养护记录，供后续活动参考。'
};

const meta = {
  applicantName: '卢方子琨',
  applicantNo: '20240001',
  applicantClass: '数学与应用数学 1 班',
  version: 1,
  submittedAt: '2026-12-11T11:20:00.000Z'
};

const docx = await renderPlanDocx(payload, meta);
const docxPath = path.join(outDir, '样例_活动方案.docx');
fs.writeFileSync(docxPath, docx);

const htmlPath = path.join(outDir, '样例_活动方案_可打印.html');
fs.writeFileSync(htmlPath, renderPlanHtml(payload, meta), 'utf8');

console.log('docx:', docxPath, docx.length, 'bytes');
console.log('html:', htmlPath, fs.statSync(htmlPath).size, 'bytes');
