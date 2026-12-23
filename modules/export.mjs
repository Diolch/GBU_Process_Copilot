// 导出：汇总表 + 明细表
//
// 口径（博士 2026-12-11 / 12-14）：
//   1. 只导出已正式记录的条目——统计里有的才算，待审、退回一律不进。
//   2. 范围可按学年 / 年级 / 班级 / 活动 / 活动类型组合筛选，不选就是不限。
//   3. 先出 CSV（Excel 直接能开，带 BOM 不乱码），xlsx 之后补。
//
// 为什么分成两个文件而不是一个：CSV 一个文件就是一张表。
// 把汇总和明细塞进同一个文件要靠空行分隔，Excel 打开后列宽和筛选都会乱，
// 不如让人明确点两次。

import { ensure } from '../core/db.mjs';
import { hasRole } from './applications.mjs';
import { buildXlsx } from '../core/xlsx.mjs';

const SOURCE_TEXT = {
  activity: '活动',
  cafe: '咖啡厅',
  venue: '场馆',
  school_batch: '学校统一发放'
};

// 名单填写的年级优先；未填写时，八位学生学号的前两位表示入学年份。
const EXPORT_GRADE = `COALESCE(NULLIF(TRIM(u.grade), ''), CASE
  WHEN u.role_type = 'student' AND length(u.student_no) = 8 AND u.student_no NOT GLOB '*[^0-9]*'
  THEN '20' || substr(u.student_no, 1, 2) || '级' END)`;

export function exportGrades(db) {
  return db.all(`SELECT DISTINCT ${EXPORT_GRADE} AS grade FROM users u
                  WHERE u.role_type = 'student' AND ${EXPORT_GRADE} IS NOT NULL ORDER BY grade`)
    .map((r) => r.grade);
}

export function exportOptions(db, actor) {
  ensure(canExport(db, actor), '只有管理员或学工可以导出', 403, 'NOT_AUTHORIZED');
  return {
    years: db.all("SELECT DISTINCT year FROM ledger WHERE TRIM(year) <> '' ORDER BY year DESC").map((r) => r.year),
    activityTypes: db.all("SELECT code, name FROM categories WHERE kind = 'activity' ORDER BY sort, code")
  };
}

/** 过滤条件归一化：空字符串一律当「不限」。 */
function normalize(filters = {}) {
  const f = {
    year: filters.year ? String(filters.year).trim() : null,
    grade: filters.grade ? String(filters.grade).trim() : null,
    className: filters.className ? String(filters.className).trim() : null,
    activityId: filters.activityId ? Number(filters.activityId) : null,
    activityType: filters.activityType ? String(filters.activityType).trim() : null,
    source: filters.source ? String(filters.source).trim() : null
  };
  if (f.activityId !== null && !Number.isInteger(f.activityId)) f.activityId = null;
  return f;
}

function query(db, f) {
  const where = [];
  const params = [];
  if (f.year) { where.push('l.year = ?'); params.push(f.year); }
  if (f.grade) { where.push(`${EXPORT_GRADE} = ?`); params.push(f.grade); }
  if (f.className) { where.push('u.class_name = ?'); params.push(f.className); }
  if (f.activityId) { where.push('p.activity_id = ?'); params.push(f.activityId); }
  if (f.activityType) { where.push('a.category_code = ?'); params.push(f.activityType); }
  if (f.source) { where.push('l.source = ?'); params.push(f.source); }
  const sql = `
    SELECT l.id, l.minutes, l.year, l.recorded_at,
           u.name, u.student_no, u.class_name, ${EXPORT_GRADE} AS grade, u.gender,
           p.occurred_on, p.activity_id, a.title, po.name AS post_name, c.name AS activity_type
      FROM ledger l
      JOIN users u ON u.id = l.student_id
      LEFT JOIN participations p ON p.id = l.participation_id
      LEFT JOIN activities a ON a.id = p.activity_id
      LEFT JOIN categories c ON c.code = a.category_code
      LEFT JOIN posts po ON po.id = p.post_id
     ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
     ORDER BY u.class_name, u.student_no, p.occurred_on, l.id`;
  return db.all(sql, ...params);
}

const hours = (minutes) => {
  const h = Number(minutes) / 60;
  return Number.isInteger(h) ? String(h) : String(Number(h.toFixed(2)));
};

// 明细与汇总的全部可选列。前端把表格标题做成多选，勾选哪些就导出哪些。
const DETAIL_COLUMNS = [
  { key: 'name', label: '姓名', get: (r) => r.name },
  { key: 'studentNo', label: '学号', get: (r) => r.student_no ?? '' },
  { key: 'grade', label: '年级', get: (r) => r.grade ?? '' },
  { key: 'className', label: '班级', get: (r) => r.class_name ?? '' },
  { key: 'gender', label: '性别', get: (r) => r.gender ?? '' },
  { key: 'year', label: '学年', get: (r) => r.year },
  { key: 'occurredOn', label: '劳动日期', get: (r) => r.occurred_on ?? '' },
  { key: 'title', label: '活动/事由', get: (r) => r.title ?? '—' },
  { key: 'post', label: '岗位', get: (r) => r.post_name ?? '' },
  { key: 'activityType', label: '活动类型', get: (r) => r.activity_type ?? '' },
  { key: 'hours', label: '劳动时（小时）', get: (r) => hours(r.minutes) },
  { key: 'recordedAt', label: '记录时间', get: (r) => String(r.recorded_at).slice(0, 16).replace('T', ' ') }
];

