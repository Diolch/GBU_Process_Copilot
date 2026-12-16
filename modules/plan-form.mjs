// 活动方案表单：字段定义 → 表单渲染 / 提交校验 / 申请表生成
// 三处共用一份定义，避免「表单改了、模板没改」这类不一致。
//
// 时长口径（2026-12-11 博士）：以 0.5 小时为单位，负责人只填数字，单位由界面显示。
// 粒度存在规则 labor_time.unit_hours 里，学校改口只改配置，不改这里。
//
// required 可由规则覆盖（options.requiredOverrides），用于「学校确认必填后再收紧」的场景。
import { extractStructured, DEFAULT_UNIT_HOURS } from './plan-extract.mjs';

export const PLAN_FIELDS = [
  {
    key: 'title', label: '活动主题', type: 'text', required: true, max: 60,
    help: '一句话说清做什么。不要写「有意义的活动」这类看不出内容的话。'
  },
  {
    key: 'category', label: '活动分类', type: 'category', required: true,
    help: '四选一：场馆运营维护、社会文化实践、校园劳动、其他。必选，不能空。'
  },
  {
    key: 'contact_phone', label: '联系电话', type: 'tel', required: true, max: 20,
    help: '只给审核员看，不会展示给学生。填能联系到你的号码。'
  },
  {
    key: 'background', label: '活动背景与目的', type: 'textarea', required: true, max: 800,
    help: '为什么办这个活动、想解决什么问题。写具体，别抄文件。'
  },
  {
    key: 'content', label: '活动内容与形式', type: 'textarea', required: true, max: 800,
    help: '具体做什么、怎么组织、分几组。'
  },
  {
    key: 'process', label: '活动流程', type: 'textarea', required: true, max: 1200,
    help: '按时间顺序写，必须包含集合、签到、签退、解散这几个环节——签到签退决定劳动时能不能被认定。'
  },
  {
    key: 'start_at', label: '开始时间', type: 'datetime', required: true,
    help: '精确到分钟。发布时必须有时间。'
  },
  {
    key: 'end_at', label: '结束时间', type: 'datetime', required: true,
    help: '必须晚于开始时间。'
  },
  {
    key: 'place', label: '活动场地', type: 'text', required: true, max: 40,
    help: '填场地编号，如 B205；校外场地写具体地点名称。学校尚未定编号格式，暂不校验格式。'
  },
  {
    key: 'place_note', label: '场地说明（选填）', type: 'text', required: false, max: 120,
    help: '给学生看的补充，例如「东门进，三楼左转」。选填，留空不影响。'
  },
  {
    key: 'guide_teacher_id', label: '指导老师', type: 'teacher', required: true,
    help: '必须从系统内有效教师账号中选择，含具备学工权限的教师。'
  },
  {
    key: 'participant_capacity', label: '参与者名额', type: 'number', required: true, min: 1, max: 500,
    help: '预计有多少学生参加（不含工作人员）。'
  },
  {
    key: 'posts', label: '劳动岗位', type: 'posts', required: true,
    help: '至少一个岗位。每个岗位填名称、职责、人数、劳动时；劳动时只填数字，单位由系统显示。'
  },
  {
    key: 'materials', label: '物资与预算', type: 'textarea', required: false, max: 600,
    ruleKey: 'plan.required.materials',
    help: '需要买什么、大概多少钱、谁出。必填与否学校未定，暂时可以不填。'
  },
  {
    key: 'safety', label: '安全与应急', type: 'textarea', required: false, max: 600,
    ruleKey: 'plan.required.safety',
    help: '可能出现什么意外、怎么处理、找谁。建议填，目前不强制。'
  },
  {
    key: 'outcomes', label: '预期成果', type: 'textarea', required: false, max: 600,
    ruleKey: 'plan.required.outcomes',
    help: '办完能留下什么，例如整理出的资料、修缮的场地、形成的记录。'
  }
];

