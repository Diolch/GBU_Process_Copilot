// 规则配置后台
//
// 规则表的存在意义是「学校改口只改配置，不改代码」。所以这一页必须做到三件事：
//   1. 每条规则说清它管什么、现在是什么、依据是谁说的；
//   2. 改之前就知道会不会生效——代码没在读的规则要明确标出来，
//      否则管理员改完发现行为没变，会以为系统坏了（或者坏了却以为改好了）；
//   3. 类型不对、正则写坏了要当场拒，不能存进去等运行时炸。
//
// 生效与否不是靠猜：USED_BY_CODE 是人工核对过的清单，并由单测反查源码里的
// db.rule('...') 调用——谁删了读规则的那行代码，测试就会报出来。

import { ensure, nowIso, AppError } from '../core/db.mjs';
import { hasRole } from './applications.mjs';
import { DEFAULT_RULES } from './rules-default.mjs';

/** 每条规则的中文名与一句话说明（界面显示用，不显示内部键名给非必要场合）。 */
const META = {
  'security.force_password_change': ['首次登录必须改密', '打开后，用初始密码的账号必须先改密才能做别的事'],
  'password.min_length': ['密码最短长度', '同时不允许纯数字密码'],
  'school.timezone_offset': ['学校时区偏移', '表单填的本地时间按此偏移换算；写错会整体偏几小时'],
  'enrollment.worker_close_hours_before_start': ['工作人员报名截止（开始前几小时）', '到点后学生不能再报名工作人员岗位；给负责人留出录取时间'],
  'enrollment.participant_close_hours_before_start': ['参与者报名截止（开始前几小时）', '到点后学生不能再报名参与者；与工作人员截止分别生效'],
  'activity.publish_minimum_lead_minutes': ['发布最短提前量（分钟）', '发布时到报名截止至少保留这么多分钟'],
  'activity.revise_deadline_hours': ['开始前多久禁止改时间地点', '只约束负责人改时间地点，不影响学生报名'],
  'activity.cancel_deadline_hours': ['活动最晚提前多久可取消', '过了这个时点负责人不能取消活动'],
  'activity.schedule_adjust_limit': ['调整时间/场地次数上限', '用尽后只能取消活动重新申请'],
  'place.code_pattern': ['场地编号格式（旧配置）', '仅保留历史配置，活动场地不再受此规则限制'],
  'place.conflict_boundary': ['场地重叠边界', 'half_open=前一场结束时刻可作为后一场开始时刻'],
  'labor_time.unit_hours': ['劳动时最小单位（小时）', '表单步长与校验都从这里读'],
  'labor_time.form_input': ['劳动时表单填写方式', 'hours=填数字，单位由界面显示'],
  'academic_year.start_month': ['学年起始月', '9 表示 9 月 1 日起算新学年'],
  'academic_year.start_day': ['学年起始日', ''],
  'absence.auto_zero': ['缺席自动记 0', ''],
  'absence.penalty': ['缺席惩罚', ''],
  'substitute.inherit': ['替班继承劳动时', '顶替者按被顶替者的劳动时计'],
  'substitute.scope': ['替班适用范围', ''],
  'plan.required.materials': ['方案：物资清单必填', ''],
  'plan.required.safety': ['方案：安全措施必填', ''],
  'plan.required.outcomes': ['方案：预期成果必填', ''],
  'plan.contact_phone.required': ['方案：联系电话必填', ''],
  'export.detail_include_pending': ['明细导出含未记录条目', '必须保持关闭：导出只含已正式记录的条目'],
  'review.approver_role': ['劳动时批准人', '当前代码固定为管理员，改这一项不生效'],
  'evidence.delete_after_minutes': ['佐证图片审核后删除延迟（分钟）', '通过后经过这么多分钟删原图，文字与哈希保留'],
  'enrollment.auto_backfill': ['已录取者退出后自动递补', '当前代码一律自动递补，不看这一项'],
  'checkin.open_before': ['签到默认提前开放（分钟）', '签到默认在活动开始前这么多分钟开放'],
  'checkin.open_after': ['签到默认延后截止（分钟）', '签到默认可延续到活动结束后这么多分钟'],
  'checkin.close_before': ['签退默认提前开放（分钟）', '签退默认在活动结束前这么多分钟开放'],
  'checkin.close_after': ['签退默认延后截止（分钟）', '签退默认可延续到活动结束后这么多分钟'],
  'checkin.max_window': ['签到/签退放宽上限（分钟）', '负责人对单个活动覆盖窗口时，前后各方向都不得超过这个上限']
};