const SUMMARY_COLUMNS = [
  { key: 'name', label: '姓名', get: (x) => x.name },
  { key: 'studentNo', label: '学号', get: (x) => x.studentNo },
  { key: 'grade', label: '年级', get: (x) => x.grade ?? '' },
  { key: 'className', label: '班级', get: (x) => x.className ?? '' },
  { key: 'gender', label: '性别', get: (x) => x.gender ?? '' },
  { key: 'year', label: '学年', get: (x) => x.year },
  { key: 'count', label: '记录条数', get: (x) => x.count },
  { key: 'hours', label: '合计劳动时（小时）', get: (x) => hours(x.minutes) }
];

/** 导出劳动时名单：管理员与学工均可导出，普通教师和学生不可导出。 */
function canExport(db, actor) {
  return hasRole(db, actor.id, 'admin') || hasRole(db, actor.id, 'office');
}

/** 按勾选的列（keys 数组）过滤列定义；空/未给 = 全部列。 */
function pickColumns(cols, keys) {
  if (!Array.isArray(keys) || keys.length === 0) return cols;
  const want = new Set(keys.map((key) => key === 'source' ? 'activityType' : key));
  const picked = cols.filter((c) => want.has(c.key));
  return picked.length ? picked : cols; // 全都不认识则退回全列，避免导出空表
}

export function detailColumns() {
  return DETAIL_COLUMNS.map((c) => ({ key: c.key, label: c.label }));
}

export function summaryColumns() {
  return SUMMARY_COLUMNS.map((c) => ({ key: c.key, label: c.label }));
}

/** 明细：一条正式记录一行。 */
export function buildDetail(db, actor, filters, columns = null) {
  ensure(canExport(db, actor), '只有管理员或学工可以导出', 403, 'NOT_AUTHORIZED');
  const f = normalize(filters);
  const rows = query(db, f);
  const cols = pickColumns(DETAIL_COLUMNS, columns);
  return {
    filters: f,
    headers: cols.map((c) => c.label),
    rows: rows.map((r) => cols.map((c) => c.get(r)))
  };
}

/** 汇总：一个人一行，按当前范围合计。 */
export function buildSummary(db, actor, filters, columns = null) {
  ensure(canExport(db, actor), '只有管理员或学工可以导出', 403, 'NOT_AUTHORIZED');
  const f = normalize(filters);
  const rows = query(db, f);
  const byStudent = new Map();
  for (const r of rows) {
    const key = r.student_no ?? `id:${r.id}`;
    const cur = byStudent.get(key) ?? {
      name: r.name, studentNo: r.student_no ?? '', className: r.class_name ?? '',
      grade: r.grade ?? '', gender: r.gender ?? '', year: r.year, count: 0, minutes: 0
    };
    cur.count += 1;
    cur.minutes += r.minutes;
    byStudent.set(key, cur);
  }
  const list = [...byStudent.values()].sort((a, b) => (a.className + a.studentNo).localeCompare(b.className + b.studentNo));
  const cols = pickColumns(SUMMARY_COLUMNS, columns);
  return {
    filters: f,
    headers: cols.map((c) => c.label),
    rows: list.map((x) => cols.map((c) => c.get(x)))
  };
}

/** 字段里有逗号、引号、换行时按 CSV 规则包起来，否则整行会错位。 */
function cell(v) {
  const s = String(v ?? '');
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv({ headers, rows }) {
  const lines = [headers.map(cell).join(','), ...rows.map((r) => r.map(cell).join(','))];
  // BOM：不加的话 Excel 打开中文是乱码，而这正是导出的主要用途
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

/** 文件名带范围与时间，导出多次也分得清是哪个。 */
export function fileNameOf(kind, filters, ext = 'csv') {
  const bits = [kind === 'summary' ? '劳动时汇总' : kind === 'detail' ? '劳动时明细' : '劳动时统计'];
  if (filters.year) bits.push(filters.year);
  if (filters.grade) bits.push(filters.grade);
  if (filters.className) bits.push(filters.className);
  if (filters.source) bits.push(SOURCE_TEXT[filters.source] ?? filters.source);
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  bits.push(`${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`);
  return `${bits.join('_')}.${ext}`;
}

/**
 * xlsx 版：汇总与明细放进同一个文件的两张表。
 * CSV 那边必须分成两个文件（一个 CSV 只能是一张表），xlsx 没这个限制，
 * 而老师拿到两个文件很容易只转发表一。
 */
export function buildWorkbook(db, actor, filters, columns = null) {
  const summary = buildSummary(db, actor, filters, columns);
  const detail = buildDetail(db, actor, filters, columns);

  // 数字列写成数字（Excel 里能直接求和）；合计这一类本来就该是数，不是字符串。
  // 列顺序可能因勾选而变，这里按列 key 判断哪些是数字，而不是按位置解构。
  const numeric = (header, v) => (/劳动时|条数|小时/.test(header) && v !== '' && !Number.isNaN(Number(v)) ? Number(v) : v);
  const summaryRows = summary.rows.map((row) => row.map((v, i) => numeric(summary.headers[i], v)));
  const detailRows = detail.rows.map((row) => row.map((v, i) => numeric(detail.headers[i], v)));

  const widths = (n) => Array.from({ length: n }, () => ({ width: 16 }));
  return {
    filters: summary.filters,
    buffer: buildXlsx({
      sheets: [
        { name: '汇总', headers: summary.headers, rows: summaryRows, columns: widths(summary.headers.length) },
        { name: '明细', headers: detail.headers, rows: detailRows, columns: widths(detail.headers.length) }
      ]
    }),
    summaryCount: summaryRows.length,
    detailCount: detailRows.length
  };
}
