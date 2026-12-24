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

/**
 * 每个来源分类下的参与条目：参与的活动（或事由）、本人身份、有效劳动时净额。
 * 只读取已正式记录的 ledger，与 summary 同口径（原始记录 + 差额调整 = 净额）；
 * 待审、退回、未通过都不在其中。不返回审核意见、佐证或其他学生资料。
 */
export function sourceDetails(db, studentId) {
  const rows = db.all(
    `SELECT l.id, l.source, l.minutes, l.recorded_at,
            (SELECT COALESCE(SUM(a.delta_minutes), 0) FROM ledger_adjustments a WHERE a.ledger_id = l.id) AS delta,
            sp.occurred_on, sp.ext_ref,
            act.title AS activity_title,
            post.name AS post_name,
            e.kind AS enroll_kind,
            epost.name AS enroll_post_name,
            epost2.name AS enroll_second_post_name
       FROM ledger l
       LEFT JOIN participations sp ON sp.id = l.participation_id
       LEFT JOIN activities act ON act.id = sp.activity_id
       LEFT JOIN posts post ON post.id = sp.post_id
       LEFT JOIN enrollments e ON e.activity_id = sp.activity_id
                              AND e.student_id = l.student_id AND e.status = 'admitted'
       LEFT JOIN posts epost ON epost.id = e.admitted_post_id
       LEFT JOIN posts epost2 ON epost2.id = e.second_admitted_post_id
      WHERE l.student_id = ?
      ORDER BY l.recorded_at DESC, l.id DESC`,
    studentId
  );

  const details = {};
  for (const key of ORDER) {
    details[key] = { key, label: SOURCE_LABELS[key], items: [], totalMinutes: 0, count: 0 };
  }

  for (const r of rows) {
    const bucket = details[r.source];
    if (!bucket) continue;
    const adjustedMinutes = Number(r.delta) || 0;
    bucket.items.push({
      ledgerId: r.id,
      title: titleOfDetailRow(r),
      identity: identityOfDetailRow(r),
      netMinutes: r.minutes + adjustedMinutes,
      baseMinutes: r.minutes,
      adjustedMinutes,
      occurredOn: r.occurred_on ?? null,
      recordedAt: r.recorded_at
    });
    bucket.totalMinutes += r.minutes + adjustedMinutes;
    bucket.count += 1;
  }
  return details;
}

/** 活动名优先取活动标题；校级统一发放没有 activities 行，从幂等键还原事由；
 *  外部来源暂无标题时退回来来源名称，不留空。 */
function titleOfDetailRow(r) {
  if (r.activity_title) return r.activity_title;
  const m = /^hoursbatch:(.+):(\d{4}-\d{2}-\d{2}):([^:]+)$/.exec(r.ext_ref ?? '');
  if (m) return m[1];
  return SOURCE_LABELS[r.source] ?? '—';
}

/** 本人身份：工作人员显示岗位名；活动参与者为「参与者」；校级统一发放没有岗位。
 *  记录缺少岗位且没有录取记录可核对时返回 null（界面显示「—」），不猜身份。 */
function identityOfDetailRow(r) {
  if (r.source === 'activity') {
    const postName = r.post_name ?? r.enroll_post_name ?? r.enroll_second_post_name;
    if (postName) return `工作人员 · ${postName}`;
    if (r.enroll_kind === 'worker') return '工作人员';
    if (r.enroll_kind === 'participant') return '参与者';
    return null;
  }
  if (r.source === 'school_batch') return '学校统一发放';
  return null;
}