/**
 * 代码里真的在读的规则键。
 * 与源码对不上就会被 tests/rules-admin.test.mjs 拦下，不会悄悄过期。
 */
export const USED_BY_CODE = new Set([
  'security.force_password_change',
  'password.min_length',
  'school.timezone_offset',
  'enrollment.worker_close_hours_before_start',
  'enrollment.participant_close_hours_before_start',
  'activity.publish_minimum_lead_minutes',
  'activity.revise_deadline_hours',
  'activity.cancel_deadline_hours',
  'activity.schedule_adjust_limit',
  'labor_time.unit_hours',
  'absence.auto_zero',
  'academic_year.start_month',
  'academic_year.start_day',
  'plan.required.materials',
  'plan.required.outcomes',
  'evidence.delete_after_minutes',
  'checkin.open_before',
  'checkin.open_after',
  'checkin.close_before',
  'checkin.close_after',
  'checkin.max_window'
]);

const STATUS_TEXT = {
  confirmed: '已确认',
  product_default: '产品默认',
  unconfirmed: '待确认'
};

const defaultsByKey = new Map(DEFAULT_RULES.map((r) => [r.key, r]));

/** 值类型：布尔 / 数字 / 文本。待确认（null）的按文本处理，由管理员填。 */
function typeOf(value) {
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'string') return 'text';
  return 'text';
}

function parseValue(raw) {
  if (raw === null || raw === undefined) return null;
  try { return JSON.parse(raw); } catch { return raw; }
}

/** 界面展示用的短文本：布尔显示「开/关」，待确认显示「未设定」。 */
function displayOf(value, type) {
  if (value === null || value === undefined) return '未设定';
  if (type === 'boolean') return value ? '开' : '关';
  return String(value);
}

export function listRules(db, actor) {
  ensure(hasRole(db, actor.id, 'admin'), '只有管理员可以查看规则配置', 403, 'NOT_ADMIN');
  const rows = db.all('SELECT * FROM rules ORDER BY key');
  const byKey = new Map(rows.map((r) => [r.key, r]));
  const keys = [...new Set([...rows.map((r) => r.key), ...DEFAULT_RULES.map((r) => r.key)])];

  return keys.filter(key => key !== 'activity.guide_teacher_required').map((key) => {
    const row = byKey.get(key);
    const def = defaultsByKey.get(key);
    const value = row ? parseValue(row.value) : def?.value ?? null;
    const type = typeOf(def?.value ?? value);
    const status = row?.status ?? def?.status ?? 'unconfirmed';
    const [label, hint] = META[key] ?? [key, ''];
    const used = USED_BY_CODE.has(key);
    return {
      key, label, hint, type, value,
      valueText: displayOf(value, type),
      status,
      statusText: STATUS_TEXT[status] ?? status,
      used,
      source: row?.source ?? def?.source ?? null,
      note: def?.note ?? null,
      defaultValue: def?.value ?? null,
      version: row?.version ?? 1,
      updatedAt: row?.updated_at ?? null,
      updatedBy: row?.updated_by ?? null,
      // 没被代码读的规则，界面上标出来：改了不生效
      warning: used ? null : '这条规则目前没有代码在读，改了不会改变系统行为'
    };
  });
}

/**
 * 改一条规则的当前值。
 * 只改「值」，不改「依据」（source）——依据是当初谁说的，不该被后来的操作覆盖。
 * 状态改为 confirmed：这是管理员显式确认过的值，不再只是产品默认。
 */
