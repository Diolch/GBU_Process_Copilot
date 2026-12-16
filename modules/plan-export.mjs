// 活动方案导出：给人看、给老师打印的东西
// 2026-12-11 博士：老师不一定认可「填表格」，申请人可能需要把方案导出后线下沟通。
// 因此方案必须能变成一份自包含的文档：
//   - 无外部依赖（不引字体、不引脚本），离线可开、可直接打印为 PDF
//   - 所有用户输入都转义，避免方案内容里的尖括号破坏版面或注入脚本
//   - 版式固定，不同人导出来的样子一致

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ESCAPES[c]);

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

/** 生成可直接打印 / 另存为 PDF 的完整 HTML。
 *  meta 可含 applicantName / applicantNo / applicantClass / version / submittedAt / activityTitle */
export function renderPlanHtml(payload, meta = {}) {
  const rows = [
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
  ];

  const posts = Array.isArray(payload.posts) ? payload.posts : [];
  const postRows = posts.length === 0
    ? '<tr><td colspan="6" class="empty">未设置岗位</td></tr>'
    : posts.map((p) => {
      const period = p.work_start || p.work_end
        ? `${dash(p.work_start)} – ${dash(p.work_end)}`
        : '与活动同期';
      return `<tr>
        <td>${escapeHtml(dash(p.name))}</td>
        <td>${escapeHtml(dash(p.duties))}</td>
        <td>${escapeHtml(p.requirements ? p.requirements : '不限')}</td>
        <td class="num">${escapeHtml(dash(p.capacity))}</td>
        <td class="num">${escapeHtml(hoursText(p.preset_minutes))}</td>
        <td>${escapeHtml(period)}</td>
      </tr>`;
    }).join('');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>活动方案 ${escapeHtml(dash(payload.title))}</title>
<style>
  @page { size: A4; margin: 18mm 16mm; }
  body { font-family: "Songti SC", "SimSun", "Microsoft YaHei", serif; color: #1a1a1a; font-size: 11pt; line-height: 1.75; margin: 0; }
  h1 { font-size: 17pt; font-weight: normal; text-align: center; margin: 0 0 4mm; letter-spacing: 2px; }
  .sub { text-align: center; font-size: 9pt; color: #666; margin-bottom: 8mm; }
  h2 { font-size: 12pt; font-weight: normal; margin: 7mm 0 3mm; padding-bottom: 2mm; border-bottom: 0.5pt solid #999; }
  table { width: 100%; border-collapse: collapse; font-size: 10pt; }
  th, td { border: 0.5pt solid #bbb; padding: 2mm 2.5mm; text-align: left; vertical-align: top; }
  th { background: #f2f2f2; font-weight: normal; }
  td.num { text-align: right; white-space: nowrap; }
  td.empty { text-align: center; color: #888; }
  table.kv td:first-child { width: 26%; background: #f7f7f7; }
  p.field { margin: 0 0 3mm; }
  p.field b { font-weight: normal; color: #444; }
  .note { margin-top: 3mm; font-size: 9pt; color: #666; }
  footer { margin-top: 10mm; padding-top: 3mm; border-top: 0.5pt solid #ccc; font-size: 8.5pt; color: #888; display: flex; justify-content: space-between; }
</style>
</head>
<body>
<h1>活动方案申请表</h1>
<div class="sub">本表由系统按提交内容生成，不是手工撰写</div>

<h2>一、基本信息</h2>
<table class="kv">
${rows.map(([k, v]) => `<tr><td>${escapeHtml(k)}</td><td>${escapeHtml(v)}</td></tr>`).join('\n')}
</table>

<h2>二、活动内容</h2>
<p class="field"><b>背景与目的：</b>${escapeHtml(dash(payload.background))}</p>
<p class="field"><b>内容与形式：</b>${escapeHtml(dash(payload.content))}</p>
<p class="field"><b>活动流程：</b>${escapeHtml(dash(payload.process))}</p>

<h2>三、劳动岗位</h2>
<table>
<thead><tr><th>岗位</th><th>职责范围</th><th>能力要求</th><th>人数</th><th>劳动时</th><th>工作时段</th></tr></thead>
<tbody>${postRows}</tbody>
</table>
<div class="note">岗位劳动时为方案给定的预设值，最终认定以签到签退记录与审核结果为准，不是参加即得。</div>

<h2>四、其他</h2>
<p class="field"><b>物资与预算：</b>${escapeHtml(dash(payload.materials))}</p>
<p class="field"><b>安全与应急：</b>${escapeHtml(dash(payload.safety))}</p>
<p class="field"><b>预期成果：</b>${escapeHtml(dash(payload.outcomes))}</p>

<footer>
  <span>${escapeHtml(dash(meta.activityTitle || payload.title))}</span>
  <span>版本 ${escapeHtml(dash(meta.version))} · 导出时间 ${escapeHtml(fmtTime(new Date().toISOString()))}</span>
</footer>
</body>
</html>`;
}