/** 岗位行的子字段定义。能力要求明确标「选填」，避免被当成漏填。 */
export const POST_FIELDS = [
  { key: 'name', label: '岗位名称', required: true, help: '不要与其他岗位重名' },
  { key: 'duties', label: '职责范围', required: true, help: '具体做什么，不要写「协助活动开展」' },
  { key: 'requirements', label: '能力要求（选填）', required: false, help: '留空表示不限，不是没填完' },
  { key: 'capacity', label: '人数', type: 'number', required: true, min: 1, help: '本岗位需要几个人' },
  { key: 'hours', label: '劳动时', type: 'number', unit: '小时', step: 0.5, required: true, min: 0.5,
    help: '只填数字，单位由系统显示。默认以 0.5 小时为最小步长' }
];

/** 校验表单。options.unitHours 控制时长粒度；options.requiredOverrides 覆盖必填项。 */
export function validatePlanForm(input, options = {}) {
  const unitHours = Number.isFinite(options.unitHours) && options.unitHours > 0
    ? options.unitHours
    : DEFAULT_UNIT_HOURS;
  const overrides = options.requiredOverrides || {};

  const errors = [];
  const warnings = [];
  const payload = {};

  for (const field of PLAN_FIELDS) {
    const raw = input?.[field.key];
    const value = typeof raw === 'string' ? raw.trim() : raw;

    if (field.type === 'posts') {
      if (!Array.isArray(value) || value.length === 0) {
        errors.push('劳动岗位：至少需要一个岗位');
        continue;
      }
      // 岗位校验只在一处：交给提取器，避免两套规则各说各话
      const extracted = extractStructured({ posts: value }, { unitHours });
      errors.push(...extracted.errors);
      warnings.push(...extracted.warnings);
      payload.posts = extracted.posts;
      continue;
    }

    const required = field.ruleKey && Object.prototype.hasOwnProperty.call(overrides, field.ruleKey)
      ? Boolean(overrides[field.ruleKey])
      : field.required;

    const empty = value === undefined || value === null || value === '';
    if (required && empty) {
      errors.push(`${field.label}：必填`);
      continue;
    }
    if (empty) { payload[field.key] = null; continue; }

    if ((field.type === 'text' || field.type === 'textarea' || field.type === 'tel') && typeof value === 'string') {
      if (field.max && value.length > field.max) {
        errors.push(`${field.label}：超过 ${field.max} 字，当前 ${value.length} 字`);
      }
    }
    if (field.type === 'number') {
      const n = Number(value);
      if (!Number.isInteger(n) || n < field.min || n > field.max) {
        errors.push(`${field.label}：需要 ${field.min}–${field.max} 之间的整数`);
        continue;
      }
      payload[field.key] = n;
      continue;
    }
    // 指导老师固定必填；具体教师账号有效性由业务层查询数据库验证。
    if (field.type === 'teacher') {
      const n = Number(value);
      if (!Number.isInteger(n) || n <= 0) {
        errors.push(`${field.label}：需从老师列表中选取有效教师`);
        continue;
      }
      payload[field.key] = n;
      continue;
    }
    if (field.type === 'datetime' && Number.isNaN(Date.parse(value))) {
      errors.push(`${field.label}：时间格式无法识别`);
      continue;
    }
    payload[field.key] = typeof value === 'string' ? value.trim() : value;
  }

  if (payload.start_at && payload.end_at && Date.parse(payload.end_at) <= Date.parse(payload.start_at)) {
    errors.push('结束时间：必须晚于开始时间');
  }

  // 时间不能在过去的时刻上办活动。
  // 允许 60 秒误差，避免「刚好填现在这一分钟」被时钟差挡住。
  // options.now 可传入，测试不依赖真实时钟——否则这些用例过几天就会自己红。
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  if (payload.start_at && Date.parse(payload.start_at) < now - 60_000) {
    errors.push('开始时间：不能早于当前时间，请选一个还没开始的时间');
  }

  return { errors, warnings, payload, unitHours };
}

const dash = (v) => (v === null || v === undefined || v === '' ? '—' : String(v));

