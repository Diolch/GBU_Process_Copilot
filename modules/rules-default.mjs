// 默认规则集：写入 rules 表作为初始值
// 目的：把「可能被学校改口的参数」全部抽出来，改配置不改代码。
// status 三档：
//   confirmed      有依据已确认（可引用到具体卡号或对话日期）
//   product_default 我们定的产品默认，学校可改
//   unconfirmed    尚未确认，值为空；界面显示「待确认」，绝不拿默认值冒充
// ensureRules 只在键不存在时插入，不覆盖管理员后来修改的值。

export const DEFAULT_RULES = [
  {
    key: 'security.force_password_change',
    value: false,
    status: 'product_default',
    source: '博士 2026-12-14：演示阶段去掉强制改密，正式上线前再考虑是否采用',
    note: '改 true 后，统一初始密码的账号必须先改密才能使用其它功能；演示时保持 false'
  },
  {
    key: 'password.min_length',
    value: 8,
    status: 'product_default',
    source: '未定校规，按产品默认取 8 位',
    note: '同时禁止纯数字密码'
  },
  {
    key: 'school.timezone_offset',
    value: '+08:00',
    status: 'product_default',
    source: '博士 2026-12-11：系统面向本校使用，时间按北京时间解释',
    note: '云端容器多为 UTC。表单填的本地时间必须按此偏移解析，否则整体偏 8 小时'
  },
  {
    key: 'enrollment.worker_close_hours_before_start',
    value: 2,
    status: 'product_default',
    source: '2026-12-24：报名截止拆为工作人员/参与者两项，具体时长由管理员在管理台设定',
    note: '工作人员报名在活动开始前这么多小时截止；改这一项只影响之后的报名，不撤销已录取名额'
  },
  {
    key: 'enrollment.participant_close_hours_before_start',
    value: 2,
    status: 'product_default',
    source: '2026-12-24：报名截止拆为工作人员/参与者两项，具体时长由管理员在管理台设定',
    note: '参与者报名在活动开始前这么多小时截止；与工作人员截止分别设置，互不覆盖'
  },
  {
    key: 'activity.publish_minimum_lead_minutes',
    value: 30,
    status: 'product_default',
    source: '博士 2026-12-23：活动发布时，报名截止前至少保留 30 分钟',
    note: '从发布时刻到有效报名截止时刻至少保留这么多分钟；不自动改期，也不改变报名截止规则'
  },
  {
    key: 'activity.revise_deadline_hours',
    value: 24,
    status: 'product_default',
    source: '博士 2026-12-14：活动开始前 24 小时内不允许负责人修改时间或地点',
    note: '只约束负责人改时间地点；报名能否继续由工作人员/参与者两项报名截止规则决定'
  },
  {
    key: 'activity.cancel_deadline_hours',
    value: 24,
    status: 'confirmed',
    source: '博士 2026-12-11 20:40：最晚提前一天，之后不可取消'
  },
  {
    key: 'activity.schedule_adjust_limit',
    value: 2,
    status: 'product_default',
    source: '博士 2026-12-11 20:40：留场地与时间调整权限，限制次数（具体次数未定，暂取 2）',
    note: '每次调整必须记录同意的指导老师与同意时刻；用尽后只能取消活动重新申请'
  },
  {
    key: 'place.code_pattern',
    value: null,
    status: 'unconfirmed',
    source: '博士 2026-12-11 20:40：场地格式待定，可能是 B205 这类编号，也可能是校外地点',
    note: '未确认时不校验格式，只校验非空。学校定下后填正则，例如 ^[A-Z]\\\\d{3}$'
  },
  {
    key: 'place.conflict_boundary',
    value: 'half_open',
    status: 'product_default',
    source: '博士 2026-12-11：未定校规，按产品默认取半开区间',
    note: '前一场结束时刻可作为后一场开始时刻，不算重叠'
  },
  {
    key: 'labor_time.unit_hours',
    value: 0.5,
    status: 'product_default',
    source: '博士 2026-12-11：以 0.5 个小时为单位，不细到分钟',
    note: '若学校改为其他粒度，只需改这一项；表单步长与校验都从这里读'
  },
  {
    key: 'labor_time.form_input',
    value: 'hours',
    status: 'product_default',
    source: '博士 2026-12-11：不用自己填单位，由系统显示',
    note: '表单填数字，单位由界面显示'
  },
  {
    key: 'academic_year.start_month',
    value: 9,
    status: 'confirmed',
    source: '18 卡第 0 节第 4 条：学年 9 月 1 日至次年 8 月 31 日'
  },
  {
    key: 'academic_year.start_day',
    value: 1,
    status: 'confirmed',
    source: '18 卡第 0 节第 4 条：学年 9 月 1 日至次年 8 月 31 日'
  },
  {
    key: 'absence.auto_zero',
    value: true,
    status: 'confirmed',
    source: '博士 2026-12-11：无理由缺勤预记 0 并送审'
  },
  {
    key: 'absence.penalty',
    value: null,
    status: 'unconfirmed',
    source: '博士 2026-12-11：目前无惩罚机制，预留入口',
    note: '预留。启用前需要明确扣减规则与授权，不得自动执行'
  },
  {
    key: 'substitute.inherit',
    value: true,
    status: 'confirmed',
    source: '博士 2026-12-11：替班者按被顶替者的劳动时发，不手填'
  },
  {
    key: 'substitute.scope',
    value: 'worker',
    status: 'confirmed',
    source: '博士 2026-12-11：替班仅适用于工作人员'
  },
  {
    key: 'plan.required.materials',
    value: false,
    status: 'unconfirmed',
    source: '18-A01：正式模板与必填项待学校确认',
    note: '学校确认必填后改为 true，表单自动收紧'
  },
  {
    key: 'plan.required.safety',
    value: false,
    status: 'unconfirmed',
    source: '18-A01：同上'
  },
  {
    key: 'plan.required.outcomes',
    value: false,
    status: 'unconfirmed',
    source: '18-A01：同上'
  },
  {
    key: 'plan.contact_phone.required',
    value: true,
    status: 'product_default',
    source: '09 卡字段清单：联系电话必填，限制可见范围'
  },
  {
    key: 'export.detail_include_pending',
    value: false,
    status: 'confirmed',
    source: '博士 2026-12-11：已提交未审不计入可导出范围'
  },
  {
    key: 'review.approver_role',
    value: 'admin',
    status: 'confirmed',
    source: '博士 2026-12-11：劳动时批准人固定为管理员'
  },
  {
    key: 'evidence.delete_after_minutes',
    value: 60,
    status: 'confirmed',
    source: '博士 2026-12-14：当且仅当异常申报审核通过后一小时删除该图片',
    note: '只删图片文件，申报单与文字说明、图片元数据（张数/大小/哈希/删除时间）保留'
  },
  {
    key: 'enrollment.auto_backfill',
    value: null,
    status: 'unconfirmed',
    source: '博士 2026-12-14：录取由系统自己录取，负责人只在冲突时调剂',
    note: '待定：已录取的人退出后，空出的岗位由系统按候补顺位自动递补，还是走调剂由负责人发起？'
  },
  {
    key: 'checkin.open_before',
    value: 20,
    status: 'confirmed',
    source: '博士 2026-12-16：签到默认在活动开始前 20 分钟开放',
    note: '签到窗口 = 开始前这么多分钟 到 结束后 checkin.open_after 分钟；负责人可对单个活动覆盖，但不得超过 checkin.max_window'
  },
  {
    key: 'checkin.open_after',
    value: 10,
    status: 'confirmed',
    source: '博士 2026-12-16：签到默认可延续到活动结束后 10 分钟',
    note: '迟到者（活动开始后到达）在活动结束前＋这么多分钟内仍可签到'
  },
  {
    key: 'checkin.close_before',
    value: 10,
    status: 'confirmed',
    source: '博士 2026-12-16：签退默认在活动结束前 10 分钟开放',
    note: '签退窗口 = 结束前这么多分钟 到 结束后 checkin.close_after 分钟'
  },
  {
    key: 'checkin.close_after',
    value: 20,
    status: 'confirmed',
    source: '博士 2026-12-16：签退默认可延续到活动结束后 20 分钟',
    note: '早退者（活动结束前就离开）从结束前 checkin.close_before 分钟起即可签退'
  },
  {
    key: 'checkin.max_window',
    value: 30,
    status: 'confirmed',
    source: '博士 2026-12-16：签到/签退的前后放宽上限为 30 分钟，由管理员控制',
    note: '负责人对单个活动覆盖窗口时，四个方向的值都不得超过这个上限；改大这一项即放宽所有活动的上限'
  }
];

