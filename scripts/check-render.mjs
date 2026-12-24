// 渲染自检：用一个极小的 DOM 替身把前端跑一遍，确认关键页面能真正产出 HTML。
//
// 为什么需要它：没有浏览器时，「语法没错」和「能渲染」是两件事。
// 模板里一个 undefined 字段不会让 node --check 报错，只会在页面上显示 undefined。
// 这个脚本直接 import 前端模块，用真实接口数据渲染，然后把 HTML 抓出来检查。
//
// 用法：先起一个实例，再 node scripts/check-render.mjs <base> <学号> <密码> <#/hash>

const [base = 'http://127.0.0.1:3311', studentNo, password, target = 'manage/1'] = process.argv.slice(2);
// Git Bash 会把以「#/」开头的参数当路径改写，所以这里只接受不带井号的写法（manage/1）
const hash = `#/${String(target).replace(/^[#/]+/, '')}`;

const login = await fetch(`${base}/api/auth/login`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ studentNo, password })
});
const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
if (!cookie) { console.error('登录失败，拿不到会话'); process.exit(1); }
const currentUser = (await (await fetch(`${base}/api/me`, { headers: { Cookie: cookie } })).json()).user;
const canDecideReports = currentUser.roles.includes('office');

let html = '';
const fakeEl = {
  set innerHTML(v) { html = String(v); },
  get innerHTML() { return html; },
  addEventListener() {},
  querySelectorAll: () => [],
  querySelector: () => null,
  classList: { add() {}, remove() {}, toggle() {} },
  // 表单控件的基本属性要备齐：缺 style/files/value 时，
  // 页面代码一碰就抛错，看上去像页面坏了，其实是这个替身不全
  style: {}, files: [], value: '', checked: false, textContent: '',
  focus() {}, blur() {}, click() {}, removeAttribute() {}, setAttribute() {},
  dataset: {}
};

// getElementById 必须按 id 返回不同对象：页面会往多个容器里写 innerHTML，
// 共用一个替身时，子容器的内容会把整页 HTML 覆盖掉，看到的就不是页面了。
const otherEls = new Map();
const makeEl = () => ({
  innerHTML: '', textContent: '', value: '', checked: false, files: [], dataset: {},
  style: {}, addEventListener() {}, querySelectorAll: () => [], querySelector: () => null,
  classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, removeAttribute() {}
});

globalThis.document = {
  getElementById: (id) => {
    if (id === 'app') return fakeEl;
    if (!otherEls.has(id)) otherEls.set(id, makeEl());
    return otherEls.get(id);
  },
  querySelectorAll: () => [],
  querySelector: () => null,
  createElement: () => ({ ...fakeEl, style: {}, appendChild() {}, setAttribute() {} }),
  body: { appendChild() {} },
  addEventListener() {}
};
globalThis.location = { hash, replace() {}, assign() {} };
globalThis.window = { addEventListener() {}, location: globalThis.location };
globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);

const realFetch = globalThis.fetch;

