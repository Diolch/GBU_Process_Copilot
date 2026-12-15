// 时间口径：全系统统一按学校所在地时区（默认 +08:00）解释与展示
//
// 为什么必须单独处理：云端容器通常跑在 UTC。表单里填的 "2026-12-15T09:00"
// 如果交给 new Date() 直接解析，会按容器本地时区（UTC）解释，结果整体偏 8 小时——
// 上午九点的活动被存成下午五点。这类错误不会报错，只会让所有时间悄悄错位。
//
// 存储统一为 UTC ISO 串（带 Z），字典序与时间序一致，SQL 里可直接比较、可用索引。

/** 默认时区偏移，放在规则表 school.timezone_offset 里，学校改时区只改配置。 */
export const DEFAULT_TZ_OFFSET = '+08:00';

const OFFSET_RE = /([+-])(\d{2}):?(\d{2})$/;

function offsetMinutes(offset) {
  const m = OFFSET_RE.exec(String(offset || ''));
  if (!m) return 0;
  const sign = m[1] === '-' ? -1 : 1;
  return sign * (Number(m[2]) * 60 + Number(m[3]));
}

/**
 * 解析「学校本地时间」为毫秒时间戳。
 * 支持：YYYY-MM-DDTHH:mm、YYYY-MM-DD HH:mm、带 Z 或带偏移的完整 ISO。
 * 无时区标记的输入按 schoolOffset 解释，不按容器时区。
 */
export function parseSchoolTime(input, schoolOffset = DEFAULT_TZ_OFFSET) {
  if (input === null || input === undefined) return NaN;
  if (typeof input === 'number') return input;
  const s = String(input).trim();
  if (!s) return NaN;

  // 已带时区标记的，交给标准解析，不再叠加偏移
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) return Date.parse(s);

  const normalized = s.replace(' ', 'T');
  // 缺秒补秒，缺日期时间分隔则无法解析
  const withSeconds = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(normalized)
    ? `${normalized}:00`
    : normalized;

  // 先当作带偏移的字符串解析；解析失败再退回 UTC 解释后手工补偏移
  const direct = Date.parse(`${withSeconds}${schoolOffset}`);
  if (!Number.isNaN(direct)) return direct;

  const naive = Date.parse(`${withSeconds}Z`);
  if (Number.isNaN(naive)) return NaN;
  return naive - offsetMinutes(schoolOffset) * 60_000;
}

/** 转成 UTC ISO 串（存储格式）。无法解析返回 null，绝不落到「现在」。 */
export function toUtcIso(input, schoolOffset = DEFAULT_TZ_OFFSET) {
  const ms = parseSchoolTime(input, schoolOffset);
  if (Number.isNaN(ms)) return null;
  return new Date(ms).toISOString();
}

const WEEKDAY = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/** 学校本地日期对象（把 UTC 时刻平移到学校时区后按 UTC 读，避免容器时区干扰）。 */
function schoolParts(ms, schoolOffset) {
  const d = new Date(ms + offsetMinutes(schoolOffset) * 60_000);
  const pad = (n) => String(n).padStart(2, '0');
  return {
    y: d.getUTCFullYear(),
    m: pad(d.getUTCMonth() + 1),
    d: pad(d.getUTCDate()),
    hh: pad(d.getUTCHours()),
    mm: pad(d.getUTCMinutes()),
    weekday: WEEKDAY[d.getUTCDay()]
  };
}

/**
 * UTC ISO → 学校本地显示串（YYYY-MM-DD 周X HH:mm）。
 * 星期不是装饰：学生看着「12-20」很难判断那天有没有课，加上周几才排得开。
 */
export function formatSchoolTime(iso, schoolOffset = DEFAULT_TZ_OFFSET) {
  const ms = parseSchoolTime(iso, schoolOffset);
  if (Number.isNaN(ms)) return '—';
  const p = schoolParts(ms, schoolOffset);
  return `${p.y}-${p.m}-${p.d} ${p.weekday} ${p.hh}:${p.mm}`;
}

/**
 * 同一段时间的紧凑显示：同一天合并日期，跨天则各自带日期。
 * 2026-12-20 周日 09:00–12:00
 * 2026-12-20 周日 22:00 – 2026-12-21 周一 01:00
 */
export function formatSchoolRange(startIso, endIso, schoolOffset = DEFAULT_TZ_OFFSET) {
  const a = parseSchoolTime(startIso, schoolOffset);
  const b = parseSchoolTime(endIso, schoolOffset);
  if (Number.isNaN(a)) return '—';
  if (Number.isNaN(b)) return formatSchoolTime(startIso, schoolOffset);
  const p = schoolParts(a, schoolOffset);
  const q = schoolParts(b, schoolOffset);
  const sameDay = p.y === q.y && p.m === q.m && p.d === q.d;
  const head = `${p.y}-${p.m}-${p.d} ${p.weekday} ${p.hh}:${p.mm}`;
  return sameDay
    ? `${head}–${q.hh}:${q.mm}`
    : `${head} – ${q.y}-${q.m}-${q.d} ${q.weekday} ${q.hh}:${q.mm}`;
}

/** 只取星期，供表单旁的「那天是周几」提示用。 */
export function weekdayOf(iso, schoolOffset = DEFAULT_TZ_OFFSET) {
  const ms = parseSchoolTime(iso, schoolOffset);
  if (Number.isNaN(ms)) return '';
  return schoolParts(ms, schoolOffset).weekday;
}

/**
 * UTC ISO → 学校本地的表单值（YYYY-MM-DDTHH:mm），给 datetime-local 的 min/max/value 用。
 * 必须是学校时间而不是浏览器本地时间：学生在外地打开，默认值会差几个小时，
 * 差出来的部分不报错，只是截止时间悄悄不对。
 */
export function toSchoolInput(iso, schoolOffset = DEFAULT_TZ_OFFSET) {
  const ms = parseSchoolTime(iso, schoolOffset);
  if (Number.isNaN(ms)) return '';
  const p = schoolParts(ms, schoolOffset);
  return `${p.y}-${p.m}-${p.d}T${p.hh}:${p.mm}`;
}

/**
 * 半开区间重叠判定：[start, end)
 * 前一场结束时刻 == 后一场开始时刻，不算重叠——这是产品默认，不是校规。
 * 依据：换场需要留过渡时间，端点相接视为可行。
 */
export function overlaps(aStart, aEnd, bStart, bEnd) {
  const as = parseSchoolTime(aStart);
  const ae = parseSchoolTime(aEnd);
  const bs = parseSchoolTime(bStart);
  const be = parseSchoolTime(bEnd);
  if ([as, ae, bs, be].some(Number.isNaN)) return false;
  return as < be && bs < ae;
}

/** 按学校时区算出学年标签，例如 2026-09-01 → "2026-2027"。 */
export function academicYearLabel(iso, schoolOffset = DEFAULT_TZ_OFFSET, startMonth = 9, startDay = 1) {
  const ms = parseSchoolTime(iso, schoolOffset);
  if (Number.isNaN(ms)) return null;
  const d = new Date(ms + offsetMinutes(schoolOffset) * 60_000);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const beforeStart = m < startMonth || (m === startMonth && day < startDay);
  const startYear = beforeStart ? y - 1 : y;
  return `${startYear}-${startYear + 1}`;
}
