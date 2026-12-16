// 活动方案导出为 .docx
// 为什么单独有这个文件：老师可能要批注、改字，PDF 改不动。
// 依赖 docx（纯 JS，无原生编译）。格式固定为 A4、表格版式，与其他导出保持一致。
import {
  Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell,
  WidthType, AlignmentType, BorderStyle, VerticalAlign
} from 'docx';

const dash = (v) => (v === null || v === undefined || v === '' ? '—' : String(v));

const CATEGORY_NAMES = {
  venue_ops: '场馆运营维护', social_practice: '社会文化实践', campus_labor: '校园劳动', other: '其他'
};
const categoryText = (code) => CATEGORY_NAMES[code] ?? dash(code);

const fmtTime = (v) => {
  if (!v) return '—';
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return String(v);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

const hoursText = (minutes) => {
  if (!Number.isInteger(minutes)) return '—';
  const h = minutes / 60;
  return Number.isInteger(h) ? `${h} 小时` : `${Number(h.toFixed(2))} 小时`;
};

const FONT = '宋体';
const SIZE_BODY = 22;   // 半磅值：22 = 11pt
const SIZE_SMALL = 18;  // 9pt

// 岗位表列宽（百分比，合计 100）。老师定稿前先用这一组。
// 格式最终由老师定，届时只改这里的数字，不动其他地方。
const POST_WIDTHS = {
  name: 18, duties: 26, requirements: 18, capacity: 8, hours: 12, period: 18
};

const run = (text, opts = {}) => new TextRun({
  text: String(text ?? ''),
  font: FONT,
  size: opts.size ?? SIZE_BODY,
  bold: opts.bold ?? false,
  color: opts.color ?? '000000'
});

const para = (text, opts = {}) => new Paragraph({
  alignment: opts.alignment,
  spacing: { before: opts.before ?? 0, after: opts.after ?? 60, line: 300 },
  children: [run(text, opts)]
});

const cell = (text, { width, bold = false, align, shade } = {}) => new TableCell({
  width: width ? { size: width, type: WidthType.PERCENTAGE } : undefined,
  shading: shade ? { fill: shade } : undefined,
  verticalAlign: VerticalAlign.CENTER,
  margins: { top: 80, bottom: 80, left: 120, right: 120 },
  children: [new Paragraph({
    alignment: align,
    spacing: { before: 0, after: 0, line: 280 },
    children: [run(text, { bold, size: SIZE_SMALL })]
  })]
});

const borders = {
  top: { style: BorderStyle.SINGLE, size: 4, color: 'AAAAAA' },
  bottom: { style: BorderStyle.SINGLE, size: 4, color: 'AAAAAA' },
  left: { style: BorderStyle.SINGLE, size: 4, color: 'AAAAAA' },
  right: { style: BorderStyle.SINGLE, size: 4, color: 'AAAAAA' },
  insideHorizontal: { style: BorderStyle.SINGLE, size: 4, color: 'CCCCCC' },
  insideVertical: { style: BorderStyle.SINGLE, size: 4, color: 'CCCCCC' }
};

const sectionTitle = (text) => new Paragraph({
  spacing: { before: 280, after: 120, line: 300 },
  border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: '999999', space: 2 } },
  children: [run(text, { size: 24 })]
});