// FAKE=1：接口换成一份固定名单（含候补与三种调剂状态），
// 用来验证「有候补可调剂」的界面分支——真实库里不一定恰好有这种数据。
const FAKE = process.env.FAKE === '1';
// OLD=1：模拟「静态文件已更新、服务进程还是旧的」——接口少返回字段。
// 这种情况一定会发生（部署时先换文件后重启），页面必须降级而不是白屏。
const OLD = process.env.OLD === '1';
const oldShape = (item) => ({
  ...item,
  invitations: undefined,
  posts: item.posts.map((p) => ({ ...p, postStarted: undefined, deadlineMaxInput: undefined, suggestedDeadlineInput: undefined, workStartText: undefined }))
});
const fakeJson = (obj) => new Response(JSON.stringify(obj), {
  status: 200, headers: { 'Content-Type': 'application/json' }
});
const fakeItem = {
  activityId: 9, title: '样例活动', status: 'published', ownerId: 4,
  startAt: '2026-12-28T01:00:00.000Z', endAt: '2026-12-28T04:00:00.000Z',
  timeText: '2026-12-28 周一 09:00–12:00', place: 'B205',
  enrollDeadlineText: '2026-12-28 周一 07:00', enrollDeadlineHours: 2, enrollClosed: false,
  posts: [
    { id: 11, name: '搬运', duties: '搬东西', capacity: 1, preset_minutes: 120, presetMinutes: 120,
      work_start: '08:45', workStart: '08:45', admitted: 1, reserved: 0, remaining: 0,
      workStartText: '2026-12-28 周一 08:45', deadlineMaxInput: '2026-12-28T08:45',
      suggestedDeadlineInput: '2026-12-27T08:45', postStarted: false, postId: 11 },
    { id: 12, name: '引导', duties: '指路', capacity: 1, preset_minutes: 120, presetMinutes: 120,
      work_start: '08:30', workStart: '08:30', admitted: 0, reserved: 0, remaining: 1,
      workStartText: '2026-12-28 周一 08:30', deadlineMaxInput: '2026-12-28T08:30',
      suggestedDeadlineInput: '2026-12-27T08:30', postStarted: false, postId: 12 }
  ],
  invitations: [
    { invitationId: 71, enrollmentId: 501, postId: 11, postName: '搬运', status: 'pending',
      deadline: '2026-12-27T07:00:00.000Z', deadlineText: '2026-12-27 周日 15:00',
      studentName: '林秋白', studentNo: '20240005' },
    { invitationId: 72, enrollmentId: 502, postId: 11, postName: '搬运', status: 'expired',
      deadline: '2026-12-20T07:00:00.000Z', deadlineText: '2026-12-20 周日 15:00',
      studentName: '周予安', studentNo: '20240006' }
  ],
  stats: {}, preview: null,
  workers: [
    { enrollmentId: 501, studentId: 5, name: '林秋白', studentNo: '20240005', className: '数学 1 班',
      kind: 'worker', status: 'waitlisted', eligibility: 'ok', firstPostId: 11, secondPostId: null,
      admittedPostId: null, admitRound: null, queueSeq: 1, version: 1 },
    { enrollmentId: 502, studentId: 6, name: '周予安', studentNo: '20240006', className: '数学 1 班',
      kind: 'worker', status: 'waitlisted', eligibility: 'ok', firstPostId: 11, secondPostId: 12,
      admittedPostId: null, admitRound: null, queueSeq: 2, version: 1 },
    { enrollmentId: 503, studentId: 7, name: '许照', studentNo: '20240007', className: '数学 1 班',
      kind: 'worker', status: 'admitted', eligibility: 'ok', firstPostId: 11, secondPostId: null,
      admittedPostId: 11, admitRound: 1, queueSeq: null, version: 1 }
  ],
  participants: []
};

globalThis.fetch = (url, opts = {}) => {
  const path = String(url);
  if (FAKE) {
    if (path === '/api/me') {
      return Promise.resolve(fakeJson({ ok: true, user: {
        id: 4, studentNo: '20240004', name: '陈知远', className: '数学 1 班',
        mustChangePassword: false, roles: ['owner', 'student'], scopeClass: []
      } }));
    }
    if (path === '/api/manage/activities/9/enrollments') {
      return Promise.resolve(fakeJson({ ok: true, item: OLD ? oldShape(fakeItem) : fakeItem }));
    }
    if (path === '/api/manage/activities') {
      return Promise.resolve(fakeJson({ ok: true, items: [] }));
    }
  }
  const full = path.startsWith('http') ? path : `${base}${path}`;
  return realFetch(full, { ...opts, headers: { ...(opts.headers ?? {}), Cookie: cookie } });
};

process.on('unhandledRejection', (e) => { console.error('渲染时抛出异常：', e); process.exit(1); });

await import('../public/app.js');
// 等 boot() 里的 await 链走完
await new Promise((r) => setTimeout(r, 600));