export function updateRule(db, actor, { key, value } = {}) {
  ensure(hasRole(db, actor.id, 'admin'), '只有管理员可以修改规则', 403, 'NOT_ADMIN');
  ensure(typeof key === 'string' && key, '缺少规则名', 400, 'KEY_REQUIRED');
  ensure(key !== 'activity.guide_teacher_required', '指导老师必填是固定业务规则，不可配置', 400, 'FIXED_BUSINESS_RULE');
  const def = defaultsByKey.get(key);
  ensure(def, `没有这条规则：${key}`, 404, 'RULE_NOT_FOUND');

  const type = typeOf(def.value);
  let next = value;

  if (type === 'boolean') {
    ensure(typeof value === 'boolean', `${META[key]?.[0] ?? key} 只能填「开」或「关」`, 400, 'BAD_TYPE');
  } else if (type === 'number') {
    next = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    ensure(typeof next === 'number' && Number.isFinite(next), `${META[key]?.[0] ?? key} 要填数字`, 400, 'BAD_TYPE');
    // 默认值是整数时要求整数：0.5 位的规则与「3.5 个岗位」都不该通过
    if (Number.isInteger(def.value)) {
      ensure(Number.isInteger(next), `${META[key]?.[0] ?? key} 要填整数`, 400, 'BAD_TYPE');
    }
    if (key === 'password.min_length') ensure(next >= 6 && next <= 64, '密码最短长度应在 6–64 之间', 400, 'OUT_OF_RANGE');
    if (key.endsWith('_close_hours_before_start')) {
      ensure(next >= 0, `${META[key]?.[0] ?? key} 不能为负数`, 400, 'OUT_OF_RANGE');
    }
    // 签到窗口相关：都是「分钟」的整数，且不能是负数；上限给一个宽松硬顶防止写错
    if (key.startsWith('checkin.')) {
      ensure(Number.isInteger(next) && next >= 0, `${META[key]?.[0] ?? key} 要填非负整数（分钟）`, 400, 'BAD_TYPE');
      ensure(next <= 24 * 60, `${META[key]?.[0] ?? key} 不能超过 1440 分钟`, 400, 'OUT_OF_RANGE');
    }
  } else {
    ensure(value === null || typeof value === 'string', `${META[key]?.[0] ?? key} 要填文字`, 400, 'BAD_TYPE');
    if (value !== null) next = String(value).trim();

    // 这几项有额外约束，写错会在运行时炸，所以在这里先挡住
    if (key === 'school.timezone_offset') {
      ensure(/^[+-]\d{2}:\d{2}$/.test(String(next ?? '')) === true || next === '',
        '时区要写成 +08:00 这样', 400, 'BAD_VALUE');
    }
    if (key === 'place.code_pattern' && next) {
      try { new RegExp(next); } catch {
        throw new AppError('BAD_VALUE', '场地格式不是合法的正则表达式，例如 ^[A-Z]\\d{3}$', 400);
      }
    }
    if (key === 'place.conflict_boundary') {
      ensure(['half_open', 'closed'].includes(String(next)), '重叠边界只能是 half_open 或 closed', 400, 'BAD_VALUE');
    }
    if (key === 'labor_time.form_input') {
      ensure(['hours', 'minutes'].includes(String(next)), '填写方式只能是 hours 或 minutes', 400, 'BAD_VALUE');
    }
  }

  return db.tx(() => {
    const at = nowIso();
    const before = db.one('SELECT value, version FROM rules WHERE key = ?', key);
    const json = JSON.stringify(next);
    if (before) {
      db.run(
        `UPDATE rules SET value = ?, status = 'confirmed', version = version + 1, updated_at = ?, updated_by = ?
          WHERE key = ?`,
        json, at, actor.id, key
      );
    } else {
      db.run(
        `INSERT INTO rules(key, value, status, source, version, updated_at, updated_by)
         VALUES(?,?,'confirmed',?,1,?,?)`,
        key, json, def.source ?? null, at, actor.id
      );
    }
    db.audit({
      actorId: actor.id, action: 'rule.update', targetType: 'rule', targetId: null,
      detail: { key, before: before ? parseValue(before.value) : null, after: next }
    });
    return { key, value: next, valueText: displayOf(next, type), version: (before?.version ?? 0) + 1 };
  });
}

/** 恢复默认：把值改回出厂设置，仍记为一次修改（有痕）。 */
export function resetRule(db, actor, { key } = {}) {
  ensure(hasRole(db, actor.id, 'admin'), '只有管理员可以重置规则', 403, 'NOT_ADMIN');
  ensure(key !== 'activity.guide_teacher_required', '指导老师必填是固定业务规则，不可配置', 400, 'FIXED_BUSINESS_RULE');
  const def = defaultsByKey.get(key);
  ensure(def, `没有这条规则：${key}`, 404, 'RULE_NOT_FOUND');

  return db.tx(() => {
    const at = nowIso();
    const before = db.one('SELECT value, version FROM rules WHERE key = ?', key);
    db.run(
      `INSERT INTO rules(key, value, status, source, version, updated_at, updated_by)
       VALUES(?,?,?,?,1,?,?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, status = excluded.status,
         version = rules.version + 1, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      key, JSON.stringify(def.value), def.status, def.source ?? null, at, actor.id
    );
    db.audit({
      actorId: actor.id, action: 'rule.reset', targetType: 'rule', targetId: null,
      detail: { key, before: before ? parseValue(before.value) : null, after: def.value }
    });
    return { key, value: def.value, status: def.status };
  });
}
