// 网页反馈问卷
//
// 除管理员外所有已登录账号可填写，可多次提交，每次各存一条记录。
// 三个问题：按 1–5 分评价「是否容易操作」「是否满足需求」，以及选填的「其他建议」（最多 500 字）。
// 匿名提交时数据库不保存账号（user_id 为 NULL），管理台与接口都看不到提交人；
// 非匿名提交保留账号，管理台显示姓名、学号与角色。

import { ensure, nowIso } from '../core/db.mjs';
import { hasRole } from './applications.mjs';
import { formatSchoolTime, DEFAULT_TZ_OFFSET } from './school-time.mjs';

export const COMMENT_MAX = 500;
export const SCORE_MIN = 1;
export const SCORE_MAX = 5;

const ROLE_TEXT = { admin: '管理员', reviewer: '审核', office: '学工审核', owner: '负责人', student: '学生', teacher: '教师' };

function offsetOf(db) {
  const v = db.rule('school.timezone_offset');
  return typeof v === 'string' && v ? v : DEFAULT_TZ_OFFSET;
}

/** 提交一份反馈。管理员账号不能填写（右上角入口也只给非管理员显示）。 */
export function submitFeedback(db, actor, input = {}) {
  ensure(actor?.id, '请先登录', 401, 'UNAUTHENTICATED');
  ensure(!hasRole(db, actor.id, 'admin'), '管理员账号不填写反馈问卷', 403, 'ADMIN_NOT_APPLICABLE');

  const parseScore = (v) => (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '')) ? Number(v) : NaN;
  const easeScore = parseScore(input.easeScore);
  const needScore = parseScore(input.needScore);
  ensure(Number.isInteger(easeScore) && easeScore >= SCORE_MIN && easeScore <= SCORE_MAX,
    `「是否容易操作」请选择 ${SCORE_MIN}–${SCORE_MAX} 的整数评分`, 400, 'INVALID_EASE_SCORE');
  ensure(Number.isInteger(needScore) && needScore >= SCORE_MIN && needScore <= SCORE_MAX,
    `「是否满足需求」请选择 ${SCORE_MIN}–${SCORE_MAX} 的整数评分`, 400, 'INVALID_NEED_SCORE');

  const rawComment = input.comment ?? '';
  ensure(typeof rawComment === 'string', '其他建议格式不正确', 400, 'INVALID_COMMENT');
  const comment = rawComment.trim();
  ensure([...comment].length <= COMMENT_MAX, `其他建议最多 ${COMMENT_MAX} 字`, 400, 'COMMENT_TOO_LONG');

  // 匿名：库里根本不存账号；只有非匿名才写 user_id。
  const anonymous = input.anonymous === true;
  const res = db.run(
    `INSERT INTO feedback(user_id, ease_score, need_score, comment, created_at) VALUES(?,?,?,?,?)`,
    anonymous ? null : actor.id, easeScore, needScore, comment, nowIso()
  );
  return { id: Number(res.lastInsertRowid), anonymous };
}

/** 管理台反馈列表（仅管理员）。匿名记录不返回任何可关联身份的信息。 */
export function listFeedback(db, actor) {
  ensure(hasRole(db, actor.id, 'admin'), '只有管理员可以查看反馈', 403, 'NOT_ADMIN');
  const offset = offsetOf(db);
  const rows = db.all(
    `SELECT f.id, f.user_id AS userId, f.ease_score AS easeScore, f.need_score AS needScore,
            f.comment, f.created_at AS createdAt, u.name, u.student_no AS studentNo
       FROM feedback f LEFT JOIN users u ON u.id = f.user_id
      ORDER BY f.created_at DESC, f.id DESC`
  );
  const roleRows = db.all('SELECT user_id AS uid, role FROM user_roles');
  const rolesBy = new Map();
  for (const r of roleRows) {
    if (!rolesBy.has(r.uid)) rolesBy.set(r.uid, []);
    rolesBy.get(r.uid).push(r.role);
  }
  const items = rows.map((r) => {
    const anonymous = r.userId === null || r.userId === undefined;
    let submitter = null;
    if (!anonymous) {
      const roles = rolesBy.get(r.userId) ?? [];
      submitter = {
        name: r.name ?? '—',
        studentNo: r.studentNo ?? null,
        roleText: roles.map((x) => ROLE_TEXT[x] ?? x).join('、') || '—'
      };
    }
    return {
      id: r.id,
      anonymous,
      submitter,
      easeScore: r.easeScore,
      needScore: r.needScore,
      comment: r.comment,
      createdAt: r.createdAt,
      createdAtText: formatSchoolTime(r.createdAt, offset)
    };
  });
  return { items, total: items.length, anonymousCount: items.filter((x) => x.anonymous).length };
}