/** 幂等写入默认规则；已有键不覆盖（管理员改过的值必须保住）。 */
export function ensureRules(db, nowIso = new Date().toISOString()) {
  let inserted = 0;
  db.tx(() => {
    // 旧单一报名截止规则升级：拆成工作人员/参与者两项时保留管理员已改过的值
    const legacy = db.one(
      "SELECT key, value, status, source FROM rules WHERE key = 'enrollment.close_hours_before_start'"
    );
    if (legacy) {
      for (const key of ['enrollment.worker_close_hours_before_start', 'enrollment.participant_close_hours_before_start']) {
        if (db.one('SELECT key FROM rules WHERE key = ?', key)) continue;
        db.run(
          `INSERT INTO rules(key, value, status, source, version, updated_at)
           VALUES(?,?,?,?,1,?)`,
          key, legacy.value, legacy.status, legacy.source, nowIso
        );
        inserted += 1;
      }
      db.run("DELETE FROM rules WHERE key = 'enrollment.close_hours_before_start'");
    }
    for (const rule of DEFAULT_RULES) {
      const exists = db.one('SELECT key FROM rules WHERE key = ?', rule.key);
      if (exists) continue;
      db.run(
        `INSERT INTO rules(key, value, status, source, version, updated_at)
         VALUES(?,?,?,?,1,?)`,
        rule.key,
        JSON.stringify(rule.value),
        rule.status,
        rule.source,
        nowIso
      );
      inserted += 1;
    }
  });
  return inserted;
}

/** 取规则值并附带状态，供界面区分「已确认」与「产品默认」。 */
export function describeRule(db, key) {
  const row = db.one('SELECT value, status, source, updated_at FROM rules WHERE key = ?', key);
  if (!row) return { key, value: null, status: 'missing', source: null };
  let value = null;
  try { value = JSON.parse(row.value); } catch { value = row.value; }
  return { key, value, status: row.status, source: row.source, updatedAt: row.updated_at };
}
