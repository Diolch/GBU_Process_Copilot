// 站内消息投递：唯一入口
//
// 为什么单独一层：报名、录取、调剂、调整场地都要发消息，
// 如果每个模块各写一遍 INSERT，迟早出现「有的地方会去重、有的地方不会」。
//
// 两条纪律：
//   1. 投递失败不回滚业务。文档 12-8：消息失败不得把已录取改回未录取。
//      —— 所以本函数只由业务事务调用，调用方不能因为它抛错就放弃已完成的业务；
//         真正的兜底是 messages 的唯一键（同一事件重复投递会被忽略）。
//   2. 同一事件只投递一次。event_key 由业务拼装，包含业务对象与版本，
//      因此「重复点确认」不会变成「重复收到五条」。

import { nowIso } from './db.mjs';

/** 投递给单个用户。返回 1 表示新投递，0 表示该事件此前已投过。 */
export function notifyUser(db, userId, { category, eventKey, title, body = null, link = null }) {
  if (!Number.isInteger(userId)) return 0;
  const r = db.run(
    `INSERT INTO messages(recipient_id, category, title, body, link, event_key, created_at)
     VALUES(?,?,?,?,?,?,?)
     ON CONFLICT(recipient_id, event_key) DO NOTHING`,
    userId, category, title, body, link, `${eventKey}:${userId}`, nowIso()
  );
  return r.changes > 0 ? 1 : 0;
}

/** 批量投递，返回实际新投递条数。 */
export function notifyUsers(db, userIds, payload) {
  return userIds.reduce((n, id) => n + notifyUser(db, id, payload), 0);
}

/** 该活动的有效报名者（已录取、候补、待处理）。退出与已拒绝的不算。 */
export function enrolledStudentIds(db, activityId) {
  return db.all(
    "SELECT DISTINCT student_id FROM enrollments WHERE activity_id = ? AND status IN ('admitted','waitlisted','pending')",
    activityId
  ).map((r) => r.student_id);
}
