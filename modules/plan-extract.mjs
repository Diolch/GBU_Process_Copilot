// 方案提取：从负责人提交的活动方案里取出岗位与预设劳动时
// 设计原则（2026-12-11 博士口径）：
//   - 主路径不依赖 AI：方案按固定格式填写，直接读结构，不会误读
//   - 时长以「小时」为单位、按 0.5 步进；内部统一换算成分种存储
//   - 单位粒度从规则读取，学校改口只需改配置
//   - 预留 extractWithLlm 扩展点：将来接入大模型只换提取器，不改调用方
//   - 提取失败不猜：缺字段就报错，单位不整就报警告，绝不自行补值或取整

/** 默认单位粒度（小时）。实际调用应传入规则值 labor_time.unit_hours。 */
export const DEFAULT_UNIT_HOURS = 0.5;

const toMinutes = (hours) => Math.round(hours * 60);

/** 结构化提取。options.unitHours 控制粒度；返回值里的 minutes 才是内部标准。 */
export function extractStructured(plan, options = {}) {
  const unitHours = Number.isFinite(options.unitHours) && options.unitHours > 0
    ? options.unitHours
    : DEFAULT_UNIT_HOURS;

  const errors = [];
  const warnings = [];
  const posts = [];

  if (!plan || typeof plan !== 'object') {
    return { posts: [], warnings, errors: ['方案内容无法解析'] };
  }

  const raw = Array.isArray(plan.posts) ? plan.posts : null;
  if (!raw) {
    errors.push('方案缺少「劳动岗位」一节');
    return { posts, warnings, errors };
  }
  if (raw.length === 0) {
    errors.push('至少需要设置一个劳动岗位');
    return { posts, warnings, errors };
  }

  raw.forEach((item, index) => {
    const label = `第 ${index + 1} 个岗位`;
    const name = typeof item?.name === 'string' ? item.name.trim() : '';
    const duties = typeof item?.duties === 'string' ? item.duties.trim() : '';
    if (!name) errors.push(`${label}缺少岗位名称`);
    if (!duties) errors.push(`${label}缺少职责范围`);

    const capacity = item?.capacity;
    if (!Number.isInteger(capacity) || capacity <= 0) {
      errors.push(`${label}的人数必须是正整数`);
    }

    // 时长：已存过的岗位带 preset_minutes（内部权威值），必须优先取它——
    // 否则拿回已通过的方案再校验一次会报「缺少劳动时」，修改稿就等于走不通。
    let minutes = Number.isInteger(item?.preset_minutes) ? item.preset_minutes
      : (Number.isInteger(item?.minutes) ? item.minutes : null);
    let hours = null;
    if (minutes !== null) {
      hours = minutes / 60;
    } else if (typeof item?.hours === 'number' && Number.isFinite(item.hours) && item.hours > 0) {
      hours = item.hours;
      minutes = toMinutes(item.hours);
    }

    if (minutes === null) {
      errors.push(`${label}缺少劳动时`);
    } else if (minutes <= 0) {
      errors.push(`${label}的劳动时必须大于 0`);
    } else {
      const unitMinutes = toMinutes(unitHours);
      if (minutes % unitMinutes !== 0) {
        // 不取整，只提示。单位粒度可能被学校调整，系统不替学校决定
        warnings.push(`${label}的 ${minutes} 分钟不是 ${unitHours} 小时的整数倍，最终认定待规则确认`);
      }
    }

    const requirements = typeof item?.requirements === 'string' && item.requirements.trim()
      ? item.requirements.trim()
      : null; // 空 = 不限，不是缺失

    posts.push({
      name: name || null,
      duties: duties || null,
      requirements,
      capacity: Number.isInteger(capacity) ? capacity : null,
      work_start: item?.work_start ?? null,
      work_end: item?.work_end ?? null,
      hours: hours === null ? null : Number(hours.toFixed(3)),
      preset_minutes: minutes
    });
  });

  const names = posts.map((p) => p.name).filter(Boolean);
  const dup = names.filter((n, i) => names.indexOf(n) !== i);
  if (dup.length) errors.push(`岗位名称重复：${[...new Set(dup)].join('、')}`);

  return { posts, warnings, errors };
}

/** AI 提取的接口位置。
 *  当前返回 null 表示「未接入」，调用方会退回结构化提取，不报错、不假装成功。
 *  将来接入时：把方案正文交给模型，要求返回与 extractStructured 相同的形状，
 *  再交给同一个校验流程 —— 校验不在模型里做，模型只负责读文字。 */
export async function extractWithLlm() {
  return null;
}

/** 统一入口：先试 AI（若已配置），失败或未配置则用结构化提取。
 *  无论哪条路径，出口都经过同一套校验。 */
export async function extractPlan(plan, options = {}) {
  const useLlm = options.useLlm === true;
  if (useLlm) {
    const aiResult = await extractWithLlm(plan);
    if (aiResult) {
      const normalized = extractStructured({ posts: aiResult?.posts }, options);
      normalized.warnings.unshift('已使用 AI 提取，结果仍经同一套校验');
      return normalized;
    }
    const result = extractStructured(plan, options);
    result.warnings.unshift('AI 提取未启用，已按固定格式读取');
    return result;
  }
  return extractStructured(plan, options);
}