// 活动分类固定四项（与 core/migrations/014_categories.sql 对应），用于文档展示中文名。
const CATEGORY_NAMES = {
  venue_ops: '场馆运营维护',
  social_practice: '社会文化实践',
  campus_labor: '校园劳动',
  other: '其他'
};
const categoryText = (code) => CATEGORY_NAMES[code] ?? dash(code);

const fmtTime = (v) => {
  if (!v) return '—';
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return String(v);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

/** 分钟 → 以「小时」显示，不带小数点噪音（3 小时、2.5 小时）。 */
const hoursText = (minutes) => {
  if (!Number.isInteger(minutes)) return '—';
  const h = minutes / 60;
  return Number.isInteger(h) ? `${h} 小时` : `${Number(h.toFixed(2))} 小时`;
};

/** 按固定版式生成申请表（Markdown，可预览、可打印、可导出）。 */
export function renderPlanDocument(payload, meta = {}) {
  const lines = [];
  lines.push('# 活动方案申请表');
  lines.push('');
  lines.push('> 本表由系统按提交内容生成，不是手工撰写。');
  lines.push('');

  lines.push('## 一、基本信息');
  lines.push('');
  lines.push('| 项目 | 内容 |');
  lines.push('| --- | --- |');
  lines.push(`| 活动主题 | ${dash(payload.title)} |`);
  lines.push(`| 活动分类 | ${categoryText(payload.category)} |`);
  lines.push(`| 申请人 | ${dash(meta.applicantName)} |`);
  lines.push(`| 学号 | ${dash(meta.applicantNo)} |`);
  lines.push(`| 班级 | ${dash(meta.applicantClass)} |`);
  lines.push(`| 联系电话 | ${dash(payload.contact_phone)} |`);
  lines.push(`| 开始时间 | ${fmtTime(payload.start_at)} |`);
  lines.push(`| 结束时间 | ${fmtTime(payload.end_at)} |`);
  lines.push(`| 活动场地 | ${dash(payload.place)} |`);
  lines.push(`| 场地说明 | ${dash(payload.place_note)} |`);
  lines.push(`| 指导老师 | ${dash(meta.guideTeacherName)} |`);
  lines.push(`| 参与者名额 | ${dash(payload.participant_capacity)} 人 |`);
  lines.push(`| 版本 | ${dash(meta.version)} |`);
  lines.push(`| 提交时间 | ${fmtTime(meta.submittedAt)} |`);
  lines.push('');

  lines.push('## 二、活动内容');
  lines.push('');
  lines.push(`**背景与目的**：${dash(payload.background)}`);
  lines.push('');
  lines.push(`**内容与形式**：${dash(payload.content)}`);
  lines.push('');
  lines.push(`**活动流程**：${dash(payload.process)}`);
  lines.push('');

  lines.push('## 三、劳动岗位');
  lines.push('');
  const posts = Array.isArray(payload.posts) ? payload.posts : [];
  if (posts.length === 0) {
    lines.push('（未设置岗位）');
  } else {
    lines.push('| 岗位 | 职责范围 | 能力要求 | 人数 | 劳动时 | 工作时段 |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const p of posts) {
      const period = p.work_start || p.work_end
        ? `${dash(p.work_start)} – ${dash(p.work_end)}`
        : '与活动同期';
      lines.push(
        `| ${dash(p.name)} | ${dash(p.duties)} | ${p.requirements ? p.requirements : '不限'} | ${dash(p.capacity)} | ${hoursText(p.preset_minutes)} | ${period} |`
      );
    }
  }
  lines.push('');
  lines.push('> 岗位劳动时为方案给定的预设值，最终认定以签到签退记录与管理员批准结果为准，不是参加即得。');
  lines.push('');

  lines.push('## 四、其他');
  lines.push('');
  lines.push(`**物资与预算**：${dash(payload.materials)}`);
  lines.push('');
  lines.push(`**安全与应急**：${dash(payload.safety)}`);
  lines.push('');
  lines.push(`**预期成果**：${dash(payload.outcomes)}`);
  lines.push('');

  return lines.join('\n');
}
