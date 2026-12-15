// 劳动时计算规则（纯函数层，不碰 HTTP）
// 这里只放「算数」的部分：给定已有记录，算出某次处置应当产生多少差额。
// 判断权（批准、授权）不在这里，调用方负责。

/** 某条认定条目的当前有效净额 = 已记录值 + 全部差额调整。
 *  注意：差额记在 ledger_adjustments，不再写 ledger，所以两者相加即为净额。 */
export function effectiveNet(db, participationId) {
  const base = db.one(
    'SELECT COALESCE(SUM(minutes), 0) AS n FROM ledger WHERE participation_id = ?',
    participationId
  ).n;
  const adj = db.one(
    `SELECT COALESCE(SUM(a.delta_minutes), 0) AS n
       FROM ledger_adjustments a
       JOIN ledger l ON l.id = a.ledger_id
      WHERE l.participation_id = ?`,
    participationId
  ).n;
  return base + adj;
}

/** 缺席（替班中的原人员 / 无理由未到场）应产生的差额。
 *  规则（2026-12-12 博士口径）：
 *    - 该场活动从未记入 → 不产生差额，返回 0
 *    - 已记入 → 计入多少减多少，即 -(当前有效净额)
 *    - 净额已是 0（例如缺席已被记录为 0）→ 不重复减，返回 0
 *  返回 0 表示「不需要写调整行」，不是「写一行 0」。 */
export function absenceDelta(db, participationId) {
  const net = effectiveNet(db, participationId);
  if (net === 0) return 0;
  return -net;
}

/** 替班者应得的建议劳动时：继承被顶替者的预设值，不手填。
 *  absentMinutes 来自原岗位/活动的预设劳动时；缺失时返回 null，交由界面显示「规则待确认」，
 *  绝不退化为 0 —— 0 会被误读为「确实没有劳动时」。 */
export function substituteSuggestedMinutes(absentMinutes) {
  if (absentMinutes === null || absentMinutes === undefined) return null;
  if (!Number.isInteger(absentMinutes) || absentMinutes < 0) return null;
  return absentMinutes;
}