/** 生成 .docx 二进制。返回 Buffer，由调用方写入文件或作为下载响应体。 */
export async function renderPlanDocx(payload, meta = {}) {
  const posts = Array.isArray(payload.posts) ? payload.posts : [];

  const kvRows = [
    ['活动主题', dash(payload.title)],
    ['活动分类', categoryText(payload.category)],
    ['申请人', dash(meta.applicantName)],
    ['学号', dash(meta.applicantNo)],
    ['班级', dash(meta.applicantClass)],
    ['联系电话', dash(payload.contact_phone)],
    ['开始时间', fmtTime(payload.start_at)],
    ['结束时间', fmtTime(payload.end_at)],
    ['活动场地', dash(payload.place)],
    ['场地说明', dash(payload.place_note)],
    ['指导老师', dash(meta.guideTeacherName)],
    ['参与者名额', `${dash(payload.participant_capacity)} 人`],
    ['方案版本', dash(meta.version)],
    ['提交时间', fmtTime(meta.submittedAt)]
  ].map(([k, v]) => new TableRow({
    children: [cell(k, { width: 26, shade: 'F5F5F5' }), cell(v, { width: 74 })]
  }));

  const postRows = [
    new TableRow({
      tableHeader: true,
      children: [
        cell('岗位', { width: POST_WIDTHS.name, bold: true, shade: 'F0F0F0' }),
        cell('职责范围', { width: POST_WIDTHS.duties, bold: true, shade: 'F0F0F0' }),
        cell('能力要求', { width: POST_WIDTHS.requirements, bold: true, shade: 'F0F0F0' }),
        cell('人数', { width: POST_WIDTHS.capacity, bold: true, shade: 'F0F0F0', align: AlignmentType.RIGHT }),
        cell('劳动时', { width: POST_WIDTHS.hours, bold: true, shade: 'F0F0F0', align: AlignmentType.RIGHT }),
        cell('工作时段', { width: POST_WIDTHS.period, bold: true, shade: 'F0F0F0' })
      ]
    }),
    ...posts.map((p) => {
      const period = p.work_start || p.work_end
        ? `${dash(p.work_start)} – ${dash(p.work_end)}`
        : '与活动同期';
      return new TableRow({
        children: [
          cell(dash(p.name), { width: POST_WIDTHS.name }),
          cell(dash(p.duties), { width: POST_WIDTHS.duties }),
          cell(p.requirements ? p.requirements : '不限', { width: POST_WIDTHS.requirements }),
          cell(dash(p.capacity), { width: POST_WIDTHS.capacity, align: AlignmentType.RIGHT }),
          cell(hoursText(p.preset_minutes), { width: POST_WIDTHS.hours, align: AlignmentType.RIGHT }),
          cell(period, { width: POST_WIDTHS.period })
        ]
      });
    })
  ];

  const children = [
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { before: 0, after: 80, line: 320 },
      children: [run('活动方案申请表', { size: 34 })]
    }),
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { before: 0, after: 240, line: 260 },
      children: [run('本表由系统按提交内容生成，不是手工撰写', { size: SIZE_SMALL, color: '666666' })]
    }),

    sectionTitle('一、基本信息'),
    new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, borders, rows: kvRows }),

    sectionTitle('二、活动内容'),
    para(`背景与目的：${dash(payload.background)}`, { after: 120 }),
    para(`内容与形式：${dash(payload.content)}`, { after: 120 }),
    para(`活动流程：${dash(payload.process)}`, { after: 120 }),

    sectionTitle('三、劳动岗位'),
    new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, borders, rows: postRows }),
    para('岗位劳动时为方案给定的预设值，最终认定以签到签退记录与审核结果为准，不是参加即得。',
      { size: SIZE_SMALL, color: '666666', before: 80, after: 200 }),

    sectionTitle('四、其他'),
    para(`物资与预算：${dash(payload.materials)}`, { after: 100 }),
    para(`安全与应急：${dash(payload.safety)}`, { after: 100 }),
    para(`预期成果：${dash(payload.outcomes)}`, { after: 100 }),

    new Paragraph({
      spacing: { before: 400, after: 0 },
      border: { top: { style: BorderStyle.SINGLE, size: 4, color: 'CCCCCC', space: 4 } },
      children: [run(`版本 ${dash(meta.version)} · 导出时间 ${fmtTime(new Date().toISOString())}`,
        { size: 16, color: '888888' })]
    })
  ];

  const doc = new Document({
    creator: 'GBU Process Copilot',
    title: `活动方案 ${dash(payload.title)}`,
    sections: [{
      properties: { page: { margin: { top: 1020, bottom: 1020, left: 900, right: 900 } } },
      children
    }]
  });

  return Packer.toBuffer(doc);
}
