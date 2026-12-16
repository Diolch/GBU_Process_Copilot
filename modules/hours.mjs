// 劳动时汇总
//
// 只有统计（ledger）里的有效净额参与累计。待审、打回、尚未批准的都不算——
// 这是 15 卡与 05 卡反复强调的一条：待审不等于已得。
//
// 净额 = 统计原始记录 + 全部差额调整。调整只写差额、不覆盖原记录，
// 所以求和时两者都要算，少算一边就会得出错误的累计。

export const SOURCE_LABELS = {
  activity: '活动劳动时',
  cafe: '咖啡屋劳动实践',
  venue: '场地维护劳动',
  school_batch: '校级统一认定'
};

const ORDER = ['activity', 'cafe', 'venue', 'school_batch'];

/**
 * 某人的劳动时汇总。
 * bySource 里每一项都是「原始 + 调整 = 净额」，即使为 0 也保留键，
 * 这样界面能显示「活动 0 小时」而不是整块消失——学生需要知道这个来源存在。
 */
export function summary(db, studentId) {
  const base = db.all(
    'SELECT source, SUM(minutes) AS minutes, COUNT(*) AS records FROM ledger WHERE student_id = ? GROUP BY source',
    studentId
  );
  const delta = db.all(
    `SELECT l.source, SUM(a.delta_minutes) AS minutes
       FROM ledger_adjustments a
       JOIN ledger l ON l.id = a.ledger_id
      WHERE l.student_id = ?
      GROUP BY l.source`,
    studentId
  );

  const baseBy = new Map(base.map((r) => [r.source, r]));
  const deltaBy = new Map(delta.map((r) => [r.source, r.minutes ?? 0]));

  const bySource = {};
  let total = 0;
  let records = 0;
  for (const key of ORDER) {
    const b = baseBy.get(key)?.minutes ?? 0;
    const d = deltaBy.get(key) ?? 0;
    bySource[key] = {
      label: SOURCE_LABELS[key],
      baseMinutes: b,
      adjustedMinutes: d,
      totalMinutes: b + d
    };
    total += b + d;
    records += baseBy.get(key)?.records ?? 0;
  }

  return {
    studentId,
    bySource,
    totalMinutes: total,
    totalHours: Number((total / 60).toFixed(2)),
    recordCount: records,
    // 统计为空时明确告知「尚无已记录的劳动时」，而不是显示一个像已结算的 0
    hasRecords: records > 0
  };
}

/** 某人的统计明细（按时间倒序）。学生可看数量与类别；是否放明细由规则决定。 */
export function ledgerOf(db, studentId, limit = 50) {
  return db.all(
    `SELECT l.id, l.source, l.minutes, l.year, l.recorded_at,
            (SELECT COALESCE(SUM(a.delta_minutes), 0) FROM ledger_adjustments a WHERE a.ledger_id = l.id) AS adjusted
       FROM ledger l
      WHERE l.student_id = ?
      ORDER BY l.recorded_at DESC
      LIMIT ?`,
    studentId, limit
  ).map((r) => ({
    ...r,
    sourceLabel: SOURCE_LABELS[r.source] ?? r.source,
    netMinutes: r.minutes + r.adjusted
  }));
}
