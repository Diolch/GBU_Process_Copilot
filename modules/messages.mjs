// 站内消息的读取侧
//
// 投递在 core/notify.mjs（唯一入口），这里只管「收件人怎么看」。
// 分开的原因：投递只由业务事务调用，读取是随时发生的，混在一起容易
// 让「读消息」顺手改了状态。
//
// 一条纪律：只有收件人本人能读、能标已读。消息里有别人的录取结果与联系方式，
// 一旦能越权读，等于把整个录取名单发给所有人。

import { ensure, nowIso } from '../core/db.mjs';
import { formatSchoolTime, DEFAULT_TZ_OFFSET } from './school-time.mjs';

function offsetOf(db) {
  const v = db.rule('school.timezone_offset');
  return typeof v === 'string' && v ? v : DEFAULT_TZ_OFFSET;
}

/** 类别中文名。库里存英文键，界面显示中文；不给用户看内部键名。 */
const CATEGORY_TEXT = {
  enrollment: '报名与录取',
  invitation: '岗位调剂',
  activity: '活动变动',
  report: '异常申报',
  hours: '劳动时',
  approval: '审核结果',
  group_link: '群入口'
};

export function categoryText(key) {
  return CATEGORY_TEXT[key] ?? '通知';
}

/**
 * 收件箱。默认只给未读与最近的全部，按时间倒序。
 * 不分页是有意的：这个系统一个学生一学期至多几十条，分页反而要多点一次。
 */
export function listInbox(db, user, { onlyUnread = false, limit = 100 } = {}) {
  ensure(user && user.id, '请先登录', 401, 'UNAUTHENTICATED');
  const cap = Math.min(Math.max(Number(limit) || 100, 1), 300);
  const rows = db.all(
    `SELECT id, category, title, body, link, read_at, created_at
       FROM messages
      WHERE recipient_id = ?${onlyUnread ? ' AND read_at IS NULL' : ''}
      ORDER BY created_at DESC, id DESC LIMIT ?`,
    user.id, cap
  );
  return rows.map((m) => ({
    id: m.id,
    category: m.category,
    categoryText: categoryText(m.category),
    title: m.title,
    body: m.body,
    link: m.link,
    read: Boolean(m.read_at),
    readAt: m.read_at,
    // 时间按学校时区显示，不按浏览器时区：同一个消息在出国打开时显示成前一天，
    // 学生就会以为是别人的事。
    createdAt: m.created_at,
    createdAtText: formatSchoolTime(m.created_at, offsetOf(db))
  }));
}

/** 未读数：导航上的红点用。 */
export function unreadCount(db, user) {
  if (!user || !user.id) return 0;
  return db.one('SELECT COUNT(*) AS n FROM messages WHERE recipient_id = ? AND read_at IS NULL', user.id).n;
}

/**
 * 标为已读。传 ids 就标这些，不传就全部。
 * 别人的消息 id 传进来不会被改——条件里有 recipient_id，静默跳过而非报错，
 * 因为「标已读」不是敏感操作，为它抛错会让整批失败。
 */
export function markRead(db, user, { ids } = {}) {
  ensure(user && user.id, '请先登录', 401, 'UNAUTHENTICATED');
  const at = nowIso();
  if (Array.isArray(ids) && ids.length > 0) {
    const clean = ids.map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 300);
    if (clean.length === 0) return { marked: 0, unread: unreadCount(db, user) };
    const holes = clean.map(() => '?').join(',');
    const r = db.run(
      `UPDATE messages SET read_at = ? WHERE recipient_id = ? AND read_at IS NULL AND id IN (${holes})`,
      at, user.id, ...clean
    );
    return { marked: r.changes, unread: unreadCount(db, user) };
  }
  const r = db.run(
    'UPDATE messages SET read_at = ? WHERE recipient_id = ? AND read_at IS NULL',
    at, user.id
  );
  return { marked: r.changes, unread: 0 };
}

/** 点开一条消息时标这一条（避免整批全标）。返回这条消息，越权返回 null。 */
export function readOne(db, user, { id }) {
  ensure(user && user.id, '请先登录', 401, 'UNAUTHENTICATED');
  const m = db.one('SELECT * FROM messages WHERE id = ? AND recipient_id = ?', Number(id), user.id);
  if (!m) return null;
  if (!m.read_at) db.run('UPDATE messages SET read_at = ? WHERE id = ?', nowIso(), m.id);
  return {
    id: m.id, category: m.category, categoryText: categoryText(m.category),
    title: m.title, body: m.body, link: m.link, read: true, createdAt: m.created_at,
    createdAtText: formatSchoolTime(m.created_at, offsetOf(db))
  };
}
