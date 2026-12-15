// 界面称呼表
// 2026-12-11 博士：管理员、审核员这类称呼是为说明系统功能而设的角色，
// 用户端不一定显示这些词。因此：
//   1) 内部代码用 role 标识，界面文案一律从这里取
//   2) 优先显示具体人的姓名，其次显示流程节点名，不贴系统角色标签
//   3) 显示名可被规则覆盖，学校换个叫法不用改代码

export const ROLE_LABELS = {
  student: '学生',
  owner: '活动负责人',
  reviewer: '一级审核人',
  office: '学工',
  admin: '审核老师'
};

// 流程节点名：这是流程结构，申请人需要知道进度停在哪，保留但不用角色词
export const STAGE_LABELS = {
  first: '一级审核',
  office: '学工审核',
  approved: '审核通过，待发布',
  returned_first: '一级审核退回补正',
  returned_office: '学工审核退回补正',
  terminated: '已终止',
  withdrawn: '已撤销'
};

/** 角色显示名。找不到时返回 null，交由调用方决定（不凭空造一个称呼）。 */
export function roleLabel(role) {
  return ROLE_LABELS[role] ?? null;
}

/** 人物显示：优先姓名。带职务时用括号补充，不把角色词放在前面当标签。
 *  例：张伟 / 张伟（一级审核人）
 *  绝不输出「管理员：张伟」这种以系统角色为主语的写法。 */
export function actorLabel(user, { withRole = false } = {}) {
  if (!user || !user.name) return '—';
  if (!withRole) return user.name;
  const label = roleLabel(user.role);
  return label ? `${user.name}（${label}）` : user.name;
}

/** 流程节点显示名。 */
export function stageLabel(stage) {
  return STAGE_LABELS[stage] ?? '—';
}
