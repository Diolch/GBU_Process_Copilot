// 活动流程的拆解与标注
//
// 博士 2026-12-14：「活动流程的指示不够清晰。」
//
// 原因不在文案长度，在形态：负责人写的流程是一整段文字（常写成
// 「08:45 集合签到 → 09:00 分组 → 11:30 回收 → 11:45 签退」），
// 学生在手机上读到的是连续一串，看不出有几个节点、哪一步该干什么。
//
// 处理方式：拆成有序步骤，并给每步打上与劳动时认定直接相关的标记。
// 标记不做业务判断，只做提示——真正的认定仍以签到签退记录为准。

const FLAG_RULES = [
  { flag: 'gather', label: '集合', re: /集合|点名|到场|签到前/ },
  { flag: 'checkin', label: '签到', re: /签到|打卡|签入/ },
  { flag: 'checkout', label: '签退', re: /签退|签出|离场/ },
  { flag: 'dismiss', label: '解散', re: /解散|清场|收尾总结/ }
];

/** 去掉行首的序号、项目符号与时间前缀，只留正文。 */
function stripLead(s) {
  return s
    .replace(/^\s*(?:[0-9]{1,2}[.、)）]|[①②③④⑤⑥⑦⑧⑨⑩]|[-*·•])\s*/, '')
    .replace(/^\s*[0-9]{1,2}[:：][0-9]{2}\s*/, '')
    .trim();
}

const TIME_HEAD = /^\d{1,2}[:：]\d{2}/;

/**
 * 拆步骤。
 * 分隔符接受：换行、分号、句号、→、->。
 * 博士 2026-12-14：键盘不容易打出「→」，所以不能只认它——
 * 中文逗号也算分隔，但只在「每一段都以时间开头」时才切，
 * 否则「手套、编织袋」这种并列词会被误切成两步。
 */
export function splitProcess(text) {
  if (typeof text !== 'string' || !text.trim()) return [];

  let segs = text
    .split(/\r?\n|→|->|；|;|。/)
    .map((x) => x.trim())
    .filter(Boolean);

  if (segs.length <= 1) {
    const byComma = text.split(/[，,]/).map((x) => x.trim()).filter(Boolean);
    if (byComma.length > 1 && byComma.every((x) => TIME_HEAD.test(x))) segs = byComma;
  }

  const list = segs.length > 1 ? segs : [text.trim()];
  return list.slice(0, 20).map((t, i) => {
    const body = stripLead(t);
    const tags = FLAG_RULES.filter((r) => r.re.test(body)).map((r) => r.label);
    return { no: i + 1, text: body, tags };
  });
}

/**
 * 关键词核对：流程文字里有没有出现这四个词。
 *
 * 边界必须说清——这是**字面匹配**，不是语义理解：
 *   写「到场后扫码入册」不含「签到」两字，会被判成缺签到；
 *   写「签到相关事宜由组长负责」含关键词，但其实没有时间与动作。
 * 所以返回值一律表述为「未找到某字样」，界面带「仅供参考、可能误判」，
 * 不允许用它拦提交或下结论。
 */
export function processHints(text) {
  const t = typeof text === 'string' ? text : '';
  const hints = [];
  if (!/签到|打卡|签入|入册|登记到/.test(t)) hints.push('未找到「签到」字样');
  if (!/签退|签出|离场登记/.test(t)) hints.push('未找到「签退」字样');
  if (!/集合|到场|集中/.test(t)) hints.push('未找到「集合」字样');
  if (!/解散|离场|结束|收尾/.test(t)) hints.push('未找到「解散/结束」字样');
  return hints;
}

/** 兼容旧名：内部仍有调用方用 processGaps，行为与 processHints 相同。 */
export const processGaps = processHints;