const must = hash === '#/admin'
  ? {
    '管理台标题': html.includes('管理台'),
    '名册导入区存在': html.includes('名册导入') && html.includes('roster-import'),
    '管理员无异常审核区': !html.includes('待核实的异常申报'),
    '管理员无参与记录操作': !html.includes('rec-generate'),
    '管理员不再有批量导入劳动时入口': !html.includes('hours-import') && !html.includes('hours-text'),
    '老师账号导入区存在': html.includes('老师账号导入') && html.includes('teacher-import'),
    '管理员无劳动时导出': !html.includes('ex-grade'),
    '规则配置区存在': html.includes('规则配置') && html.includes('data-rule-save='),
    '未接入规则被标出': html.includes('未接入'),
    '未建清单仍如实列出': html.includes('尚未建设'),
    '无 undefined 泄漏': !html.includes('undefined'),
    '无 NaN 泄漏': !html.includes('NaN')
  }
  : hash === '#/apply'
  ? {
    '指导老师必填': html.includes('id="guide_teacher_id" required'),
    '一级审核搜索按申请人角色显示': html.includes('id="reviewer-search"') === !currentUser.roles.some(r => ['reviewer','office','teacher'].includes(r)),
    '页面正常渲染': !html.includes('页面没能加载') && !html.includes('undefined')
  }
  : hash === '#/admin/users/reviewers'
  ? {
    '学工权限操作入口': html.includes('data-office='),
    '页面正常渲染': !html.includes('页面没能加载') && !html.includes('undefined')
  }
  : hash === '#/my/reports'
  ? {
    '相关申报页标题': html.includes('与我有关的异常申报'),
    '无 undefined 泄漏': !html.includes('undefined'),
    '无 NaN 泄漏': !html.includes('NaN')
  }
  : hash === '#/my/messages'
  ? {
    '消息页标题': html.includes('<h1>消息</h1>'),
    '导航有消息入口': html.includes('#/my/messages'),
    '有只读未读或全部已读入口': html.includes('只看未读') || html.includes('看全部'),
    '有消息卡片或如实空态': html.includes('data-msg=') || html.includes('没有消息'),
    '无 undefined 泄漏': !html.includes('undefined'),
    '无 NaN 泄漏': !html.includes('NaN')
  }
  : hash === '#/reviews'
  ? {
    '待我审核标题': html.includes('<h1>待我审核</h1>'),
    '劳动时审核区按角色显示': html.includes('id="office-hours"') === canDecideReports,
    '异常申报核实区按角色显示': html.includes('异常申报（待核实）') === canDecideReports,
    '无 undefined 泄漏': !html.includes('undefined'),
    '无 NaN 泄漏': !html.includes('NaN')
  }
  : {
    '旧报名结果与岗位调剂区块已移除': !html.includes('报名结果') && !html.includes('岗位调剂'),
    '工作人员与参与者报名表都在': html.includes('工作人员报名（系统即时录取）') && html.includes('参与者报名（系统即时录取）'),
    '异常申报区存在': html.includes('异常申报') && html.includes('rep-submit'),
    '无 undefined 泄漏': !html.includes('undefined'),
    '无 NaN 泄漏': !html.includes('NaN')
  };
if (FAKE && !OLD && hash !== '#/admin') {
  Object.assign(must, {
    '候补人员出现发调剂按钮': html.includes('提出调剂'),
    '待确认状态显示': html.includes('待学生确认'),
    '已过期状态显示': html.includes('已过期'),
    '空位岗位出现在下拉里': html.includes('余 1 个'),
    '撤销入口只在待确认行': (html.match(/data-revoke="/g) ?? []).length === 1,
    '截止时间带上限': html.includes('max="2026-12-28T08:30"'),
    '已录取的人不在调剂候选里': !html.slice(html.lastIndexOf('岗位调剂')).includes('许照')
  });
}

if (OLD) {
  Object.assign(must, {
    '接口少返回字段时整页不崩': !html.includes('页面没能加载'),
    '缺调剂字段时降级为空列表': html.includes('本活动还没有发出过调剂'),
    '仍能渲染出名单表': html.includes('工作人员报名与资格核对')
  });
}

let bad = 0;
for (const [k, v] of Object.entries(must)) {
  if (!v) bad++;
  console.log(`${v ? '✓' : '✗'} ${k}`);
}
console.log(`\n渲染长度 ${html.length} 字符`);
if (bad) {
  console.log('\n--- 片段（岗位调剂附近）---');
  const i = html.indexOf('岗位调剂');
  console.log(html.slice(Math.max(0, i - 200), i + 1200));
  process.exit(1);
}
