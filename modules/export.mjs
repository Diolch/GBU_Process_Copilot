// 导出：汇总表 + 明细表
//
// 口径（博士 2026-12-11 / 12-14）：
//   1. 只导出已正式记录的条目——统计里有的才算，待审、退回一律不进。
//   2. 范围由管理员手选：学年 / 班级 / 活动 / 来源，任意组合，不选就是全校。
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

/** 过滤条件归一化：空字符串一律当「不限」。 */
function normalize(filters = {}) {
  const f = {
    year: filters.year ? String(filters.year).trim() : null,
    className: filters.className ? String(filters.className).trim() : null,
    activityId: filters.activityId ? Number(filters.activityId) : null,
    source: filters.source ? String(filters.source).trim() : null
  };
  if (f.activityId !== null && !Number.isInteger(f.activityId)) f.activityId = null;
  return f;
}

function query(db, f) {
  const where = [];
  const params = [];
  if (f.year) { where.push('l.year = ?'); params.push(f.year); }
  if (f.className) { where.push('u.class_name = ?'); params.push(f.className); }
  if (f.activityId) { where.push('p.activity_id = ?'); params.push(f.activityId); }
  if (f.source) { where.push('l.source = ?'); params.push(f.source); }
  const sql = `
    SELECT l.id, l.minutes, l.year, l.source, l.recorded_at,
           u.name, u.student_no, u.class_name,
           p.occurred_on, p.activity_id, a.title
      FROM ledger l
      JOIN users u ON u.id = l.student_id
      LEFT JOIN participations p ON p.id = l.participation_id
      LEFT JOIN activities a ON a.id = p.activity_id
     ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
     ORDER BY u.class_name, u.student_no, p.occurred_on, l.id`;
  return db.all(sql, ...params);
}

const hours = (minutes) => {
  const h = Number(minutes) / 60;
  return Number.isInteger(h) ? String(h) : String(Number(h.toFixed(2)));
};

/** 明细：一条正式记录一行。 */
export function buildDetail(db, actor, filters) {
  ensure(hasRole(db, actor.id, 'admin'), '只有管理员可以导出', 403, 'NOT_ADMIN');
  const f = normalize(filters);
  const rows = query(db, f);
  return {
    filters: f,
    headers: ['姓名', '学号', '班级', '学年', '劳动日期', '活动/事由', '来源', '劳动时（小时）', '记录时间'],
    rows: rows.map((r) => [
      r.name, r.student_no ?? '', r.class_name ?? '', r.year,
      r.occurred_on ?? '', r.title ?? '—', SOURCE_TEXT[r.source] ?? r.source,
      hours(r.minutes), String(r.recorded_at).slice(0, 16).replace('T', ' ')
    ])
  };
}

/** 汇总：一个人一行，按当前范围合计。 */
export function buildSummary(db, actor, filters) {
  ensure(hasRole(db, actor.id, 'admin'), '只有管理员可以导出', 403, 'NOT_ADMIN');
  const f = normalize(filters);
  const rows = query(db, f);
  const byStudent = new Map();
  for (const r of rows) {
    const key = r.student_no ?? `id:${r.id}`;
    const cur = byStudent.get(key) ?? {
      name: r.name, studentNo: r.student_no ?? '', className: r.class_name ?? '',
      year: r.year, count: 0, minutes: 0
    };
    cur.count += 1;
    cur.minutes += r.minutes;
    byStudent.set(key, cur);
  }
  const list = [...byStudent.values()].sort((a, b) => (a.className + a.studentNo).localeCompare(b.className + b.studentNo));
  return {
    filters: f,
    headers: ['姓名', '学号', '班级', '学年', '记录条数', '合计劳动时（小时）'],
    rows: list.map((x) => [x.name, x.studentNo, x.className, x.year, x.count, hours(x.minutes)])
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
export function buildWorkbook(db, actor, filters) {
  const summary = buildSummary(db, actor, filters);
  const detail = buildDetail(db, actor, filters);

  // 数字列写成数字（Excel 里能直接求和）；合计这一类本来就该是数，不是字符串。
  const summaryRows = summary.rows.map(([name, no, cls, year, count, hoursText]) => [
    name, no, cls, year, count, Number(hoursText)
  ]);
  const detailRows = detail.rows.map(([name, no, cls, year, day, title, source, hoursText, recorded]) => [
    name, no, cls, year, day, title, source, Number(hoursText), recorded
  ]);

  return {
    filters: summary.filters,
    buffer: buildXlsx({
      sheets: [
        {
          name: '汇总', headers: summary.headers, rows: summaryRows,
          columns: [{ width: 12 }, { width: 14 }, { width: 18 }, { width: 12 }, { width: 10 }, { width: 16 }]
        },
        {
          name: '明细', headers: detail.headers, rows: detailRows,
          columns: [{ width: 12 }, { width: 14 }, { width: 18 }, { width: 12 }, { width: 14 },
            { width: 30 }, { width: 14 }, { width: 16 }, { width: 18 }]
        }
      ]
    }),
    summaryCount: summaryRows.length,
    detailCount: detailRows.length
  };
}
