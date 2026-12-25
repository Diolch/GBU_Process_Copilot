// 前端：无框架、无构建、无外部依赖
// 所有用户内容一律经 esc() 转义后再插入 DOM。
//
// 角色分层是这个文件的重点：管理员、审核员、学生看到的是三套不同导航与首页。
// 路由拦截放在 render() 里，而不是只靠导航少显示几个链接——
// 只要 URL 里还留着上一个会话的地址，光藏链接是挡不住的（这一条已经踩过一次）。

const app = document.getElementById('app');
const state = { user: null, loading: true, unread: 0 };

/** 只刷新未读数，不动页面。发一条消息不该让整页重绘。 */
async function refreshUnread() {
  if (!state.user) { state.unread = 0; return; }
  try {
    const r = await api('/api/me');
    // 审核通过后服务端可能刚授予 owner 角色；同步完整用户身份，
    // 否则导航和路由仍会继续使用登录时缓存的旧角色集合。
    if (r.user) state.user = r.user;
    state.unread = Number(r.unread) || 0;
  } catch { /* 取不到就保持原值，不因为红点把页面弄崩 */ }
}

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));

// 与服务端同一口径：劳动时内部按整数分钟存，非整数分钟一律显示「—」，
// 避免前端四舍五入出一个后端并不存在的值（两边显示不同就是「劳动时自己变」）。
const hoursText = (minutes) => {
  if (!Number.isInteger(minutes)) return '—';
  const h = minutes / 60;
  return `${Number.isInteger(h) ? h : Number(h.toFixed(2))} 小时`;
};

/** 当前时刻的 datetime-local 值，用于限制「不能选过去的时间」。 */
function nowLocal() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const shortTime = (iso) => (iso ? String(iso).slice(0, 16).replace('T', ' ') : '—');

/** 工作人员/参与者两项报名截止的摘要（兼容旧接口只返回单一字段的情况）。 */
function enrollDeadlineSummary(x) {
  const wClosed = x.workerEnrollClosed ?? x.enrollClosed ?? false;
  const pClosed = x.participantEnrollClosed ?? x.enrollClosed ?? false;
  const wText = x.workerEnrollDeadlineText ?? x.enrollDeadlineText ?? '—';
  const pText = x.participantEnrollDeadlineText ?? x.enrollDeadlineText ?? '—';
  const wHours = x.workerEnrollDeadlineHours ?? x.enrollDeadlineHours ?? null;
  const pHours = x.participantEnrollDeadlineHours ?? x.enrollDeadlineHours ?? null;
  const one = (label, closed, text, hours) => `${label}报名${closed
    ? '已截止'
    : `截止 ${text}${hours !== null && hours !== undefined ? `（开始前 ${hours} 小时）` : ''}`}`;
  return `${one('工作人员', wClosed, wText, wHours)} · ${one('参与者', pClosed, pText, pHours)}`;
}

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/**
 * 表单里的本地时间串（2026-12-22T14:00）→ 带星期的显示串。
 * 用 Date.UTC 只取星期，不受浏览器所在时区影响——否则出国打开会差一天。
 */
function fmtLocal(v) {
  if (!v) return '—';
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(String(v));
  if (!m) return String(v);
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return `${m[1]}-${m[2]}-${m[3]} ${WEEKDAYS[d.getUTCDay()]} ${m[4]}:${m[5]}`;
}

const KIND_TEXT = { worker: '工作人员', participant: '参与者' };
// 负责人端签到阶段（由服务端按学校时间与签到窗口判定）
const CHECKIN_PHASE_TEXT = {
  upcoming: '未到签到时间', soon: '签到码即将开放', checking_in: '签到进行中',
  checking_out: '签退进行中', ended: '签到已结束'
};
const CHECKIN_PHASE_BADGE = {
  upcoming: '', soon: 'warn', checking_in: 'ok', checking_out: 'warn', ended: ''
};
// 活动分类固定四项（与 core/migrations/014_categories.sql 对应）。
const CATEGORIES = [
  { code: 'venue_ops', name: '场馆运营维护' },
  { code: 'social_practice', name: '社会文化实践' },
  { code: 'campus_labor', name: '校园劳动' },
  { code: 'other', name: '其他' }
];
const categoryName = (code) => CATEGORIES.find((c) => c.code === code)?.name ?? (code || '—');
const STATUS_TEXT = {
  pending: '待处理', admitted: '已录取', waitlisted: '候补中',
  withdrawn: '已退出', rejected: '未录取', voided: '活动取消已作废'
};
const STAGE_TEXT = {
  first: '一级审核中', office: '学工审核中', approved: '全部通过，待发布', published: '已发布',
  revising: '修改中', returned_first: '一级打回，待补正', returned_office: '学工打回，待补正',
  terminated: '已终止', withdrawn: '已撤销'
};
const STAGE_NEXT = {
  first: '等待一级审核人处理。方案有问题会打回，并附原因。',
  office: '一级已通过，等待学工审核。',
  approved: '已完成审核或符合免审条件，内容已锁定。确认无误即可发布；发布后学生端立刻可见并可报名。',
  published: '已发布，学生可在活动列表看到。',
  revising: '修改中，改完后提交修改稿，需按申报身份重新处理审核流程。',
  returned_first: '被打回，需要按原因补正后重新提交。重提仍由原审核人处理。',
  returned_office: '被学工打回，需要按原因补正后重新提交。',
  terminated: '本次申请已终止，不可再审核或发布。需要重新办请再提交一份。',
  withdrawn: '申请已撤回。你可以修改原申请并重新提交。'
};

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin'
  });
  let data = {};
  try { data = await res.json(); } catch { /* 空响应 */ }
  if (!res.ok) {
    const err = new Error(data.message || `请求失败（${res.status}）`);
    err.code = data.code;
    err.status = res.status;
    throw err;
  }
  return data;
}

const isAdmin = (u) => u.roles.includes('admin');
const canReviewUser = (u) => u.roles.includes('reviewer') || u.roles.includes('office');
const isStudent = (u) => u.roles.includes('student');
// 学工权限只对教师账号生效；批量导入劳动时等入口仅这类账号可见
const isOfficeTeacher = (u) => u.roleType === 'teacher' && u.roles.includes('office');
// 教学人员（可申报活动）：teacher / reviewer / office。管理员单独走管理台，不申报、不负责、不审核。
const isTeachingStaff = (u) => ['teacher', 'reviewer', 'office'].some(role => u.roles.includes(role));
const isReviewExempt = (u) => u.roles.includes('office') || isAdmin(u);

function navItems(u) {
  const items = [];
  if (isAdmin(u)) {
    items.push(['#/admin', '管理台', 'admin']);
    items.push(['#/export', '劳动时导出', 'export']);
  } else if (canReviewUser(u)) {
    items.push(['#/reviews', '待我审核', 'reviews']);
    if (u.roles.includes('office')) items.push(['#/export', '劳动时导出', 'export']);
    if (isOfficeTeacher(u)) items.push(['#/hours-import', '批量导入劳动时', 'hours-import']);
    items.push(['#/activities', '活动浏览', 'activities']);
  } else {
    items.push(['#/activities', '活动', 'activities']);
    items.push(['#/my/enrollments', '我的报名', 'enrollments']);
    items.push(['#/my/reports', '相关申报', 'reports']);
    items.push(['#/my/hours', '我的劳动时', 'hours']);
    items.push(['#/my/applications', '我的申请', 'applications']);
  }
  if (isTeachingStaff(u) && !items.some(([, , key]) => key === 'applications')) items.push(['#/my/applications', '活动申请', 'applications']);
  // 只有活动负责人才有这一栏（管理员不负责活动，负责的是学生/老师自己）。
  if (u.roles.includes('owner')) items.push(['#/manage', '我的负责', 'manage']);
  // 管理员端目前没有可用的消息业务入口；学生、老师和审核员仍保留收件箱。
  if (!isAdmin(u)) items.push(['#/my/messages', '消息', 'messages']);
  items.push(['#/password', '账号', 'password']);
  return items;
}

function homeHash(u) {
  if (isAdmin(u)) return '/admin';
  if (canReviewUser(u)) return '/reviews';
  return '/activities';
}

/** 当前身份能不能进这条路由。不能进就回首页，不显示空白页或别人的页面。 */
function routeAllowed(parts, u) {
  const top = parts[0] ?? '';
  if (top === 'admin') return isAdmin(u);
  if (top === 'export') return isAdmin(u) || u.roles.includes('office');
  if (top === 'hours-import') return isOfficeTeacher(u);
  if (top === 'reviews') return canReviewUser(u);
  // 异常申报详情：学工也要能看（在「待我审核」里点进去处理），管理员当然能看。
  if (top === 'report') return canReviewUser(u) || isAdmin(u);
  // 非管理员保留收件箱，包括不走下方学生路由分支的教师和审核员。
  if (top === 'my' && parts[1] === 'messages') return !isAdmin(u);
  if (top === 'apply' || (top === 'my' && parts[1] === 'applications')) return isStudent(u) || isTeachingStaff(u);
  if (top === 'my') return isStudent(u);
  if (top === 'manage') return u.roles.includes('owner');
  if (top === 'activities') return !isAdmin(u);
  return true;
}

function layout(inner, active) {
  const u = state.user;
  const items = navItems(u);
  return `
    <div class="topbar"><div class="wrap">
      <span class="brand">劳动时平台</span>
      <span class="userbox"><span class="muted tiny">${esc(u.name)}</span>
        ${isAdmin(u) ? '' : '<button class="ghost tiny" id="feedback-open">反馈</button>'}
        <button class="ghost tiny" id="logout">退出</button></span>
      <nav class="nav">
        ${items.map(([href, label, key]) => {
          const badge = key === 'messages' && state.unread > 0
            ? `<span class="navdot">${state.unread > 99 ? '99+' : state.unread}</span>` : '';
          return `<a href="${href}" class="${active === key ? 'active' : ''}">${label}${badge}</a>`;
        }).join('')}
      </nav>
    </div></div>
    <div class="wrap">${inner}</div>`;
}

const notice = (msg, kind = '') => (msg
  ? `<div class="system-popup ${kind}" role="alert"><span>${esc(msg)}</span><button type="button" class="system-popup-close" aria-label="关闭">×</button></div>`
  : '');

const backLink = (href, label) => `<p class="crumbs"><a href="${href}">← 返回${label}</a></p>`;

function toast(msg, kind = 'ok') {
  app.querySelector('.system-popup')?.remove();
  app.insertAdjacentHTML('beforeend', notice(msg, kind));
}

/**
 * 页面内二次确认。
 * 不用 confirm()/alert()：预览面板把站点放在 iframe 里，模态对话框被拦截，
 * 表现为「点了没反应」——「清除草稿没有用」就是这个原因，不是接口坏了。
 */
function armConfirm(btn, text, run) {
  if (btn.dataset.armed === '1') {
    btn.dataset.armed = '0';
    btn.textContent = btn.dataset.orig ?? btn.textContent;
    run();
    return;
  }
  btn.dataset.armed = '1';
  btn.dataset.orig = btn.textContent;
  btn.textContent = text;
  setTimeout(() => {
    if (btn.dataset.armed === '1') {
      btn.dataset.armed = '0';
      btn.textContent = btn.dataset.orig;
    }
  }, 5000);
}

// 自动保存的定时器放在模块级：重画页面时也要能掐掉，
// 否则「清除草稿」之后，之前排队的那次保存会把草稿又写回来。
let draftTimer = null;
function stopDraftTimer() {
  if (draftTimer) { clearTimeout(draftTimer); draftTimer = null; }
}

function bindLogout() {
  const fbBtn = document.getElementById('feedback-open');
  if (fbBtn) fbBtn.addEventListener('click', () => openFeedbackDialog());
  const btn = document.getElementById('logout');
  if (!btn) return;
  btn.addEventListener('click', async () => {
    try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* 忽略 */ }
    state.user = null;
    activityCategoryFilter = '';
    location.hash = '';
    renderLogin();
  });
}

// ── 反馈问卷（右上角入口；管理员不显示） ────────────────────────────────
// 弹出式对话框：1、2 题 1–5 分评分，第 3 题选填（最多 500 字），可勾选匿名提交。
// 可多次提交；匿名时后端不保存账号，管理员看不到提交人。
const FEEDBACK_COMMENT_MAX = 500;
function feedbackScoreChoices(name) {
  return [1, 2, 3, 4, 5].map((n) => `
    <label class="check" style="margin:0 14px 0 0;cursor:pointer">
      <input type="radio" name="${name}" value="${n}"> ${n} 分
    </label>`).join('');
}

function openFeedbackDialog() {
  document.querySelector('dialog.feedback-dialog')?.remove();
  const dialog = document.createElement('dialog');
  dialog.className = 'feedback-dialog';
  dialog.setAttribute('aria-label', '网站反馈问卷');
  dialog.innerHTML = `
    <h2 style="margin-top:0">网站反馈问卷</h2>
    <p class="muted" style="margin-top:0">共 3 题，约 1 分钟。第 1、2 题按 1–5 分评分（1 分最低，5 分最高）；第 3 题选填，最多 ${FEEDBACK_COMMENT_MAX} 字。</p>
    <form id="feedback-form" novalidate>
      <div class="feedback-q">
        <div><strong>1. 您觉得该网站是否容易操作？</strong></div>
        <div class="row" style="margin-top:6px">${feedbackScoreChoices('easeScore')}</div>
      </div>
      <div class="feedback-q">
        <div><strong>2. 该网站是否满足了您的需求？</strong></div>
        <div class="row" style="margin-top:6px">${feedbackScoreChoices('needScore')}</div>
      </div>
      <div class="feedback-q">
        <div><strong>3. 您有什么其他建议吗？</strong> <span class="tiny muted">（选填）</span></div>
        <textarea id="feedback-comment" rows="4" placeholder="请输入你的建议（最多 ${FEEDBACK_COMMENT_MAX} 字）"></textarea>
        <div class="tiny muted" id="feedback-comment-count" style="margin-top:4px">0 / ${FEEDBACK_COMMENT_MAX}</div>
      </div>
      <label class="check"><input type="checkbox" id="feedback-anonymous"> 匿名提交 <span class="tiny muted">（勾选后管理员看不到你的账号）</span></label>
      <div id="feedback-error" role="alert"></div>
      <div class="row" style="margin-top:12px;justify-content:flex-end">
        <button type="button" class="ghost" id="feedback-cancel">取消</button>
        <button type="submit" id="feedback-submit">提交</button>
      </div>
    </form>`;
  document.body.appendChild(dialog);

  const form = dialog.querySelector('#feedback-form');
  const errorBox = dialog.querySelector('#feedback-error');
  const textarea = dialog.querySelector('#feedback-comment');
  const counter = dialog.querySelector('#feedback-comment-count');
  const submitBtn = dialog.querySelector('#feedback-submit');

  const updateCount = () => { counter.textContent = `${[...textarea.value].length} / ${FEEDBACK_COMMENT_MAX}`; };
  textarea.addEventListener('input', updateCount);
  dialog.querySelector('#feedback-cancel').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const ease = form.querySelector('input[name="easeScore"]:checked')?.value;
    const need = form.querySelector('input[name="needScore"]:checked')?.value;
    if (!ease || !need) {
      errorBox.innerHTML = '<div class="notice error">请先完成第 1、2 题的评分。</div>';
      return;
    }
    const comment = textarea.value.trim();
    if ([...comment].length > FEEDBACK_COMMENT_MAX) {
      errorBox.innerHTML = `<div class="notice error">其他建议最多 ${FEEDBACK_COMMENT_MAX} 字。</div>`;
      return;
    }
    submitBtn.disabled = true;
    try {
      await api('/api/feedback', { method: 'POST', body: {
        easeScore: Number(ease),
        needScore: Number(need),
        comment,
        anonymous: dialog.querySelector('#feedback-anonymous').checked
      } });
      dialog.innerHTML = `
        <h2 style="margin-top:0">提交成功</h2>
        <p>感谢你的反馈。</p>
        <div class="row" style="margin-top:12px;justify-content:flex-end">
          <button type="button" class="ghost" id="feedback-done">关闭</button>
        </div>`;
      dialog.querySelector('#feedback-done').addEventListener('click', () => dialog.close());
    } catch (err) {
      errorBox.innerHTML = `<div class="notice error">${esc(err.message)}</div>`;
      submitBtn.disabled = false;
    }
  });

  dialog.showModal();
}

// ── 登录 ────────────────────────────────────────────────────────────────
function renderLogin(message = '') {
  // [内测补丁] 选择账号登录：补丁启用时接管登录页，服务端未启用时自动退回下方原表单；正式版删除本行与补丁文件。
  if (window.__demoAccountPicker?.render?.(app, message, renderLogin)) return;
  app.innerHTML = `
    <div class="login-box"><div class="card">
      <h1 style="margin-top:0">登录</h1>
      <p class="muted">用学号与密码登录。忘记密码请联系管理员重置。</p>
      ${notice(message, 'error')}
      <form id="login-form">
        <label for="no">学号</label>
        <input id="no" inputmode="numeric" autocomplete="username" required>
        <label for="pw">密码</label>
        <input id="pw" type="password" autocomplete="current-password" required>
        <div style="margin-top:16px"><button type="submit">登录</button></div>
      </form>
    </div></div>`;

  document.getElementById('login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button');
    btn.disabled = true;
    try {
      const r = await api('/api/auth/login', {
        method: 'POST',
        body: {
          studentNo: document.getElementById('no').value.trim(),
          password: document.getElementById('pw').value
        }
      });
      // 关键：登录一律先回到本角色的首页。
      // 之前只在「没有 hash」时才跳，结果上一个会话的 #/my/applications 留着，
      // 审核员一登录就进了学生页面。地址是共享的，身份是新的，必须重置。
      state.user = r.user;
      await refreshUnread();
      // 关键：登录一律先回到本角色的首页。
      // 之前只在「没有 hash」时才跳，结果上一个会话的 #/my/applications 留着，
      // 审核员一登录就进了学生页面。地址是共享的，身份是新的，必须重置。
      // 例外：扫码签到带来的 #/checkin/<id>/<tick>/<sign> 要保留——学生扫码时往往还没登录，
      // 登录后直接进签到流程，不能把这个地址冲掉。
      const pendingHash = location.hash.replace(/^#/, '');
      if (/^\/?checkin\//.test(pendingHash)) {
        location.hash = `#${pendingHash}`;
      } else {
        location.hash = `#${homeHash(r.user)}`;
      }
      await render();
    } catch (err) {
      renderLogin(err.message);
    } finally {
      btn.disabled = false;
    }
  });
}

function renderForcePassword(message = '') {
  app.innerHTML = `
    <div class="login-box"><div class="card">
      <h1 style="margin-top:0">请先设置新密码</h1>
      <p class="muted">首次登录必须修改密码后才能使用其他功能。</p>
      ${notice(message, 'error')}
      <form id="pw-form">
        <label for="np">新密码</label>
        <input id="np" type="password" autocomplete="new-password" required>
        <div class="hint">至少 8 位，不能是纯数字。</div>
        <label for="np2">再输一次</label>
        <input id="np2" type="password" autocomplete="new-password" required>
        <div style="margin-top:16px"><button type="submit">保存并继续</button></div>
      </form>
    </div></div>`;

  document.getElementById('pw-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const np = document.getElementById('np').value;
    if (np !== document.getElementById('np2').value) { renderForcePassword('两次输入不一致'); return; }
    try {
      await api('/api/me/password', { method: 'POST', body: { newPassword: np } });
      renderLogin('密码已修改，请用新密码重新登录。');
    } catch (err) {
      renderForcePassword(err.message);
    }
  });
}

// ── 联系方式小卡 ────────────────────────────────────────────────────────
function contactBlock(person, { label = '联系' } = {}) {
  if (!person) return '';
  if (person.hidden) return `<div class="tiny muted">${label}方式：本人未公开，请通过管理台转达。</div>`;
  const bits = [];
  if (person.email) bits.push(`邮箱 ${esc(person.email)}`);
  if (person.wechat) bits.push(`企业微信 ${esc(person.wechat)}`);
  if (person.office) bits.push(`办公室 ${esc(person.office)}`);
  if (bits.length === 0) return `<div class="tiny muted">${label}方式：尚未填写</div>`;
  return `<div class="tiny">${label}方式：${bits.join(' · ')}${person.note ? `<div class="muted">${esc(person.note)}</div>` : ''}</div>`;
}

// ── 异常申报的展示（负责人、管理员、学生三处共用） ──────────────────────
const REPORT_STATUS = {
  pending: ['warn', '待核实'], reviewing: ['warn', '核验中'], needs_info: ['warn', '需补充材料'],
  accepted: ['ok', '已认可'], recorded: ['ok', '已记录'], rejected: ['danger', '不认可']
};

const REPORT_TYPES = {
  overtime: '加班/超时', missed_checkin: '漏签到', missed_checkout: '漏签退',
  substitute: '顶替', other: '其他'
};

/** 一份申报的卡片。showActivity 用在跨活动列表里。 */
function reportCard(r, { showActivity = false, actions = '' } = {}) {
  const [cls, text] = REPORT_STATUS[r.status] ?? ['', r.status];
  const imgs = r.evidence ?? [];
  const live = imgs.filter((e) => !e.deletedAt);
  const gone = imgs.filter((e) => e.deletedAt);
  const thumbs = live.map((e) => `
    <a href="/api/reports/${r.reportId}/evidence/${e.evidenceId}" target="_blank" rel="noopener">
      <img src="/api/reports/${r.reportId}/evidence/${e.evidenceId}" alt="佐证图片"
           style="width:96px;height:96px;object-fit:cover;border-radius:6px;margin-right:6px">
    </a>`).join('');
  return `
    <div class="card">
      <div class="spread">
        <div>
          <strong>${esc(r.typeText)}</strong>
          <span class="tiny muted">${esc(r.occurredOn)} · 由 ${esc(r.submittedByName ?? '—')} 提交</span>
          ${showActivity ? `<div class="tiny muted">${esc(r.activityTitle ?? '')}</div>` : ''}
        </div>
        <span class="badge ${cls}">${text}</span>
      </div>
      <div class="tiny" style="margin-top:6px">涉及：${r.people.map((p) => `${esc(p.name)}（${esc(p.roleText)}）`).join('、') || '—'}</div>
      <p style="margin:8px 0">${esc(r.narrative)}</p>
      ${r.periodStart ? `<div class="tiny muted">实际时段：${esc(shortTime(r.periodStart))} – ${esc(shortTime(r.periodEnd))}</div>` : ''}
      <div style="margin-top:8px">${thumbs || '<span class="tiny muted">佐证图片：已按规则删除</span>'}</div>
      ${gone.length && live.length ? `<div class="tiny muted">另有 ${gone.length} 张已删除</div>` : ''}
      ${r.deleteAfter ? `<div class="tiny muted">图片将于 ${esc(r.deleteAfterText)} 自动删除，文字说明与记录保留。</div>` : ''}
      ${r.reviewNote ? `<div class="tiny" style="margin-top:6px">审核意见：${esc(r.reviewNote)}</div>` : ''}
      ${actions ? `<div class="row" style="margin-top:10px">${actions}</div>` : ''}
    </div>`;
}

/** 把一个 File 读成 base64（不带 data: 前缀，服务端自己按 mime 判）。 */
function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.onerror = () => reject(new Error('图片读取失败，换一张试试'));
    reader.readAsDataURL(file);
  });
}

async function readQrFile(root, id) {
  const file = root.querySelector(`#${id}`)?.files?.[0];
  if (!file) return null;
  const mime = String(file.type || '').toLowerCase();
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(mime)) throw new Error('群聊二维码仅支持 PNG、JPG 或 WEBP 图片');
  if (file.size > 3 * 1024 * 1024) throw new Error('群聊二维码不能超过 3MB');
  return { name: file.name || '群聊二维码', mime, base64: await fileToBase64(file) };
}

async function readPosterFile(root) {
  const file = root.querySelector('#poster-file')?.files?.[0];
  if (!file) return null;
  const mime = /\.png$/i.test(file.name) ? 'image/png' : /\.jpe?g$/i.test(file.name) ? 'image/jpeg'
    : /\.webp$/i.test(file.name) ? 'image/webp' : null;
  if (!mime) throw new Error('海报仅支持 JPG、PNG 或 WEBP 图片');
  if (!file.size || file.size > 5 * 1024 * 1024) throw new Error('海报不可为空，且不能超过 5MB');
  return { name: file.name, mime, base64: await fileToBase64(file) };
}

async function readPlanFile(root) {
  const file = root.querySelector('#plan-file')?.files?.[0];
  if (!file) return null;
  const name = file.name || '';
  const lower = name.toLowerCase();
  if (!/\.(docx|pdf)$/.test(lower)) throw new Error('方案附件仅支持 DOCX 或 PDF');
  if (file.size > 5 * 1024 * 1024) throw new Error('方案附件不能超过 5MB');
  const mime = lower.endsWith('.pdf') ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  return { name, mime, base64: await fileToBase64(file) };
}

/**
 * 把一个 CSV 文件读成文本。
 * Excel 在中文 Windows 上「另存为 CSV」默认是 GBK，直接按 UTF-8 读会得到乱码，
 * 而且乱码的学号会一路混过格式校验跑到数据库里。所以先严格按 UTF-8 试，失败再退 GB18030。
 */
function readCsvFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const buf = reader.result;
      try {
        resolve({ text: new TextDecoder('utf-8', { fatal: true }).decode(buf), encoding: 'UTF-8' });
      } catch {
        try {
          resolve({ text: new TextDecoder('gb18030').decode(buf), encoding: 'GB18030' });
        } catch {
          reject(new Error('这个文件读不出文字，可能是 xlsx 而不是 csv。用 Excel 另存为 CSV 再试。'));
        }
      }
    };
    reader.onerror = () => reject(new Error('文件读取失败'));
    reader.readAsArrayBuffer(file);
  });
}

/**
 * 读名册/老师/劳动时这类「表格文件」：.xlsx 走 base64 交给服务端解析（读第一张表），
 * .csv 按文本读（UTF-8 优先，失败退 GB18030，Excel 中文另存常见 GBK）。
 * 返回 { kind: 'csv'|'xlsx', text, bufferBase64, label }。
 */
async function readTableFile(file) {
  const name = file.name || '';
  const isXlsx = /\.xlsx$/i.test(name) || file.type === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  if (isXlsx) {
    const base64 = await fileToBase64(file);
    return { kind: 'xlsx', text: '', bufferBase64: base64, label: `${name}（Excel 第一张表）` };
  }
  const { text, encoding } = await readCsvFile(file);
  return { kind: 'csv', text, bufferBase64: null, label: `${name}（按 ${encoding} 解码）` };
}

// ── 活动列表 ────────────────────────────────────────────────────────────
let recruitmentTimer;
// 活动分类筛选：空串表示全部。留在模块级，进活动详情再返回时仍停在刚选的分类。
let activityCategoryFilter = '';

async function renderActivities() {
  const { items } = await api('/api/activities');
  const filter = activityCategoryFilter;
  const visible = filter ? items.filter((a) => a.categoryCode === filter) : items;
  const countOf = (code) => items.filter((a) => a.categoryCode === code).length;
  const chip = (code, label, count) => `<button type="button" class="filter-chip${filter === code ? ' active' : ''}" data-category-filter="${code}" aria-pressed="${filter === code}">${esc(label)}<span class="chip-count">${count}</span></button>`;
  const filterBar = `<div class="filter-bar" role="group" aria-label="按活动分类筛选">${chip('', '全部', items.length)}${CATEGORIES.map((c) => chip(c.code, c.name, countOf(c.code))).join('')}</div>`;
  const emptyText = filter
    ? `「${esc(categoryName(filter))}」分类下暂无活动。`
    : '目前没有可见的活动。';

  const body = visible.length === 0
    ? `<div class="empty">${emptyText}${filter ? ' <button type="button" class="ghost tiny" data-category-clear>查看全部活动</button>' : ''}</div>`
    : visible.map((a) => `
      <div class="card activity-card${a.posterUrl ? ' recruitment-with-poster' : ''}" data-recruitment-end="${esc(a.endAt)}" data-recruitment-until="${esc(a.recruitmentUntil)}">
        ${a.posterUrl ? `<img class="recruitment-poster" src="${esc(a.posterUrl)}" alt="${esc(a.title)}海报" loading="lazy"><div class="recruitment-card-content">` : ''}
        <div class="spread">
          <h3><a class="activity-title-link" href="#/activities/${a.activityId}">${esc(a.title)}</a></h3>
          <span data-recruitment-status class="badge ${a.recruitmentStopped ? 'warn' : 'ok'}">${esc(a.recruitmentStatus)}</span>
        </div>
        <div class="muted">${esc(a.timeText ?? `${a.startText} – ${a.endText}`)}</div>
        <div class="muted">${esc(a.place)}${a.placeNote ? `（${esc(a.placeNote)}）` : ''}</div>
        <div class="tiny muted">${esc(enrollDeadlineSummary(a))}</div>
        <div class="tiny" data-recruitment-countdown ${a.recruitmentStopped ? 'hidden' : ''}>${a.recruitmentStopped ? '' : `剩余 ${esc(a.recruitmentRemainingMinutes)} 分钟`}</div>
        <div class="row" style="margin-top:8px">
          <span class="badge">${esc(a.categoryCode ? categoryName(a.categoryCode) : '未分类')}</span>
          <span class="badge">参与者 ${a.participant.admitted}/${a.participant.capacity} · ${a.participantRecruitmentStopped ? (a.participantEnrollClosed ? '报名已截止' : '名额已满') : `余 ${a.participant.remaining}`}</span>
          <span class="badge">工作人员 ${a.worker.admitted}/${a.worker.capacity} · ${a.workerRecruitmentStopped ? (a.workerEnrollClosed ? '报名已截止' : '名额已满') : `余 ${a.worker.remaining}`}</span>
        </div>
        ${a.posterUrl ? `<p><a href="#/activities/${a.activityId}" class="button ghost" data-recruitment-link>${a.recruitmentStopped ? '查看活动' : '查看报名'}</a></p></div>` : ''}
      </div>`).join('');
  app.innerHTML = layout(`<h1>活动招募</h1>${filterBar}<div id="recruitment-list">${body}</div>`, 'activities');
  bindLogout();
  app.querySelectorAll('[data-category-filter]').forEach((btn) => btn.addEventListener('click', () => {
    activityCategoryFilter = btn.dataset.categoryFilter || '';
    renderActivities();
  }));
  const clearBtn = app.querySelector('[data-category-clear]');
  if (clearBtn) clearBtn.addEventListener('click', () => {
    activityCategoryFilter = '';
    renderActivities();
  });
  clearTimeout(recruitmentTimer);
  const list = document.getElementById('recruitment-list');
  const update = () => {
    if (!list.isConnected) return;
    const now = Date.now();
    let next = Infinity;
    let reload = false;
    for (const card of list.querySelectorAll('[data-recruitment-end]')) {
      const end = Date.parse(card.dataset.recruitmentEnd);
      if (end <= now) { card.remove(); continue; }
      if (Number.isFinite(end)) next = Math.min(next, end - now);
      const countdown = card.querySelector('[data-recruitment-countdown]');
      if (countdown.hidden) continue;
      const until = Date.parse(card.dataset.recruitmentUntil);
      if (!Number.isFinite(until)) { countdown.hidden = true; continue; }
      const left = until - now;
      if (left <= 0) {
        // 工作人员/参与者截止时间分开后，一类到点只重画列表取最新状态，不能把整场标成停止招募
        countdown.hidden = true;
        reload = true;
      } else {
        countdown.textContent = `剩余 ${Math.ceil(left / 60000)} 分钟`;
        next = Math.min(next, left % 60000 || 60000);
      }
    }
    if (reload) { renderActivities(); return; }
    if (!list.firstElementChild) list.innerHTML = `<div class="empty">${emptyText}</div>`;
    if (Number.isFinite(next)) recruitmentTimer = setTimeout(update, Math.min(next, 60000));
  };
  update();
}

// ── 流程步骤（活动详情与方案审阅共用） ──────────────────────────────────
function stepsBlock(steps, hints = []) {
  if (!steps || steps.length === 0) return '<p class="muted">未填写活动流程。</p>';
  const items = steps.map((s) => `
    <li>
      <span class="badge tiny">第 ${s.no} 步</span>
      <span>${esc(s.text)}</span>
      ${s.tags.length ? `<span class="tiny muted">（${s.tags.map((t) => esc(t)).join(' / ')}）</span>` : ''}
    </li>`).join('');
  return `
    <ol class="steps">${items}</ol>
    ${hints && hints.length ? `<p class="tiny muted">自动核对（按文字关键词识别，可能误判，例如写「扫码入册」不含「签到」二字）：${hints.map((h) => esc(h)).join('、')}。仅供参考，请以流程内容本身为准。</p>` : ''}`;
}

// ── 活动详情 ────────────────────────────────────────────────────────────
async function renderActivityDetail(id, message = '', isError = false) {
  let item;
  try {
    ({ item } = await api(`/api/activities/${id}`));
  } catch {
    app.innerHTML = layout('<div class="empty">活动不存在或已下线。</div>', 'activities');
    bindLogout();
    return;
  }

  const mine = item.myEnrollment;
  const postRows = item.posts.map((p) => `
    <tr>
      <td>${esc(p.name)}</td>
      <td>${esc(p.duties ?? '—')}<div class="tiny muted">能力要求：${p.requirements ? esc(p.requirements) : '不限'}</div></td>
      <td>${hoursText(p.presetMinutes ?? p.preset_minutes)}</td>
      <td>${p.remaining}/${p.capacity}</td>
    </tr>`).join('');

  const workerClosed = item.workerEnrollClosed ?? item.enrollClosed ?? false;
  const participantClosed = item.participantEnrollClosed ?? item.enrollClosed ?? false;
  const workerDeadlineText = item.workerEnrollDeadlineText ?? item.enrollDeadlineText ?? '—';
  const participantDeadlineText = item.participantEnrollDeadlineText ?? item.enrollDeadlineText ?? '—';
  const activeEnrollments = (item.myEnrollments ?? []).filter(e => ['pending', 'admitted', 'waitlisted'].includes(e.status));
  const kindClosed = (kind) => (kind === 'worker' ? workerClosed : participantClosed);
  let actionBlock = '';
  if (!isStudent(state.user)) {
    actionBlock = `<div class="notice">本活动不向你开放报名。</div>`;
  } else if (workerClosed && participantClosed) {
    actionBlock = `<div class="notice">工作人员报名已于 ${esc(workerDeadlineText)} 截止；参与者报名已于 ${esc(participantDeadlineText)} 截止。如果已经报名，可以在「我的报名」查看状态。</div>`;
  } else if (activeEnrollments.length) {
    const mineText = activeEnrollments.filter(e => e.status === 'admitted').map(e => {
      const p = item.posts.find(x => x.postId === e.admittedPostId);
      return p ? `岗位「${esc(p.name)}」` : (e.kind === 'participant' ? '参与者' : '工作人员');
    }).join('、');
    const cancelBtns = activeEnrollments.filter(e => !kindClosed(e.kind))
      .map(e => `<button class="ghost danger enroll-cancel" data-cancel-enrollment="${e.enrollmentId}">取消报名</button>`).join('');
    actionBlock = `
      <div class="notice">
        <div>你已报名${mineText ? `：${mineText}` : ''}。点击其他岗位仍可继续报名，工作人员最多两个岗位；参与者与工作人员不能同时报名。报名截止前可以取消报名，取消后按未报名处理，可重新报名。${workerClosed ? ' 工作人员报名已截止。' : ''}${participantClosed ? ' 参与者报名已截止。' : ''}</div>
        ${cancelBtns ? `<div class="row" style="margin-top:8px">${cancelBtns}</div>` : ''}
      </div>`;
  } else {
    actionBlock = `
      <h2>报名</h2>
      <div class="card">
        <p>点击下方按钮即可立即占用名额。工作人员最多报名两个岗位，参与者与工作人员只能二选一。</p>
        ${!workerClosed && !participantClosed ? '' : `<div class="notice">${workerClosed ? `工作人员报名已于 ${esc(workerDeadlineText)} 截止。` : ''}${participantClosed ? `参与者报名已于 ${esc(participantDeadlineText)} 截止。` : ''}</div>`}
        ${!participantClosed && item.participant.remaining > 0 && !item.myEnrollments?.some(e => e.kind === 'worker' && e.status === 'admitted') ? '<button id="participant-apply">报名参与者</button>' : ''}
      </div>`;
  }

  app.innerHTML = layout(`
    ${notice(message, isError ? 'error' : '')}
    ${backLink('#/activities', '活动列表')}
    <h1>${esc(item.title)}</h1>
    ${(item.category || item.ownerName) ? `<p class="tiny muted" style="margin-top:-6px">${item.category ? `活动分类：${esc(categoryName(item.category))}` : ''}${item.category && item.ownerName ? ' · ' : ''}${item.ownerName ? `负责人：${esc(item.ownerName)}` : ''}</p>` : ''}
    ${item.posterUrl ? `<div class="card"><img class="recruitment-poster" src="${esc(item.posterUrl)}" alt="活动海报"></div>` : ''}
    <div class="card">
      <div><strong>${esc(item.timeText ?? `${item.startText} – ${item.endText}`)}</strong></div>
      <div>场地：${esc(item.place)}${item.placeNote ? ` <span class="muted">（${esc(item.placeNote)}）</span>` : ''}</div>
      <div class="tiny muted" style="margin-top:6px">
        ${esc(enrollDeadlineSummary(item))}
      </div>
      <div class="row" style="margin-top:8px">
        <span class="badge">参与者 ${item.participant.admitted}/${item.participant.capacity}，余 ${item.participant.remaining}</span>
        ${item.participant.waitlisted ? `<span class="badge warn">候补 ${item.participant.waitlisted}</span>` : ''}
      </div>
    </div>

    <h2>参加这个活动会经过什么</h2>
    <div class="card">
      <ol class="steps">
        <li>在此页点击岗位或参与者报名按钮，名额实时占用，成功后立即确认。</li>
        <li>录取后，本页与「我的报名」会出现群入口，进群对接具体安排。</li>
        <li>按上面写的时间到场，完成<strong>签到</strong>；结束时完成<strong>签退</strong>。</li>
        <li>签到签退都正常的，系统按岗位预设劳动时直接报学工批准，你不需要操作。</li>
        <li>没签到、没签退、加班或替班等情况，由负责人提交异常申报，学工核实后才记录。</li>
        <li>已记录的劳动时在「我的劳动时」查看，按活动、咖啡屋、劳动维护场地、学校统一发放分类累计。</li>
      </ol>
    </div>

    ${item.background ? `<h2>活动背景与目的</h2><p>${esc(item.background)}</p>` : ''}
    ${item.content ? `<h2>活动内容与形式</h2><p>${esc(item.content)}</p>` : ''}
    <h2>活动流程</h2>
    ${stepsBlock(item.processSteps, [])}

    <h2>劳动岗位</h2>
    <table>
      <thead><tr><th>岗位</th><th>职责与要求</th><th>劳动时</th><th>剩余/名额</th><th>报名</th></tr></thead>
      <tbody>${item.posts.length ? item.posts.map((p) => {
      const enrolled = item.myEnrollments?.some(e => e.status === 'admitted' && (e.admittedPostId === p.postId || e.secondAdmittedPostId === p.postId));
        return `<tr>
          <td>${esc(p.name)}</td>
          <td>${esc(p.duties ?? '—')}<div class="tiny muted">能力要求：${p.requirements ? esc(p.requirements) : '不限'}</div></td>
          <td>${hoursText(p.presetMinutes ?? p.preset_minutes)}</td>
          <td>${p.remaining}/${p.capacity}</td>
          <td>${enrolled ? '<span class="badge ok">已报名</span>' : isStudent(state.user) && !workerClosed && p.remaining > 0 && !item.myEnrollments?.some(e => e.kind === 'participant' && e.status === 'admitted') ? `<button class="post-apply" data-post-id="${p.postId}">报名</button>` : '<span class="muted">不可报名</span>'}</td>
        </tr>`;
      }).join('') : '<tr><td colspan="5" class="muted">未设置岗位</td></tr>'}</tbody>
    </table>
    <p class="tiny muted">岗位劳动时为预设值，最终认定以签到签退记录与管理员批准结果为准，不是参加即得。</p>

    ${actionBlock}

    ${item.groupLink ? `
      <h2>群入口</h2>
      <div class="card">
        ${item.groupLink.qrAttachmentId ? `<p><img class="group-qr-img" src="/api/activity-group-qr/${item.groupLink.qrAttachmentId}" alt="群聊二维码"></p>` : ''}
        ${item.groupLink.url ? `<p><a href="${esc(item.groupLink.url)}" target="_blank" rel="noopener">加入群聊</a></p>` : ''}
        ${item.groupLink.note ? `<p class="tiny muted">${esc(item.groupLink.note)}</p>` : ''}
      </div>` : ''}
  `, 'activities');

  bindLogout();

  app.querySelectorAll('.post-apply').forEach((btn) => btn.addEventListener('click', async () => {
    btn.disabled = true;
    try {
      await api(`/api/activities/${id}/apply`, { method: 'POST', body: { kind: 'worker', postId: Number(btn.dataset.postId) } });
      await renderActivityDetail(id, '报名成功，岗位名额已立即占用。');
    } catch (err) {
      await renderActivityDetail(id, err.message, true);
    }
  }));
  const participantBtn = document.getElementById('participant-apply');
  if (participantBtn) participantBtn.addEventListener('click', async () => {
    participantBtn.disabled = true;
    try {
      await api(`/api/activities/${id}/apply`, { method: 'POST', body: { kind: 'participant' } });
      await renderActivityDetail(id, '报名成功，参与者名额已立即占用。');
    } catch (err) {
      await renderActivityDetail(id, err.message, true);
    }
  });

  // 取消报名：报名截止前可取消（后端还会按工作人员/参与者各自的截止时间再校验一次）
  app.querySelectorAll('[data-cancel-enrollment]').forEach((btn) => btn.addEventListener('click', () => armConfirm(btn, '再点一次确认取消报名', async () => {
    btn.disabled = true;
    try {
      await api(`/api/enrollments/${btn.dataset.cancelEnrollment}/withdraw`, { method: 'POST', body: {} });
      await renderActivityDetail(id, '已取消报名，可按未报名重新报名。');
    } catch (err) {
      await renderActivityDetail(id, err.message, true);
    }
  })));

  // 即时抢票不再使用旧的整页报名表单；岗位按钮和参与者按钮是唯一入口。

}

// ── 我的报名 ────────────────────────────────────────────────────────────
async function renderMyEnrollments(message = '', isError = false) {
  const { items } = await api('/api/my/enrollments');
  const rows = items.map((it) => `
    <div class="card">
      <div class="spread">
        <h3><a href="${it.status === 'admitted' ? `#/my/enrollments/${it.enrollmentId}` : `#/activities/${it.activityId}`}">${esc(it.title)}</a></h3>
        <span class="badge ${it.status === 'admitted' ? 'ok' : it.status === 'waitlisted' ? 'warn' : ''}">${STATUS_TEXT[it.status] ?? it.status}</span>
      </div>
      <div class="muted">${esc(it.startText)} – ${esc(it.endText)} · ${esc(it.place)}</div>
      <div class="row" style="margin-top:8px">
        <span class="badge">${KIND_TEXT[it.kind] ?? it.kind}</span>
        ${it.admittedPost ? `<span class="badge ok">岗位：${esc(it.admittedPost.name)}</span>` : ''}
        ${it.secondAdmittedPost ? `<span class="badge ok">岗位：${esc(it.secondAdmittedPost.name)}</span>` : ''}
        ${it.queueSeq ? `<span class="badge warn">候补第 ${it.queueSeq} 位</span>` : ''}
      </div>
      ${it.status === 'admitted' ? `
        <div class="row" style="margin-top:8px">
          <span class="badge ${it.checkin?.checkedIn ? 'ok' : ''}">${it.checkin?.checkedIn ? '已签到' : '未签到'}</span>
          <span class="badge ${it.checkin?.checkedOut ? 'ok' : ''}">${it.checkin?.checkedOut ? '已签退' : '未签退'}</span>
        </div>` : ''}
      ${it.eligibilityNote ? `<div class="tiny muted">说明：${esc(it.eligibilityNote)}</div>` : ''}
      ${it.groupLink ? `<div style="margin-top:8px">${it.groupLink.qrAttachmentId ? `<p><img class="group-qr-img" src="/api/activity-group-qr/${it.groupLink.qrAttachmentId}" alt="群聊二维码"></p>` : ''}${it.groupLink.url ? `<a href="${esc(it.groupLink.url)}" target="_blank" rel="noopener">加入群聊</a>` : ''}${it.groupLink.note ? `<div class="tiny muted">${esc(it.groupLink.note)}</div>` : ''}</div>` : ''}
      ${['pending', 'admitted', 'waitlisted'].includes(it.status) ? (it.canCancel
        ? `<div class="row" style="margin-top:8px;align-items:center"><button class="ghost danger enroll-cancel" data-cancel-enrollment="${it.enrollmentId}">取消报名</button><span class="tiny muted" style="line-height:2.6">${it.cancelDeadlineText ? `请在 ${esc(it.cancelDeadlineText)} 前取消` : '报名截止前可取消'}</span></div>`
        : '<div class="tiny muted" style="margin-top:8px">报名已截止，不能取消报名。</div>') : ''}
    </div>`).join('');

  app.innerHTML = layout(`${notice(message, isError ? 'error' : '')}<h1>我的报名</h1>${rows || '<div class="empty">还没有报名任何活动。</div>'}`, 'enrollments');
  bindLogout();

  // 取消报名：二次确认后调用；取消后该记录不再出现在「我的报名」，可重新报名。
  app.querySelectorAll('[data-cancel-enrollment]').forEach((btn) => btn.addEventListener('click', () => armConfirm(btn, '再点一次确认取消报名', async () => {
    btn.disabled = true;
    try {
      await api(`/api/enrollments/${btn.dataset.cancelEnrollment}/withdraw`, { method: 'POST', body: {} });
      await renderMyEnrollments('已取消报名，可按未报名重新报名。');
    } catch (err) {
      await renderMyEnrollments(err.message, true);
    }
  })));
}

// ── 我的报名：已录取活动的安排页 ────────────────────────────────────────
// 从「我的报名」点已录取活动的标题进入：工作人员只看地点、时间、自己的岗位、
// 岗位职责与群入口（有的话），参与者只看地点、时间与群入口（有的话）；
// 签到窗口开放后追加签到/签退状态。招募流程、岗位表与报名入口留在活动浏览页。
async function renderMyEnrollmentDetail(enrollmentId) {
  let items;
  try {
    ({ items } = await api('/api/my/enrollments'));
  } catch (err) {
    app.innerHTML = layout(`${backLink('#/my/enrollments', '我的报名')}<div class="notice error">${esc(err.message)}</div>`, 'enrollments');
    bindLogout();
    return;
  }
  const it = items.find((x) => x.enrollmentId === enrollmentId);
  if (!it) {
    app.innerHTML = layout(`
      ${backLink('#/my/enrollments', '我的报名')}
      <h1>我的报名</h1>
      <div class="empty">报名记录不存在或已取消报名。</div>`, 'enrollments');
    bindLogout();
    return;
  }
  // 只有已录取走本页；候补等未录取状态保持原活动详情。
  if (it.status !== 'admitted') {
    location.hash = `#/activities/${it.activityId}`;
    return;
  }

  const posts = [it.admittedPost, it.secondAdmittedPost].filter(Boolean);
  const postBlock = it.kind === 'worker' ? `
    <h2>我的岗位</h2>
    <div class="card">
      ${posts.length ? posts.map((p, i) => `
        <div${i ? ' style="margin-top:12px;padding-top:12px;border-top:1px solid var(--line)"' : ''}>
          <div class="spread"><strong>${esc(p.name)}</strong><span class="badge ok">工作人员</span></div>
          <div class="muted" style="margin-top:4px">岗位职责：${esc(p.duties || '—')}</div>
        </div>`).join('') : '<div class="muted">岗位信息待确认。</div>'}
    </div>` : '';

  const gl = it.groupLink && (it.groupLink.qrAttachmentId || it.groupLink.url || it.groupLink.note) ? it.groupLink : null;
  const groupBlock = gl ? `
    <h2>群入口</h2>
    <div class="card">
      ${gl.qrAttachmentId ? `<p><img class="group-qr-img" src="/api/activity-group-qr/${gl.qrAttachmentId}" alt="群聊二维码"></p>` : ''}
      ${gl.url ? `<p><a href="${esc(gl.url)}" target="_blank" rel="noopener">加入群聊</a></p>` : ''}
      ${gl.note ? `<p class="tiny muted" style="margin-bottom:0">${esc(gl.note)}</p>` : ''}
    </div>` : '';

  const showCheckin = it.checkinStarted || it.checkin?.checkedIn || it.checkin?.checkedOut;
  const checkinBlock = showCheckin ? `
      <div class="row" style="margin-top:8px">
        <span class="badge ${it.checkin?.checkedIn ? 'ok' : ''}">${it.checkin?.checkedIn ? '已签到' : '未签到'}</span>
        <span class="badge ${it.checkin?.checkedOut ? 'ok' : ''}">${it.checkin?.checkedOut ? '已签退' : '未签退'}</span>
      </div>` : '';

  app.innerHTML = layout(`
    ${backLink('#/my/enrollments', '我的报名')}
    <h1>${esc(it.title)}</h1>
    <div class="card">
      <div><strong>活动时间：${esc(it.startText)} – ${esc(it.endText)}</strong></div>
      <div>活动地点：${esc(it.place)}${it.placeNote ? ` <span class="muted">（${esc(it.placeNote)}）</span>` : ''}</div>${checkinBlock}
    </div>
    ${postBlock}
    ${groupBlock}
  `, 'enrollments');
  bindLogout();
}

// ── 我的邀请 ────────────────────────────────────────────────────────────
async function renderMyInvitations(message = '', isError = false) {
  const { items } = await api('/api/my/invitations');
  const cards = items.map((inv) => `
    <div class="card">
      <h3>${esc(inv.activityTitle)}</h3>
      <div class="muted">${esc(inv.activityStartText)} · ${esc(inv.place)}</div>
      <table>
        <tr><th>岗位</th><td>${esc(inv.postName)}</td></tr>
        <tr><th>职责</th><td>${esc(inv.duties ?? '—')}</td></tr>
        <tr><th>能力要求</th><td>${esc(inv.requirements ?? '不限')}</td></tr>
        <tr><th>工作时段</th><td>${esc(inv.workStart ?? '与活动同期')}${inv.workEnd ? ` – ${esc(inv.workEnd)}` : ''}</td></tr>
        <tr><th>劳动时</th><td>${hoursText(inv.presetMinutes)}</td></tr>
        <tr><th>答复期限</th><td>${esc(inv.deadlineText)}</td></tr>
      </table>
      <div class="row" style="margin-top:10px">
        <button data-accept="${inv.invitationId}">接受</button>
        <button class="ghost" data-decline="${inv.invitationId}">拒绝</button>
      </div>
      <div class="tiny muted" style="margin-top:8px">未在期限内答复视为未接受，该调剂会自动失效。</div>
    </div>`).join('');

  app.innerHTML = layout(`
    ${notice(message, isError ? 'error' : '')}
    <h1>岗位调剂</h1>
    <p class="muted">负责人可能为没录取的岗位候补调剂一个岗位，向你提出一份调剂，等你确认。拒绝不影响原志愿与候补顺位；不答复不等于接受。</p>
    ${cards || '<div class="empty">目前没有待确认的岗位调剂。</div>'}`, 'invitations');
  bindLogout();

  app.querySelectorAll('[data-accept]').forEach((b) => b.addEventListener('click', () => respondInvitation(b.dataset.accept, true)));
  app.querySelectorAll('[data-decline]').forEach((b) => b.addEventListener('click', () => respondInvitation(b.dataset.decline, false)));
}

async function respondInvitation(id, accept) {
  try {
    const r = await api(`/api/invitations/${id}/respond`, { method: 'POST', body: { accept } });
    if (r.accepted === false) await renderMyInvitations(r.message || '无法接受该调剂。', true);
    else await renderMyInvitations(accept ? '已接受，岗位已确定。' : '已拒绝，你仍在候补中。');
  } catch (err) {
    await renderMyInvitations(err.message, true);
  }
}

// ── 我的劳动时 ──────────────────────────────────────────────────────────
// 每个来源分类一张卡；点卡片展开该分类下参与的活动、本人身份与劳动时（再点收起）。
async function renderMyHours() {
  const data = await api('/api/hours/mine');
  const s = data.summary;
  const details = data.details ?? null;

  const detailPanel = (key) => {
    const d = details?.[key];
    if (!d) {
      return `<div class="card hours-detail" id="hours-detail-${key}" data-hours-panel="${key}" hidden>
        <div class="tiny muted">当前服务端没有返回该分类的参与明细，请刷新页面；仍然如此请联系管理员。</div>
      </div>`;
    }
    const rows = d.items.map((it) => `
      <tr>
        <td>${esc(it.title)}${it.occurredOn ? `<div class="tiny muted">${esc(it.occurredOn)}</div>` : ''}</td>
        <td>${esc(it.identity || '—')}</td>
        <td>${hoursText(it.netMinutes)}${it.adjustedMinutes ? `<div class="tiny muted">原始 ${hoursText(it.baseMinutes)}，调整 ${it.adjustedMinutes > 0 ? '+' : ''}${hoursText(it.adjustedMinutes)}</div>` : ''}</td>
      </tr>`).join('');
    return `<div class="card hours-detail" id="hours-detail-${key}" data-hours-panel="${key}" hidden>
      <div class="spread">
        <strong>${esc(d.label)} · 参与明细</strong>
        <span class="tiny muted">共 ${d.count} 条，合计 ${hoursText(d.totalMinutes)}</span>
      </div>
      ${d.items.length ? `
        <table>
          <thead><tr><th>参与的活动 / 事由</th><th>我的身份</th><th>劳动时</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
        <p class="tiny muted">只列已正式记录的条目，劳动时为有效净额；待批准的不计入。</p>` : '<div class="empty">该分类暂无已记录的劳动时。</div>'}
    </div>`;
  };

  const cards = Object.entries(s.bySource).map(([key, v]) => `
    <button type="button" class="card source-card" data-hours-source="${key}" aria-expanded="false" aria-controls="hours-detail-${key}">
      <span class="spread">
        <span>${esc(v.label)}</span>
        <span><strong>${hoursText(v.totalMinutes)}</strong></span>
      </span>
      ${v.adjustedMinutes !== 0 ? `<span class="tiny muted source-sub">原始 ${hoursText(v.baseMinutes)}，调整 ${v.adjustedMinutes > 0 ? '+' : ''}${hoursText(v.adjustedMinutes)}</span>` : ''}
      <span class="tiny source-toggle">点击查看参与的活动、身份与劳动时 ▾</span>
    </button>
    ${detailPanel(key)}`).join('');

  const rows = data.ledger.map((r) => `
    <tr>
      <td>${esc(String(r.recorded_at).slice(0, 10))}</td>
      <td>${esc(r.sourceLabel)}</td>
      <td>${hoursText(r.netMinutes)}</td>
    </tr>`).join('');

  app.innerHTML = layout(`
    <h1>我的劳动时</h1>
    <div class="card">
      <div class="spread">
        <div class="muted">劳动时累计总量</div>
        <div><strong style="font-size:20px">${hoursText(s.totalMinutes)}</strong></div>
      </div>
      ${s.hasRecords ? '' : '<div class="tiny muted">尚无已记录的劳动时。提交与审核中的记录不计入累计。</div>'}
    </div>
    ${cards}
    ${data.ledger.length ? `
      <h2>劳动时认定明细</h2>
      <table><thead><tr><th>记录时间</th><th>来源</th><th>劳动时</th></tr></thead><tbody>${rows}</tbody></table>
      <p class="tiny muted">明细只含已正式记录的条目；已提交但尚未批准的记录不在其中。</p>` : ''}
  `, 'hours');
  bindLogout();

  const sourceBtns = [...app.querySelectorAll('[data-hours-source]')];
  const collapseAll = () => {
    for (const btn of sourceBtns) {
      btn.setAttribute('aria-expanded', 'false');
      const toggle = btn.querySelector('.source-toggle');
      if (toggle) toggle.textContent = '点击查看参与的活动、身份与劳动时 ▾';
      const panel = document.getElementById(`hours-detail-${btn.dataset.hoursSource}`);
      if (panel) panel.hidden = true;
    }
  };
  for (const btn of sourceBtns) {
    btn.addEventListener('click', () => {
      const willOpen = btn.getAttribute('aria-expanded') !== 'true';
      collapseAll();
      if (!willOpen) return;
      btn.setAttribute('aria-expanded', 'true');
      const toggle = btn.querySelector('.source-toggle');
      if (toggle) toggle.textContent = '收起 ▴';
      const panel = document.getElementById(`hours-detail-${btn.dataset.hoursSource}`);
      if (panel) panel.hidden = false;
    });
  }
}

// ── 现场签到（学生端） ──────────────────────────────────────────────────
// 学生用手机扫码进入，或从导航直接进。二维码里的 tick/sign 用来证明
// 「这是负责人此刻要签的这场活动、且没过期」，本人身份仍靠登录态。
async function renderCheckin(activityId = null, tick = null, sign = null, message = '', isError = false) {
  let items = [];
  try {
    ({ items } = await api('/api/my/checkin'));
  } catch (err) {
    app.innerHTML = layout(`<div class="notice error">${esc(err.message)}</div>`, 'checkin');
    bindLogout();
    return;
  }

  const doAction = async (actId, kind) => {
    try {
      // 扫码进入时带 tick/sign；票据是签到的唯一凭证，必须带上。
      const body = { activityId: actId, kind };
      if (tick && sign && Number(activityId) === actId) {
        body.tick = tick; body.sign = sign;
      }
      const r = await api('/api/checkin', { method: 'POST', body });
      // 用服务端返回的实际动作（签到/签退）提示，auto 模式下由服务端决定。
      await renderCheckin(null, null, null,
        `${r.kind === 'check_in' ? '签到' : '签退'}成功 · ${esc(r.occurredAtText)}${r.role === 'worker' ? ' · 工作人员' : ' · 参与者'}`);
    } catch (err) {
      await renderCheckin(null, null, null, err.message, true);
    }
  };

  const cards = items.map((it) => `
    <div class="card">
      <div class="spread">
        <div><strong>${esc(it.title)}</strong></div>
        <span class="badge ${it.role === 'worker' ? '' : 'warn'}">${it.role === 'worker' ? '工作人员' : '参与者'}</span>
      </div>
      <div class="muted">${esc(it.timeText)} · ${esc(it.place)}</div>
      <div class="row" style="margin-top:10px">
        <span class="badge ${it.checkedIn ? 'ok' : ''}">${it.checkedIn ? '已签到' : '未签到'}</span>
        <span class="badge ${it.checkedOut ? 'ok' : ''}">${it.checkedOut ? '已签退' : '未签退'}</span>
      </div>
    </div>`).join('');

  app.innerHTML = layout(`
    ${notice(message, isError ? 'error' : '')}
    <h1>现场签到</h1>
    <p class="muted">签到和签退都靠现场扫同一个二维码完成。你可以在「我的报名」里查看签到状态。</p>
    ${cards || '<div class="empty">当前没有可签到的活动。</div>'}
    <p class="tiny muted">参与者签到不自动计劳动时；如需计入，由活动负责人在异常申报里提交。</p>
  `, 'checkin');
  bindLogout();

  // 扫码直达：URL 里带了活动与票据，自动判断签到还是签退（一个码管到底）。
  if (activityId && tick && sign) {
    const target = items.find((it) => it.activityId === Number(activityId));
    if (target) {
      await doAction(Number(activityId), 'auto');
    }
  }
}

// ── 消息 ────────────────────────────────────────────────────────────────
// 系统的通知一直在投递（报名结果、调剂、活动变动、申报结论），但一直没有收件箱，
// 学生看不到就等于没发。这一页就是补上这一端。
async function renderMessages(message = '', isError = false, onlyUnread = false) {
  let data;
  try {
    data = await api(`/api/my/messages${onlyUnread ? '?onlyUnread=1' : ''}`);
  } catch (err) {
    app.innerHTML = layout(`<div class="notice error">${esc(err.message)}</div>`, 'messages');
    bindLogout();
    return;
  }
  state.unread = Number(data.unread) || 0;

  const rows = (data.items ?? []).map((m) => `
    <div class="card ${m.read ? '' : 'unread'}" data-msg="${m.id}">
      <div class="spread">
        <div>
          <span class="badge">${esc(m.categoryText)}</span>
          <strong style="margin-left:6px">${esc(m.title)}</strong>
        </div>
        <span class="tiny muted">${esc(m.createdAtText ?? m.createdAt ?? '')}</span>
      </div>
      ${m.body ? `<div style="margin-top:6px">${esc(m.body)}</div>` : ''}
      <div class="row" style="margin-top:8px">
        ${m.link ? `<a class="tiny" href="#${esc(m.link)}" data-goto="${m.id}">去看看 →</a>` : ''}
        ${m.read ? '<span class="tiny muted">已读</span>' : `<button class="ghost tiny" data-mark="${m.id}">标为已读</button>`}
      </div>
    </div>`).join('');

  app.innerHTML = layout(`
    ${notice(message, isError ? 'error' : '')}
    <h1>消息</h1>
    <div class="spread">
      <p class="muted" style="margin:0">共 ${(data.items ?? []).length} 条${onlyUnread ? '未读' : ''}通知。</p>
      <div class="row">
        <a class="tiny" href="#/my/messages${onlyUnread ? '' : '/unread'}">${onlyUnread ? '看全部' : '只看未读'}</a>
        ${state.unread > 0 ? '<button class="ghost tiny" id="msg-all">全部标为已读</button>' : ''}
      </div>
    </div>
    ${rows || '<div class="empty">没有消息。</div>'}`, 'messages');
  bindLogout();

  const reload = (msg, err) => renderMessages(msg, err, onlyUnread);

  app.querySelectorAll('[data-mark]').forEach((b) => b.addEventListener('click', async () => {
    try {
      await api('/api/my/messages/read', { method: 'POST', body: { ids: [Number(b.dataset.mark)] } });
      await refreshUnread();
      await reload();
    } catch (err) { await reload(err.message, true); }
  }));

  // 点「去看看」顺带标已读：既然已经去看内容了，还留着未读标记就是假的。
  app.querySelectorAll('[data-goto]').forEach((a) => a.addEventListener('click', async () => {
    try {
      await api(`/api/my/messages/${Number(a.dataset.goto)}/read`, { method: 'POST' });
      await refreshUnread();
    } catch { /* 标已读失败不该挡住跳转 */ }
  }));

  const all = document.getElementById('msg-all');
  if (all) all.addEventListener('click', () => armConfirm(all, '再点一次全部标为已读', async () => {
    try {
      await api('/api/my/messages/read', { method: 'POST', body: {} });
      await refreshUnread();
      await reload('已全部标为已读。');
    } catch (err) { await reload(err.message, true); }
  }));
}

// ── 我的申请 ────────────────────────────────────────────────────────────
async function renderMyApplications(message = '', isError = false) {
  const { items } = await api('/api/my/applications');
  const cards = items.map((a) => `
    <div class="card">
      <div class="spread">
        <h3><a href="#/my/applications/${a.id}">${esc(a.title)}</a></h3>
        <span class="badge ${a.current_stage === 'published' ? 'ok' : String(a.current_stage).startsWith('returned') ? 'warn' : ''}">${STAGE_TEXT[a.current_stage] ?? a.current_stage}</span>
      </div>
      <div class="tiny muted">方案版本 ${a.version_count} · 更新于 ${shortTime(a.updated_at)}</div>
      <div class="tiny muted" style="margin-top:6px">${esc(STAGE_NEXT[a.current_stage] ?? '')}</div>
    </div>`).join('');

  app.innerHTML = layout(`
    ${notice(message, isError ? 'error' : '')}
    <h1>我的申请</h1>
    <p><a href="#/apply">＋ 申请一个新活动</a></p>
    ${cards || '<div class="empty">还没有提交过活动申请。</div>'}`, 'applications');
  bindLogout();
}

// ── 方案表单（新申请 / 补正编辑 共用一份） ──────────────────────────────
// 一份定义三处用：画表单、提交校验、生成申请表。这里只负责画与读。

function localInput(v) {
  if (!v) return '';
  return String(v).replace(' ', 'T').slice(0, 16);
}

function postRowHtml(i, p = {}) {
  // 已存过的岗位带 preset_minutes（分钟，权威值）；新行只有小时输入
  const hours = Number.isFinite(p.preset_minutes)
    ? Number((p.preset_minutes / 60).toFixed(2))
    : (Number.isFinite(p.hours) ? p.hours : 3);
  const minutesHint = Number.isFinite(p.preset_minutes)
    ? `<div class="tiny muted">按 ${p.preset_minutes} 分钟记录${p.preset_minutes % 30 === 0 ? '' : '（不是 0.5 小时整数倍，最终认定待确认）'}</div>`
    : '';
  return `
    <div class="post-row" data-row="${i}" style="border-top:1px solid var(--line);padding-top:10px;margin-top:10px">
      <div class="row"><strong class="tiny">岗位 ${i + 1}</strong><button type="button" class="ghost tiny" data-remove="${i}">删除</button></div>
      <label>岗位名称<span class="req-mark req">必填</span></label><input data-f="name" maxlength="40" value="${esc(p.name ?? '')}">
      <label>职责范围<span class="req-mark req">必填</span></label><input data-f="duties" maxlength="120" value="${esc(p.duties ?? '')}">
      <label>能力要求<span class="req-mark opt">选填</span></label><input data-f="requirements" maxlength="80" placeholder="留空表示不限" value="${esc(p.requirements ?? '')}">
      <div class="row form-grid" style="margin-top:8px">
        <div style="flex:1"><label>人数<span class="req-mark req">必填</span></label><input data-f="capacity" type="number" min="1" step="1" value="${Number(p.capacity ?? 1)}"></div>
        <div style="flex:1"><label>劳动时<span class="req-mark req">必填</span></label>
          <div class="row"><input data-f="hours" type="number" min="0.5" step="0.5" value="${hours}" style="flex:1"><span class="muted" style="line-height:2.4">小时</span></div>
          ${minutesHint}
        </div>
      </div>
    </div>`;
}

function planFormHtml(p = {}, { reviewers = [], teachers = reviewers, showReviewer = false } = {}) {
  const posts = Array.isArray(p.posts) && p.posts.length ? p.posts : [{}];
  const teacherOptions = (selected, list = teachers) => list.map((r) => `<option value="${r.id}" ${Number(selected) === r.id ? 'selected' : ''}>${esc(r.name)} · 企业微信：${esc(r.hidden ? '未公开' : (r.wechat || '未提供'))} · 邮箱：${esc(r.hidden ? '未公开' : (r.email || '未提供'))}</option>`).join('');
  const teacherPicker = (id, searchId, label, selected, list, required = false) => `
    <label for="${id}" class="sr-only">${esc(label)}</label>
    <button type="button" class="ghost" id="${id}-open" aria-haspopup="dialog">选择老师</button>
    <select id="${id}" ${required ? 'required ' : ''}hidden><option value="">请选择${label}</option>${teacherOptions(selected, list)}</select>
    <dialog id="${id}-dialog" class="teacher-picker" aria-labelledby="${id}-heading">
      <div class="spread"><h2 id="${id}-heading">选择${label}</h2><button type="button" class="ghost" data-close>关闭</button></div>
      <input id="${searchId}" type="search" placeholder="搜索姓名、企业微信或邮箱" aria-label="搜索${label}" autofocus>
      <div class="teacher-picker-results" data-results></div>
      <p class="muted" data-empty role="status" hidden>当前无匹配结果，请检查输入。</p>
    </dialog>`;

  // 七个步骤：顶部数字按钮可点击跳转；一次只显示当前步骤的面板；标题与必填标记都写在面板里。
  // 标题写「这一步要填什么」，用字段本身的名字，不用「基本信息」这类概括名。
  const steps = [
    { title: '活动主题与类型', desc: '先给活动起个名字，并选对活动类型。' },
    { title: '活动内容与流程', desc: '写清具体做什么、怎么组织，以及当天的流程安排。' },
    { title: '活动时间', desc: '按北京时间选择开始与结束时间，结束必须晚于开始。' },
    { title: '活动地点与人数', desc: '填活动在哪里办，以及预计有多少学生参加（不含工作人员）。' },
    { title: '劳动岗位', desc: '至少设置一个岗位，写清名称、职责、人数与劳动时。' },
    { title: '联系电话与附件', desc: '填负责人的联系电话，按需上传海报和方案附件。' },
    { title: '指导老师与审核人', desc: '选择指导老师和一级审核人，确认后提交审核。' }
  ];
  const req = '<span class="req-mark req">必填</span>';
  const opt = '<span class="req-mark opt">选填</span>';
  const stepHead = (i) => `<h2 class="step-title" id="step-title-${i}"><span class="step-no">第 ${i + 1} 步</span>${steps[i].title}</h2><p class="hint step-desc">${steps[i].desc}</p>`;
  const panel = (i, inner) => `<section class="step-panel" data-step-panel="${i}" aria-labelledby="step-title-${i}"${i === 0 ? '' : ' hidden'}>${stepHead(i)}${inner}</section>`;

  return `
    <form id="plan-form" class="card" novalidate>
      <nav class="step-nav" aria-label="申请步骤">
        <ol class="step-list">${steps.map((s, i) => `<li><button type="button" class="step-btn" data-step="${i}" title="第 ${i + 1} 步 · ${s.title}" aria-label="第 ${i + 1} 步：${s.title}">${i + 1}</button></li>`).join('')}</ol>
      </nav>
      <div id="step-error" class="notice error" role="alert" hidden></div>

      ${panel(0, `
      <label for="title">活动主题${req}</label>
      <input id="title" maxlength="60" value="${esc(p.title ?? '')}">
      <div class="hint">一句话说清做什么，不要写「有意义的活动」这类看不出内容的话。</div>

      <label for="category">活动类型${req}</label>
      <select id="category" required>
        <option value="">请选择类型</option>
        ${CATEGORIES.map((c) => `<option value="${c.code}" ${p.category === c.code ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
      </select>
      <div class="hint">请选择最符合活动内容的一项。</div>`)}

      ${panel(1, `
      <label for="content">活动内容与形式${req}</label>
      <textarea id="content" rows="3" maxlength="800">${esc(p.content ?? '')}</textarea>

      <label for="process">活动流程${req}</label>
      <textarea id="process" rows="5" maxlength="1200" placeholder="每行写一步（直接按回车换行即可，不用打特殊符号）：
08:45 集合签到（图书馆门前）
09:00 分组作业
11:30 回收物资
11:45 签退解散">${esc(p.process ?? '')}</textarea>`)}

      ${panel(2, `
      <div class="row form-grid">
        <div style="flex:1"><label for="start_at">开始时间${req}</label><input id="start_at" type="datetime-local" lang="zh-CN" title="格式：年/月/日 时:分" min="${nowLocal()}" value="${localInput(p.start_at)}"></div>
        <div style="flex:1"><label for="end_at">结束时间${req}</label><input id="end_at" type="datetime-local" lang="zh-CN" title="格式：年/月/日 时:分" min="${localInput(p.start_at) || nowLocal()}" value="${localInput(p.end_at)}"></div>
      </div>
      <div class="hint" id="weekday-hint">时间按北京时间填写，界面上会显示对应的星期。</div>`)}

      ${panel(3, `
      <label for="place">活动地址${req}</label>
      <input id="place" maxlength="40" value="${esc(p.place ?? '')}">
      <div class="hint">可填写场地名称、编号或具体地址，不限制格式。</div>

      <label for="place_note">场地说明${opt}</label>
      <input id="place_note" maxlength="120" placeholder="例如：东门进，三楼左转" value="${esc(p.place_note ?? '')}">

      <label for="participant_capacity">参与人数${req}</label>
      <input id="participant_capacity" type="number" min="1" max="500" value="${Number(p.participant_capacity ?? 20)}">
      <div class="hint">预计有多少学生参加（不含工作人员），只填 1–500 的整数。</div>`)}

      ${panel(4, `
      <div id="post-list">${posts.map((post, i) => postRowHtml(i, post)).join('')}</div>
      <p><button type="button" class="ghost" id="add-post">＋ 添加岗位</button></p>`)}

      ${panel(5, `
      <label for="contact_phone">联系电话${req}</label>
      <input id="contact_phone" maxlength="20" value="${esc(p.contact_phone ?? '')}">
      <div class="hint">只给审核人员看，不会展示给学生。</div>

      <label for="poster-file">活动海报${opt}</label>
      <input id="poster-file" type="file" accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp">
      <div class="hint">JPG、PNG 或 WEBP，不超过 5MB；发布后在「活动招募」展示。补正或修改时，不选新图则保留原海报。</div>

      <label for="plan-file">活动申请方案附件${opt}</label>
      <div class="hint">安全与应急等完整内容请写入活动申请方案附件：<a href="/api/application-plan-template" download>下载方案模板</a>，填写后上传给审核老师查看。</div>
      <input id="plan-file" type="file" accept=".docx,.pdf,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document" aria-label="上传活动申请方案">`)}

      ${panel(6, `
      <label for="guide_teacher_id-open">指导老师${req}</label>
      ${teacherPicker('guide_teacher_id', 'guide-search', '指导老师', p.guide_teacher_id, teachers, true)}
      <div class="hint">默认与所选一级审核人相同；也可独立选择其他老师。</div>
      ${showReviewer ? `
        <label for="reviewer-open">一级审核人${req}</label>
        ${teacherPicker('reviewer', 'reviewer-search', '一级审核人', p.reviewer_id, reviewers)}
        <div class="hint">可选择全体老师（包括学工老师），不根据指导老师自动选择审核人。</div>` : ''}`)}

      <div class="step-actions">
        <button type="button" class="ghost" id="step-prev" hidden>上一步</button>
        <button type="button" class="ghost" id="save-draft">存为草稿</button>
        <span class="spacer"></span>
        <button type="button" id="step-next">确定</button>
        <button type="submit" id="submit-plan" hidden>保存并提交</button>
        <span class="tiny muted" id="draft-state" role="status" aria-live="polite"></span>
      </div>
    </form>`;
}

/** 提交前先在本页挡住明显错误：少一次往返，也避免把「时间填反」当业务错误报。 */
function checkSchedule(root) {
  if (!root.querySelector('#guide_teacher_id')?.value) return '请选择指导老师';
  const start = root.querySelector('#start_at')?.value;
  const end = root.querySelector('#end_at')?.value;
  if (!start || !end) return '请填写开始时间与结束时间';
  if (new Date(start).getTime() < Date.now() - 60_000) return '开始时间不能早于当前时间，请重新选择';
  if (new Date(end).getTime() <= new Date(start).getTime()) return '结束时间必须晚于开始时间';
  return null;
}

/** 从表单读出一份原始 payload（草稿可直接存，提交时由服务端校验）。 */
function readPlanForm(root) {
  const value = (selector, fallback = '') => root.querySelector(selector)?.value ?? fallback;
  const text = (selector) => String(value(selector, '')).trim();
  const posts = [...root.querySelectorAll('.post-row')].map((row) => ({
    name: String(row.querySelector('[data-f="name"]')?.value ?? '').trim(),
    duties: String(row.querySelector('[data-f="duties"]')?.value ?? '').trim(),
    requirements: String(row.querySelector('[data-f="requirements"]')?.value ?? '').trim() || null,
    capacity: Number(row.querySelector('[data-f="capacity"]')?.value ?? 0),
    hours: Number(row.querySelector('[data-f="hours"]')?.value ?? 0)
  }));
  return {
    title: text('#title'),
    category: value('#category') || null,
    guide_teacher_id: Number(value('#guide_teacher_id')) || null,
    reviewer_id: Number(value('#reviewer')) || null,
    contact_phone: text('#contact_phone'),
    place: text('#place'),
    place_note: text('#place_note') || null,
    start_at: value('#start_at'),
    end_at: value('#end_at'),
    participant_capacity: Number(value('#participant_capacity')),
    // 兼容旧草稿：这些字段已不在当前申请页面中，缺失时保存为空。
    background: text('#background'),
    content: text('#content'),
    process: text('#process'),
    posts
  };
}

/** 表单交互：增删岗位、草稿自动保存。applicationId 为 null 表示新申请。 */
function bindTeacherPicker(select, searchId, label) {
  if (!select) return () => {};
  const open = document.getElementById(`${select.id}-open`);
  const dialog = document.getElementById(`${select.id}-dialog`);
  const search = document.getElementById(searchId);
  const results = dialog.querySelector('[data-results]');
  const empty = dialog.querySelector('[data-empty]');
  const sync = () => {
    open.textContent = select.value ? select.selectedOptions[0].textContent : '选择老师';
    open.setAttribute('aria-label', `${label}：${open.textContent}`);
  };
  const filter = () => {
    const q = search.value.trim().toLowerCase();
    const matches = Array.from(select.options).filter(o => o.value && o.textContent.toLowerCase().includes(q));
    results.replaceChildren(...matches.map(o => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'ghost';
      button.textContent = o.textContent;
      button.setAttribute('aria-pressed', String(o.value === select.value));
      button.onclick = () => {
        select.value = o.value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
        select.dispatchEvent(new Event('input', { bubbles: true }));
        dialog.close();
      };
      return button;
    }));
    empty.hidden = matches.length > 0;
  };
  open.onclick = () => { search.value = ''; filter(); dialog.showModal(); };
  dialog.querySelector('[data-close]').onclick = () => dialog.close();
  search.addEventListener('input', filter);
  search.addEventListener('keydown', e => { if (e.key === 'Enter') e.preventDefault(); });
  select.addEventListener('change', sync);
  select.addEventListener('invalid', e => {
    e.preventDefault();
    open.focus();
    open.click();
  });
  sync();
  return sync;
}

function bindPlanForm({ applicationId = null, onDraftSaved } = {}) {
  const form = document.getElementById('plan-form');
  if (!form) return;
  const guide = document.getElementById('guide_teacher_id');
  const reviewer = document.getElementById('reviewer');
  const syncGuide = bindTeacherPicker(guide, 'guide-search', '指导老师');
  bindTeacherPicker(reviewer, 'reviewer-search', '一级审核人');
  let guideIsManual = Boolean(guide?.value && guide.value !== reviewer?.value);
  guide?.addEventListener('change', () => { guideIsManual = Boolean(guide.value); });
  reviewer?.addEventListener('change', () => {
    if (guide && !guideIsManual) { guide.value = reviewer.value; syncGuide(); }
  });
  const list = document.getElementById('post-list');
  let rowCount = list.querySelectorAll('.post-row').length;

  // ── 步骤条：顶部数字按钮点击跳转；底部「确定」先校验本节再进入下一步 ──
  const panels = [...form.querySelectorAll('.step-panel')];
  const stepBtns = [...form.querySelectorAll('.step-btn')];
  const errBox = document.getElementById('step-error');
  const prevBtn = document.getElementById('step-prev');
  const nextBtn = document.getElementById('step-next');
  const submitBtn = document.getElementById('submit-plan');
  const lastStep = panels.length - 1;
  let current = Math.min(Math.max(0, Number(state.planStep) || 0), lastStep);
  let errorActive = false;
  let visited = new Set([current]);
  let shownMissing = [];

  const scrollNav = () => {
    const nav = form.querySelector('.step-nav');
    if (nav && typeof nav.scrollIntoView === 'function') nav.scrollIntoView({ block: 'start' });
  };
  const paintSteps = () => {
    panels.forEach((panel, i) => { panel.hidden = i !== current; });
    stepBtns.forEach((btn, i) => {
      btn.classList.toggle('current', i === current);
      if (i === current) btn.setAttribute('aria-current', 'step'); else btn.removeAttribute('aria-current');
    });
    if (prevBtn) prevBtn.hidden = current === 0;
    if (nextBtn) nextBtn.hidden = current === lastStep;
    if (submitBtn) submitBtn.hidden = current !== lastStep;
    state.planStep = current;
  };
  const goStep = (i, { scroll = true } = {}) => {
    current = Math.min(Math.max(0, Number(i) || 0), lastStep);
    visited.add(current);
    paintSteps();
    if (scroll) scrollNav();
  };

  const fieldText = (sel) => String(form.querySelector(sel)?.value ?? '').trim();
  const stepOf = (el) => {
    const pan = el && typeof el.closest === 'function' ? el.closest('[data-step-panel]') : null;
    return pan ? Number(pan.dataset.stepPanel) : 0;
  };
  // 一次算出所有必填缺项；每步的「确定」只看本节，最后提交前看全部
  const findMissing = () => {
    const items = [];
    const add = (label, el, message) => {
      if (!el) return;
      items.push({ label, el, message, step: stepOf(el) });
    };
    const required = [
      ['#title', '活动主题', '请填写'],
      ['#category', '活动类型', '请选择'],
      ['#content', '活动内容与形式', '请填写'],
      ['#process', '活动流程', '请填写'],
      ['#start_at', '开始时间', '请选择'],
      ['#end_at', '结束时间', '请选择'],
      ['#place', '活动地址', '请填写'],
      ['#participant_capacity', '参与人数', '请填写'],
      ['#contact_phone', '联系电话', '请填写']
    ];
    for (const [sel, label, message] of required) {
      if (!fieldText(sel)) add(label, form.querySelector(sel), message);
    }
    const startEl = form.querySelector('#start_at');
    const endEl = form.querySelector('#end_at');
    if (startEl && startEl.value && new Date(startEl.value).getTime() < Date.now() - 60_000) {
      add('开始时间', startEl, '不能早于当前时间');
    }
    if (startEl && startEl.value && endEl && endEl.value && new Date(endEl.value).getTime() <= new Date(startEl.value).getTime()) {
      add('结束时间', endEl, '必须晚于开始时间');
    }
    const capEl = form.querySelector('#participant_capacity');
    if (capEl && String(capEl.value).trim() !== '') {
      const n = Number(capEl.value);
      if (!Number.isInteger(n) || n < 1 || n > 500) add('参与人数', capEl, '需为 1–500 的整数');
    }
    // 老师字段的可点控件是「选择老师」按钮，缺项时标在按钮上
    const guideSel = form.querySelector('#guide_teacher_id');
    if (guideSel && !guideSel.value) add('指导老师', form.querySelector('#guide_teacher_id-open'), '请选择');
    const revSel = form.querySelector('#reviewer');
    if (revSel && !revSel.value) add('一级审核人', form.querySelector('#reviewer-open'), '请选择');
    form.querySelectorAll('.post-row').forEach((row, idx) => {
      const no = idx + 1;
      const get = (f) => row.querySelector(`[data-f="${f}"]`);
      const nameEl = get('name'), dutiesEl = get('duties'), capRow = get('capacity'), hoursEl = get('hours');
      if (nameEl && !String(nameEl.value).trim()) add(`岗位 ${no} · 岗位名称`, nameEl, '请填写');
      if (dutiesEl && !String(dutiesEl.value).trim()) add(`岗位 ${no} · 职责范围`, dutiesEl, '请填写');
      if (capRow) {
        const n = Number(capRow.value);
        if (String(capRow.value).trim() === '' || !Number.isInteger(n) || n < 1) add(`岗位 ${no} · 人数`, capRow, '请填写正整数');
      }
      if (hoursEl) {
        const h = Number(hoursEl.value);
        if (String(hoursEl.value).trim() === '' || !Number.isFinite(h) || h < 0.5) add(`岗位 ${no} · 劳动时`, hoursEl, '至少 0.5 小时');
      }
    });
    return items;
  };
  const markInvalid = (items) => {
    form.querySelectorAll('.invalid').forEach((el) => {
      el.classList.remove('invalid');
      el.removeAttribute('aria-invalid');
    });
    for (const it of items) {
      if (!it.el || typeof it.el.classList?.add !== 'function') continue;
      it.el.classList.add('invalid');
      it.el.setAttribute('aria-invalid', 'true');
    }
  };
  const paintBadges = (all) => {
    const bad = new Set(all.map((it) => it.step));
    stepBtns.forEach((btn, i) => {
      btn.classList.toggle('missing', errorActive && bad.has(i) && visited.has(i));
      btn.classList.toggle('done', errorActive && !bad.has(i) && visited.has(i));
    });
  };
  const showMissing = (items) => {
    shownMissing = items;
    if (!errBox) return;
    if (!items.length) { errBox.hidden = true; errBox.innerHTML = ''; return; }
    errBox.hidden = false;
    errBox.innerHTML = `还缺 ${items.length} 项，请先补齐：<ul class="missing-list">${items.map((it, i) => `<li><button type="button" class="link-btn" data-missing="${i}">${esc(it.label)}：${esc(it.message)}</button></li>`).join('')}</ul>`;
    errBox.querySelectorAll('[data-missing]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const it = shownMissing[Number(btn.dataset.missing)];
        if (!it) return;
        goStep(it.step, { scroll: false });
        if (it.el && typeof it.el.focus === 'function') it.el.focus();
        if (it.el && typeof it.el.scrollIntoView === 'function') it.el.scrollIntoView({ block: 'center' });
      });
    });
  };
  const refreshValidation = () => {
    if (!errorActive) return;
    const all = findMissing();
    const items = all.filter((it) => visited.has(it.step));
    markInvalid(items);
    showMissing(items);
    paintBadges(all);
  };
  const validateStep = (stepIndex) => {
    errorActive = true;
    const all = findMissing();
    const items = all.filter((it) => it.step === stepIndex);
    markInvalid(items);
    showMissing(items);
    paintBadges(all);
    return items;
  };
  const validateAll = () => {
    errorActive = true;
    visited = new Set(panels.map((_, i) => i));
    const items = findMissing();
    markInvalid(items);
    paintBadges(items);
    if (!items.length) { showMissing([]); return items; }
    goStep(items[0].step, { scroll: false });
    showMissing(items);
    scrollNav();
    return items;
  };
  if (nextBtn) nextBtn.addEventListener('click', () => {
    if (current >= lastStep) return;
    const items = validateStep(current);
    if (items.length) { scrollNav(); return; }
    goStep(current + 1);
  });
  if (prevBtn) prevBtn.addEventListener('click', () => { if (current > 0) goStep(current - 1); });
  stepBtns.forEach((btn, i) => btn.addEventListener('click', () => goStep(i)));
  // 在前几步按回车：等同点「确定」，不直接提交整张表
  form.addEventListener('submit', (e) => {
    if (current >= lastStep) return;
    e.preventDefault();
    const items = validateStep(current);
    if (items.length) { scrollNav(); return; }
    goStep(current + 1);
  });

  document.getElementById('add-post').addEventListener('click', () => {
    list.insertAdjacentHTML('beforeend', postRowHtml(rowCount));
    rowCount += 1;
    refreshValidation();
  });

  list.addEventListener('click', (e) => {
    if (e.target.dataset?.remove === undefined) return;
    if (list.querySelectorAll('.post-row').length <= 1) {
      const el = document.getElementById('draft-state');
      if (el) el.textContent = '至少保留一个岗位';
      return;
    }
    e.target.closest('.post-row').remove();
    refreshValidation();
  });

  const stateEl = document.getElementById('draft-state');
  const setState = (t, isError = false) => {
    if (!stateEl) return;
    stateEl.textContent = t;
    stateEl.style.color = isError ? 'var(--danger)' : '';
  };

  // 选了开始时间就把星期显示出来，省得负责人自己翻日历
  const startEl = document.getElementById('start_at');
  const endEl = document.getElementById('end_at');
  const wdHint = document.getElementById('weekday-hint');
  const updHint = () => {
    if (!wdHint) return;
    if (!startEl || !startEl.value) {
      wdHint.textContent = '时间按北京时间填写，选完会显示对应的星期。不能选已经过去的时间。';
      return;
    }
    // 结束时间的下限跟着开始时间走，避免选出「结束早于开始」
    if (endEl) endEl.min = startEl.value;
    const bad = endEl && endEl.value && new Date(endEl.value) <= new Date(startEl.value);
    wdHint.textContent = bad
      ? `时间有误：结束时间必须晚于开始时间（当前 ${fmtLocal(startEl.value)} – ${fmtLocal(endEl.value)}）`
      : `所选时间：${fmtLocal(startEl.value)}${endEl?.value ? ` – ${fmtLocal(endEl.value)}` : ''}（北京时间）`;
    wdHint.style.color = bad ? 'var(--danger)' : '';
  };
  startEl?.addEventListener('input', updHint);
  endEl?.addEventListener('input', updHint);
  updHint();

  const save = async () => {
    try {
      const r = await api('/api/drafts/plan', {
        method: 'PUT',
        body: { applicationId, payload: readPlanForm(form) }
      });
      setState(`草稿已保存 ${shortTime(r.savedAt)}`);
      if (onDraftSaved) onDraftSaved(r);
    } catch (err) {
      setState(`草稿保存失败：${err.message}`);
    }
  };

  // 关页面、切后台、跳走时立刻写回一次。
  // 自动保存是 1.5 秒防抖，直接关掉网页会丢掉最后这一两秒的内容——
  // 博士问「退出网页进度会不会重置」，答案是：现在不会。
  const flush = () => {
    if (!form.isConnected) return;
    try {
      fetch('/api/drafts/plan', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ applicationId, payload: readPlanForm(form) }),
        keepalive: true,          // 页面卸载后请求仍会发出
        credentials: 'same-origin'
      });
    } catch { /* 卸载途中失败不阻塞关闭 */ }
  };
  if (state.flushDraft) window.removeEventListener('pagehide', state.flushDraft);
  if (state.flushVisibility) document.removeEventListener('visibilitychange', state.flushVisibility);
  state.flushDraft = flush;
  state.flushVisibility = () => { if (document.visibilityState === 'hidden') flush(); };
  window.addEventListener('pagehide', state.flushDraft);
  document.addEventListener('visibilitychange', state.flushVisibility);

  form.addEventListener('change', refreshValidation);
  form.addEventListener('input', () => {
    refreshValidation();
    setState('正在保存…');
    stopDraftTimer();
    // 1.5 秒静默后保存，避免每敲一个字就发一次请求
    draftTimer = setTimeout(() => {
      // 表单已不在页面上（用户已离开或清除草稿），不再把旧内容写回去
      if (!form.isConnected) return;
      save();
    }, 1500);
  });

  document.getElementById('save-draft').addEventListener('click', () => {
    stopDraftTimer();
    save();
  });

  const showErr = (t) => {
    if (errBox) {
      errBox.hidden = false;
      errBox.textContent = t;
    }
    setState(t, true);
    scrollNav();
  };

  // 回到上次停留的步骤（提交失败重画后仍停在最后一步；新打开则从第 1 步开始）
  goStep(current, { scroll: false });

  return { save, read: () => readPlanForm(form), showErr, validateAll, isLastStep: () => current === lastStep, goStep };
}

// ── 申请活动（新建） ────────────────────────────────────────────────────
async function renderApplyForm(message = '', isError = false) {
  if (!isError) state.planStep = 0;   // 新打开从第 1 步开始；提交失败重画则留在原步骤
  const { items: teachers } = await api('/api/staff');
  let reviewers = [];
  try { ({ items: reviewers } = await api('/api/reviewers')); } catch { /* 无审核人时提示 */ }

  let draft = null;
  try { ({ draft } = await api('/api/drafts/plan')); } catch { /* 无草稿 */ }

  app.innerHTML = layout(`
    ${notice(message, isError ? 'error' : '')}
    ${backLink('#/my/applications', '我的申请')}
    <h1>申请活动</h1>
    <p class="muted">审核通过后你会成为该活动的负责人。${isReviewExempt(state.user) ? '本账号提交后免审核，可直接进入发布流程。' : isTeachingStaff(state.user) ? '教师申请由学工审核，通过后才能发布。' : '方案先经一级审核、再经学工审核，通过后才能发布。'}</p>
    ${draft?.payload ? `<div class="notice">已恢复 ${shortTime(draft.updatedAt)} 保存的草稿。如果要重新填写，点下面的「清除草稿」。</div>` : ''}
    ${draft?.payload ? '<p><button class="ghost tiny" id="clear-draft">清除草稿</button></p>' : ''}
    ${planFormHtml(draft?.payload ?? {}, { reviewers, teachers, showReviewer: !isTeachingStaff(state.user) })}`, 'applications');
  bindLogout();

  const clearBtn = document.getElementById('clear-draft');
  if (clearBtn) {
    clearBtn.addEventListener('click', () => armConfirm(clearBtn, '再点一次清除', async () => {
      stopDraftTimer();                       // 先掐掉排队中的自动保存
      try {
        const r = await api('/api/drafts/plan', { method: 'DELETE' });
        await renderApplyForm(r.cleared ? '草稿已清除，可以重新填写。' : '本来就没有草稿。');
      } catch (err) {
        await renderApplyForm(`清除草稿失败：${err.message}`, true);
      }
    }));
  }

  const applyCtl = bindPlanForm({ applicationId: null });

  document.getElementById('plan-form').addEventListener('submit', async (e) => {
    if (e.defaultPrevented) return;   // 前几步按回车由步骤条拦下并进入下一步，不算提交
    e.preventDefault();
    if (!applyCtl.isLastStep()) return;
    const form = e.target;
    if (applyCtl.validateAll().length) return;   // 一次列出所有缺项并跳回第一个未填完的步骤
    const reviewerId = Number(document.getElementById('reviewer')?.value);
    if (!reviewerId && !isTeachingStaff(state.user)) { applyCtl.showErr('请选择一个一级审核人。'); return; }
    const badTime = checkSchedule(form);
    if (badTime) { applyCtl.showErr(badTime); return; }
    const btn = document.getElementById('submit-plan');
    btn.disabled = true;
    try {
      const payload = readPlanForm(form);
      await api('/api/applications', { method: 'POST', body: { payload, reviewerId, planFile: await readPlanFile(form), posterFile: await readPosterFile(form) } });
      location.hash = '#/my/applications';
      await renderMyApplications(isReviewExempt(state.user) ? '方案已提交，免审待发布。' : '申请已提交，等待审核。');
    } catch (err) {
      // 失败不丢内容：表单内容先存草稿，再重画
      try {
        await api('/api/drafts/plan', { method: 'PUT', body: { applicationId: null, payload: readPlanForm(form) } });
      } catch { /* 存不上也不影响报错 */ }
      await renderApplyForm(err.message, true);
    } finally {
      btn.disabled = false;
    }
  });
}

// ── 方案只读视图（申请人自查、审核员审阅共用） ──────────────────────────
function planViewHtml(item) {
  const p = item.payload ?? {};
  const posts = Array.isArray(p.posts) ? p.posts : [];
  const rows = posts.map((x) => `
    <tr>
      <td>${esc(x.name ?? '—')}</td>
      <td>${esc(x.duties ?? '—')}<div class="tiny muted">能力要求：${x.requirements ? esc(x.requirements) : '不限'}</div></td>
      <td>${esc(x.capacity ?? '—')}</td>
      <td>${hoursText(x.preset_minutes ?? (Number(x.hours) * 60 || NaN))}</td>
    </tr>`).join('');

  return `
    <h2>方案内容</h2>
    <div class="card">
      <div><strong>${esc(p.title ?? item.title)}</strong></div>
      <div class="muted">${esc(fmtLocal(p.start_at))} – ${esc(fmtLocal(p.end_at))}</div>
      <div>场地：${esc(p.place ?? '—')}${p.place_note ? `（${esc(p.place_note)}）` : ''}</div>
      <div>参与者名额：${esc(p.participant_capacity ?? '—')}</div>
      ${item.reviewer ? `<div style="margin-top:8px">${contactBlock(item.reviewer, { label: '一级审核人联系' })}</div>` : ''}
    </div>

    <h2>活动内容与形式</h2><p>${esc(p.content ?? '—')}</p>
    <h2>活动流程</h2>
    ${stepsBlock(item.processSteps, item.processHints)}
    <h2>劳动岗位</h2>
    <table>
      <thead><tr><th>岗位</th><th>职责与要求</th><th>人数</th><th>劳动时</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="4" class="muted">未设置岗位</td></tr>'}</tbody>
    </table>`;
}

// ── 申请详情（申请人／审核员） ──────────────────────────────────────────
async function renderApplicationDetail(id, message = '', isError = false) {
  let item;
  try {
    ({ item } = await api(`/api/applications/${id}`));
  } catch (err) {
    app.innerHTML = layout(`<div class="notice error">${esc(err.message)}</div>`, canReviewUser(state.user) ? 'reviews' : 'applications');
    bindLogout();
    return;
  }

  const history = item.history.length
    ? `<table><thead><tr><th>关卡</th><th>结果</th><th>处理人</th><th>原因</th><th>时间</th></tr></thead><tbody>
        ${item.history.map((h) => `<tr>
          <td>${h.stage === 'first' ? '一级' : '学工'}</td>
          <td>${esc(h.status)}</td>
          <td>${esc(h.reviewerName ?? '—')}</td>
          <td>${esc((h.actions[0] && h.actions[0].reason) || '—')}</td>
          <td>${esc(shortTime(h.decidedAt ?? (h.actions[0] && h.actions[0].at)))}</td>
        </tr>`).join('')}
      </tbody></table>`
    : '<p class="muted">还没有审核记录。</p>';

  // 审核操作区：只有轮到本人处理时才出现
  const reviewBlock = item.canAct ? `
    <h2>审核</h2>
    <div class="card">
      <label for="reason">原因（打回或终止时必填）</label>
      <textarea id="reason" rows="3" maxlength="250" placeholder="最多250字；打回请写清要改哪一栏"></textarea>
      <div class="row" style="margin-top:10px">
        <button data-act="pass">通过</button>
        <button class="ghost" data-act="return">打回补正</button>
        <button class="danger" data-act="terminate">终止</button>
      </div>
      <p class="tiny muted">通过只是进入下一关，不等于发布。打回后申请人改完重提，仍回到本关。</p>
    </div>` : '';

  // 申请人操作区
  let ownerBlock = '';
  if (item.isOwner) {
    const btns = [];
    if (item.stage === 'approved') {
      btns.push(`<button id="publish">发布活动</button>`);
      btns.push(`<button class="ghost" id="revise">再改一次内容</button>`);
    }
    if (item.stage === 'published') {
      btns.push(`<button class="ghost" id="revise">修改时间或地点</button>`);
      if (item.activity) btns.push(`<a href="#/activities/${item.activity.activityId}"><button class="ghost">查看已发布的活动</button></a>`);
    }
    if (item.stage === 'revising') {
      btns.push(`<a href="#/my/applications/${id}/revision"><button>编辑修改稿</button></a>`);
      btns.push(`<button class="ghost" id="cancel-revision">放弃修改</button>`);
    }
    if (item.canResubmit) btns.push(`<a href="#/my/applications/${id}/edit"><button>${item.stage === 'withdrawn' ? '修改并重新提交' : '补正并重新提交'}</button></a>`);
    if (item.canWithdraw) btns.push(`<button class="danger" id="withdraw">撤回申请</button>`);
    if (item.canRestore) btns.push(`<button class="ghost" id="restore">不修改，直接恢复</button>`);
    if (btns.length) {
      ownerBlock = `
        <h2>你可以做什么</h2>
        <div class="card">
          <p class="muted">${esc(STAGE_NEXT[item.stage] ?? '')}</p>
          <div class="row" style="margin-top:10px">${btns.join('')}</div>
        </div>`;
    }
  }

  const publishQrBlock = item.isOwner && item.stage === 'approved' ? `
    <h2>发布前设置群二维码</h2>
    <div class="card" id="publish-qr-card">
      <p class="muted">发布前必须分别选择工作人员群码和参与群码：上传二维码，或明确选择“不上传”。上传后仅对应类型的已录取人员可见。</p>
      ${[['worker', '工作人员'], ['participant', '参与者']].map(([kind, label]) => `
        <fieldset style="margin:10px 0;padding:10px">
          <legend>${label}群码</legend>
          <label><input type="radio" name="publish-${kind}-choice" value="upload"> 上传二维码</label>
          <label style="margin-left:12px"><input type="radio" name="publish-${kind}-choice" value="none"> 不上传</label>
          <input id="publish-${kind}-qr" type="file" accept="image/png,image/jpeg,image/webp" style="display:block;margin-top:8px" disabled>
        </fieldset>`).join('')}
      <p class="tiny muted" id="publish-qr-state"></p>
    </div>` : '';
  const revisionNote = item.canRevision
    ? `<div class="notice">本活动已通过审核，内容已锁定。要改内容需发起「修改」并按申报身份重新处理审核流程，期间活动暂停展示；发布后只改时间或场地则只走一级审核，且须在改期截止前提出。</div>`
    : '';

  const active = canReviewUser(state.user) && !item.isOwner ? 'reviews' : 'applications';

  app.innerHTML = layout(`
    ${notice(message, isError ? 'error' : '')}
    ${item.isOwner ? backLink('#/my/applications', '我的申请') : backLink('#/reviews', '待我审核')}
    <h1>${esc(item.title)}</h1>
    <div class="card">
      <div class="spread">
        <span class="badge">${esc(item.stageLabel)}</span>
        <span class="tiny muted">方案版本 ${esc(item.planVersion ?? '—')} · 更新于 ${shortTime(item.updatedAt)}</span>
      </div>
      <div class="tiny muted" style="margin-top:8px">${esc(STAGE_NEXT[item.stage] ?? '')}</div>
      <div class="tiny muted" style="margin-top:8px">${item.activity ? esc(enrollDeadlineSummary(item.activity)) : ''}</div>
      ${(item.activity?.enrollDeadlineText ?? item.plannedEnrollDeadlineText) ? `
        <div class="tiny muted" style="margin-top:4px">
          ${item.activity ? '' : `报名截止：${esc(item.plannedEnrollDeadlineText)} · `}改期截止：${esc(item.activity?.reviseDeadlineText ?? item.plannedReviseDeadlineText ?? '—')}
          <span class="muted">（此后不能再改时间地点，但报名仍开放）</span>
        </div>` : ''}
    </div>

    ${item.posterUrl ? `<div class="card"><strong>活动海报</strong><img class="recruitment-poster" src="${esc(item.posterUrl)}" alt="活动海报" loading="lazy"></div>` : ''}
    ${item.planAttachment ? `<div class="card" style="margin-top:12px"><strong>活动申请方案附件</strong><div class="tiny muted">${esc(item.planAttachment.fileName)} · ${(Number(item.planAttachment.size) / 1024).toFixed(0)} KB</div><p style="margin:8px 0 0"><a href="/api/applications/${id}/plan-file" download>下载当前版本方案</a></p></div>` : ''}

    <h2>申请人与沟通</h2>
    <div class="card">
      <div>${esc(item.applicant.name ?? '—')}${item.applicant.className ? ` · ${esc(item.applicant.className)}` : ''}</div>
      ${item.applicant.phone ? `<div class="tiny">联系电话：${esc(item.applicant.phone)}</div>` : ''}
      ${contactBlock(item.reviewer, { label: '一级审核人联系' })}
      <div class="tiny muted">需要商量细节，请用企业微信或邮箱联系，站内不做聊天。</div>
    </div>

    ${planViewHtml(item)}

    ${reviewBlock}
    ${publishQrBlock}
    ${ownerBlock}
    ${revisionNote}

    <h2>审核记录</h2>
    ${history}`, active);
  bindLogout();

  const reasonEl = document.getElementById('reason');
  app.querySelectorAll('[data-act]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const action = btn.dataset.act;
      const reason = reasonEl ? reasonEl.value.trim() : '';
      try {
        await api(`/api/applications/${id}/review`, {
          method: 'POST',
          body: { action, reason: reason || null, expectedVersion: item.version }
        });
        const text = action === 'pass' ? '已通过，流程进入下一关。'
          : action === 'return' ? '已打回，需申请人补正后重新提交。'
            : '已终止本次申请。';
        await renderApplicationDetail(id, text);
      } catch (err) {
        await renderApplicationDetail(id, err.message, true);
      }
    });
  });

  const wd = document.getElementById('withdraw');
  if (wd) {
    wd.addEventListener('click', () => armConfirm(wd, '再点一次确认撤回', async () => {
      try {
        await api(`/api/applications/${id}/withdraw`, {
          method: 'POST',
          body: { expectedVersion: item.version }
        });
        await renderApplicationDetail(id, '申请已撤回，可以修改原申请。');
      } catch (err) {
        await renderApplicationDetail(id, err.message, true);
      }
    }));
  }

  const publishQrCard = document.getElementById('publish-qr-card');
  if (publishQrCard) {
    for (const kind of ['worker', 'participant']) {
      publishQrCard.querySelectorAll(`input[name="publish-${kind}-choice"]`).forEach((radio) => radio.addEventListener('change', () => {
        const file = document.getElementById(`publish-${kind}-qr`);
        if (file) file.disabled = radio.value !== 'upload' || !radio.checked;
        if (radio.value === 'none' && radio.checked && file) file.value = '';
      }));
    }
  }
  const pub = document.getElementById('publish');
  if (pub) {
    pub.addEventListener('click', async () => {
      pub.disabled = true;
      try {
        const groupQrFiles = {};
        const qrChoices = {};
        for (const [kind, label] of [['worker', '工作人员'], ['participant', '参与者']]) {
          const choice = document.querySelector(`input[name="publish-${kind}-choice"]:checked`)?.value;
          if (!choice) throw new Error(`请选择${label}群码：上传或不上传`);
          qrChoices[kind] = choice;
          if (choice === 'upload') {
            const file = await readQrFile(document, `publish-${kind}-qr`);
            if (!file) throw new Error(`请选择${label}群码图片，或选择“不上传”`);
            groupQrFiles[kind] = file;
          }
        }
        const r = await api(`/api/applications/${id}/publish`, { method: 'POST', body: { qrChoices, groupQrFiles } });
        const warn = (r.warnings ?? []).length ? ` 提示：${r.warnings.join('；')}` : '';
        await renderApplicationDetail(id, `已发布，学生现在能在活动列表看到它。${warn}`);
      } catch (err) {
        await renderApplicationDetail(id, err.message, true);
      } finally {
        pub.disabled = false;
      }
    });
  }

  const revise = document.getElementById('revise');
  if (revise) {
    revise.addEventListener('click', async () => {
      revise.disabled = true;
      try {
        await api(`/api/applications/${id}/revision/start`, {
          method: 'POST',
          body: { expectedVersion: item.version }
        });
        location.hash = `#/my/applications/${id}/revision`;
        await renderRevisionForm(id, '已进入修改。发布后的活动会暂停展示，改完需按申报身份重新处理审核流程。');
      } catch (err) {
        await renderApplicationDetail(id, err.message, true);
      } finally {
        revise.disabled = false;
      }
    });
  }

  const cancelRev = document.getElementById('cancel-revision');
  if (cancelRev) {
    cancelRev.addEventListener('click', () => armConfirm(cancelRev, '再点一次放弃修改', async () => {
      try {
        await api(`/api/applications/${id}/revision/cancel`, {
          method: 'POST',
          body: { expectedVersion: item.version }
        });
        await renderApplicationDetail(id, '已放弃修改，回到修改前的状态。');
      } catch (err) {
        await renderApplicationDetail(id, err.message, true);
      }
    }));
  }

  const rs = document.getElementById('restore');
  if (rs) {
    rs.addEventListener('click', async () => {
      try {
        await api(`/api/applications/${id}/restore`, {
          method: 'POST',
          body: { expectedVersion: item.version }
        });
        await renderApplicationDetail(id, '已恢复，回到撤回前的状态。');
      } catch (err) {
        await renderApplicationDetail(id, err.message, true);
      }
    });
  }
}

// ── 补正编辑 ────────────────────────────────────────────────────────────
async function renderResubmitForm(id, message = '', isError = false) {
  if (!isError) state.planStep = 0;
  let item;
  try {
    ({ item } = await api(`/api/applications/${id}`));
  } catch (err) {
    app.innerHTML = layout(`<div class="notice error">${esc(err.message)}</div>`, 'applications');
    bindLogout();
    return;
  }

  if (!item.canResubmit) {
    app.innerHTML = layout(`
      <div class="notice error">当前状态是「${esc(item.stageLabel)}」，不需要补正。</div>
      <p><a href="#/my/applications/${id}">回到申请详情</a></p>`, 'applications');
    bindLogout();
    return;
  }

  let draft = null;
  try { ({ draft } = await api(`/api/drafts/plan?applicationId=${id}`)); } catch { /* 无草稿 */ }

  // 草稿只在「比当前方案版本更新」时才回填。
  // 否则旧草稿会盖掉刚提交的版本，负责人看到的劳动时、时间会自己变回去。
  const draftUsable = !!draft?.payload
    && (!item.planSubmittedAt || String(draft.updatedAt) > String(item.planSubmittedAt));
  const draftIgnored = !!draft?.payload && !draftUsable;

  const lastReason = item.history
    .flatMap((h) => h.actions)
    .filter((a) => a.action === 'return')
    .map((a) => a.reason)
    .filter(Boolean)
    .pop();

  app.innerHTML = layout(`
    ${notice(message, isError ? 'error' : '')}
    ${backLink(`#/my/applications/${id}`, '申请详情')}
    <h1>${item.stage === 'withdrawn' ? '修改申请' : '补正'}：${esc(item.title)}</h1>
    ${lastReason ? `<div class="notice error">审核意见：${esc(lastReason)}</div>` : ''}
    <p class="muted">${item.stage === 'withdrawn' ? '修改后提交仍沿用原申请，不会新建申请；系统将回到撤回前的审核环节。' : '改完提交后，仍回到被打回的那一关，由原审核人继续处理。'}</p>
    ${draftUsable ? `<div class="notice">已恢复 ${shortTime(draft.updatedAt)} 保存的修改草稿（晚于当前方案版本）。</div>` : ''}
    ${draftIgnored ? `<div class="notice">发现 ${shortTime(draft.updatedAt)} 的旧草稿，早于当前方案版本，已忽略，按当前方案打开。</div>` : ''}
    ${planFormHtml(draftUsable ? draft.payload : (item.payload ?? {}), { teachers: (await api('/api/staff')).items, showReviewer: false })}`, 'applications');
  bindLogout();

  const reCtl = bindPlanForm({ applicationId: id });

  document.getElementById('plan-form').addEventListener('submit', async (e) => {
    if (e.defaultPrevented) return;
    e.preventDefault();
    if (!reCtl.isLastStep()) return;
    if (reCtl.validateAll().length) return;
    const badTime = checkSchedule(e.target);
    if (badTime) { reCtl.showErr(badTime); return; }
    const btn = document.getElementById('submit-plan');
    btn.disabled = true;
    try {
      await api(`/api/applications/${id}/resubmit`, {
        method: 'POST',
        body: { payload: readPlanForm(e.target), expectedVersion: item.version, planFile: await readPlanFile(e.target), posterFile: await readPosterFile(e.target) }
      });
      await api(`/api/drafts/plan?applicationId=${id}`, { method: 'DELETE' }).catch(() => {});
      location.hash = '#/my/applications';
      await renderMyApplications('已重新提交，等待审核。');
    } catch (err) {
      await renderResubmitForm(id, err.message, true);
    } finally {
      btn.disabled = false;
    }
  });
}

// ── 修改稿（已发布只能改时间与地点） ──────────────────────────────────
async function renderRevisionForm(id, message = '', isError = false) {
  if (!isError) state.planStep = 0;
  let item;
  try {
    ({ item } = await api(`/api/applications/${id}`));
  } catch (err) {
    app.innerHTML = layout(`<div class="notice error">${esc(err.message)}</div>`, 'applications');
    bindLogout();
    return;
  }

  if (item.stage !== 'revising') {
    app.innerHTML = layout(`
      ${backLink(`#/my/applications/${id}`, '申请详情')}
      <div class="notice error">当前状态是「${esc(item.stageLabel)}」，不在修改中。</div>`, 'applications');
    bindLogout();
    return;
  }

  const p = item.payload ?? {};
  // 有活动行 = 已经对外发布过 → 只能改时间与地点；否则内容也没公开，允许整体改
  const locked = !!item.activity;

  if (locked) {
    app.innerHTML = layout(`
      ${notice(message, isError ? 'error' : '')}
      ${backLink(`#/my/applications/${id}`, '申请详情')}
      <h1>修改时间或地点</h1>
      <div class="notice">活动已发布，岗位与内容不可改。只能调整开始时间、结束时间、场地与场地说明；改完需按申报身份重新处理审核流程，通过后重新发布才生效。</div>
      <form id="rev-form" class="card">
        <label for="rplace">活动场地</label>
        <input id="rplace" maxlength="40" value="${esc(p.place ?? '')}">
        <label for="rnote">场地说明（选填）</label>
        <input id="rnote" maxlength="120" value="${esc(p.place_note ?? '')}">
        <div class="row">
          <div style="flex:1"><label for="rstart">开始时间</label><input id="rstart" type="datetime-local" lang="zh-CN" title="格式：年/月/日 时:分" min="${nowLocal()}" value="${localInput(p.start_at)}"></div>
          <div style="flex:1"><label for="rend">结束时间</label><input id="rend" type="datetime-local" lang="zh-CN" title="格式：年/月/日 时:分" min="${localInput(p.start_at) || nowLocal()}" value="${localInput(p.end_at)}"></div>
        </div>
        <div class="hint" id="rev-hint">时间按北京时间填写；结束必须晚于开始。</div>
        <div style="margin-top:16px"><button type="submit">提交修改稿</button></div>
      </form>
      <h2>当前方案（只读）</h2>
      ${planViewHtml(item)}`, 'applications');
    bindLogout();

    const st = document.getElementById('rstart');
    const en = document.getElementById('rend');
    const hint = document.getElementById('rev-hint');
    const upd = () => {
      if (en && st?.value) en.min = st.value;
      const bad = st?.value && en?.value && new Date(en.value) <= new Date(st.value);
      hint.textContent = bad
        ? `时间有误：结束时间必须晚于开始时间（当前 ${fmtLocal(st.value)} – ${fmtLocal(en.value)}）`
        : `所选时间：${st?.value ? fmtLocal(st.value) : '—'}${en?.value ? ` – ${fmtLocal(en.value)}` : ''}（北京时间）`;
      hint.style.color = bad ? 'var(--danger)' : '';
    };
    st?.addEventListener('input', upd);
    en?.addEventListener('input', upd);
    upd();

    document.getElementById('rev-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const start = document.getElementById('rstart').value;
      const end = document.getElementById('rend').value;
      if (!start || !end) { await renderRevisionForm(id, '请填写开始与结束时间', true); return; }
      if (new Date(start).getTime() < Date.now() - 60_000) { await renderRevisionForm(id, '开始时间不能早于当前时间', true); return; }
      if (new Date(end).getTime() <= new Date(start).getTime()) { await renderRevisionForm(id, '结束时间必须晚于开始时间', true); return; }

      const btn = e.target.querySelector('button[type="submit"]');
      btn.disabled = true;
      try {
        await api(`/api/applications/${id}/revision/submit`, {
          method: 'POST',
          body: {
            expectedVersion: item.version,
            payload: {
              start_at: start,
              end_at: end,
              place: document.getElementById('rplace').value.trim(),
              place_note: document.getElementById('rnote').value.trim() || null
            }
          }
        });
        location.hash = `#/my/applications/${id}`;
        await renderApplicationDetail(id, '修改稿已提交，按申报身份等待审核或免审确认。通过后再点「发布」才生效。');
      } catch (err) {
        await renderRevisionForm(id, err.message, true);
      } finally {
        btn.disabled = false;
      }
    });
    return;
  }

  // 未发布：允许整体修改
  app.innerHTML = layout(`
    ${notice(message, isError ? 'error' : '')}
    ${backLink(`#/my/applications/${id}`, '申请详情')}
    <h1>修改方案</h1>
    <p class="muted">活动还没发布，内容可以整体改。提交后按申报身份重新处理审核流程。</p>
    ${planFormHtml(p, { teachers: (await api('/api/staff')).items, showReviewer: false })}`, 'applications');
  bindLogout();

  const ctl = bindPlanForm({ applicationId: id });
  document.getElementById('plan-form').addEventListener('submit', async (e) => {
    if (e.defaultPrevented) return;
    e.preventDefault();
    if (!ctl.isLastStep()) return;
    if (ctl.validateAll().length) return;
    const badTime = checkSchedule(e.target);
    if (badTime) { ctl.showErr(badTime); return; }
    const btn = document.getElementById('submit-plan');
    btn.disabled = true;
    try {
      await api(`/api/applications/${id}/revision/submit`, {
        method: 'POST',
        body: { expectedVersion: item.version, payload: readPlanForm(e.target), planFile: await readPlanFile(e.target), posterFile: await readPosterFile(e.target) }
      });
      location.hash = `#/my/applications/${id}`;
      await renderApplicationDetail(id, '修改稿已提交，按申报身份等待审核或免审确认。');
    } catch (err) {
      await renderRevisionForm(id, err.message, true);
    } finally {
      btn.disabled = false;
    }
  });
}

// 学工专属劳动时审核；与活动方案审核分区，不能由管理员角色替代。
async function officeRecordsHtml() {
  if (!state.user.roles.includes('office')) return '';
  const [{items: activities}, {items: records}] = await Promise.all([
    api('/api/admin/records/activities'), api('/api/admin/records?status=submitted')
  ]);
  return `<section id="office-hours"><h2>活动结束后劳动时审核</h2>
    <p class="muted">由学工核对并批准。选择已结束活动生成记录草案，再勾选审核；每批最多 500 条。</p>
    <div class="row"><select id="office-activity"><option value="">请选择已结束活动</option>${activities.map(a => `<option value="${a.activityId}">${esc(a.title)}（${esc(a.endText)}）</option>`).join('')}</select>
      <button id="office-generate">生成记录草案</button></div>
    ${records.length ? `<table><thead><tr><th><label><input id="office-record-all" type="checkbox" style="width:auto"> 全选</label></th><th>学生</th><th>活动 / 岗位</th><th>建议劳动时</th></tr></thead>
      <tbody>${records.map(r => `<tr><td><input type="checkbox" data-office-record="${r.participationId}" style="width:auto"></td><td>${esc(r.name)}<div class="tiny muted">${esc(r.studentNo)}</div></td><td>${esc(r.activityTitle)} / ${esc(r.postName ?? '—')}${r.abnormalNote ? `<div class="tiny warn">${esc(r.abnormalNote)}</div>` : ''}</td><td>${hoursText(r.suggestedMinutes)}</td></tr>`).join('')}</tbody></table>
      <button id="office-approve">批准勾选的劳动时</button>` : '<div class="empty">没有待批准的劳动时记录。</div>'}</section>`;
}

function bindSelectAll(id, selector) {
  const all = document.getElementById(id);
  if (!all) return;
  const rows = () => [...app.querySelectorAll(selector)];
  all.addEventListener('change', () => { all.indeterminate = false; rows().forEach(el => { el.checked = all.checked; }); });
  rows().forEach(el => el.addEventListener('change', () => {
    const items = rows();
    all.checked = items.length > 0 && items.every(x => x.checked);
    all.indeterminate = items.some(x => x.checked) && !all.checked;
  }));
}

function bindOfficeRecords() {
  bindSelectAll('office-record-all', '[data-office-record]');
  document.getElementById('office-generate')?.addEventListener('click', async () => {
    const activityId = Number(document.getElementById('office-activity')?.value);
    if (!activityId) { await renderReviews('请选择已结束活动。', true); return; }
    try {
      const r = await api('/api/admin/records/generate', {method:'POST',body:{activityId}});
      await renderReviews(`记录草案已生成：新增 ${r.created} 条，保留 ${r.kept} 条。`);
    } catch (err) { await renderReviews(err.message, true); }
  });
  const approve = document.getElementById('office-approve');
  approve?.addEventListener('click', () => armConfirm(approve, '再点一次确认批准', async () => {
    const participationIds = [...app.querySelectorAll('[data-office-record]')].filter(x=>x.checked).map(x=>Number(x.dataset.officeRecord));
    if (!participationIds.length || participationIds.length > 500) { await renderReviews('请选择 1～500 条记录。',true); return; }
    try {
      const r = await api('/api/admin/records/approve', {method:'POST',body:{participationIds}});
      await renderReviews(`已批准并记录 ${r.approved} 条劳动时。`);
    } catch (err) { await renderReviews(err.message,true); }
  }));
}

// ── 待我审核 ────────────────────────────────────────────────────────────
async function renderReviews(message = '', isError = false) {
  const { items } = await api('/api/reviews/pending');
  const officeHours = await officeRecordsHtml();

  // 学工/管理员还要处理异常申报（标注为「异常申报」，与「活动审批」区分开）
  let pendingReports = [];
  const canDecide = state.user.roles.includes('office');
  if (canDecide) {
    try { ({ items: pendingReports } = await api('/api/admin/reports?status=pending')); } catch { pendingReports = []; }
  }

  const cards = items.map((it) => `
    <div class="card">
      <div class="spread">
        <h3><a href="#/reviews/${it.application_id}">${esc(it.title)}</a></h3>
        <span class="badge">${STAGE_TEXT[it.stage] ?? it.stage}</span>
      </div>
      <div class="tiny muted">方案版本 ${it.version_no} · 更新于 ${shortTime(it.updated_at)}</div>
      <p style="margin:8px 0 0"><a href="#/reviews/${it.application_id}">查看方案并处理 →</a></p>
    </div>`).join('');

  // 异常申报待办：可勾选批量处理
  const reportRows = pendingReports.map((r) => `
    <tr>
      <td><input type="checkbox" data-report-id="${r.reportId}" style="width:auto"></td>
      <td><strong>${esc(r.activityTitle ?? '—')}</strong>
        <div class="tiny muted"><span class="badge warn">异常申报</span> ${esc(r.typeText ?? '')}</div></td>
      <td>${esc(r.submittedByName ?? '')}</td>
      <td>${esc(r.people?.length ?? 0)} 人</td>
      <td><a href="#/report/${r.reportId}">查看详情 →</a></td>
    </tr>`).join('');

  const reportsBlock = canDecide ? `
    <h2 style="margin-top:24px">异常申报（待核实）</h2>
    <p class="muted">这些是负责人提交的<strong>异常申报</strong>（漏签到、加班、替班等），不是活动审批。
      勾选后可批量「通过」或「驳回」。通过会按核实结果记录劳动时。</p>
    ${pendingReports.length
      ? `<div class="card" style="overflow-x:auto">
          <table>
            <thead><tr><th><label><input id="report-select-all" type="checkbox" style="width:auto"> 全选</label></th><th>活动 / 类型</th><th>提交人</th><th>涉及</th><th>操作</th></tr></thead>
            <tbody>${reportRows}</tbody>
          </table>
          <div class="row" style="margin-top:12px">
            <button id="batch-accept" class="danger">批量通过</button>
            <button id="batch-reject" class="ghost">批量驳回</button>
            <input id="batch-note" class="tiny" maxlength="250" placeholder="驳回原因（必填，最多250字）" style="min-width:220px">
          </div>
        </div>`
      : '<div class="empty">目前没有待核实的异常申报。</div>'}`
    : '';

  app.innerHTML = layout(`
    ${notice(message, isError ? 'error' : '')}
    <h1>待我审核</h1>
    <p class="muted">点开一份申请查看完整方案：背景、内容、流程、岗位与劳动时、申请人联系方式。看完再决定通过、打回或终止。</p>
    ${cards || '<div class="empty">目前没有待你处理的申请。</div>'}
    ${reportsBlock}
    ${officeHours}`, 'reviews');
  bindLogout();
  bindOfficeRecords();
  bindSelectAll('report-select-all', '[data-report-id]');

  // 异常申报批量审核
  const batchAccept = document.getElementById('batch-accept');
  const batchReject = document.getElementById('batch-reject');
  const batchNote = document.getElementById('batch-note');
  const checkedIds = () => [...document.querySelectorAll('[data-report-id]:checked')].map((c) => Number(c.dataset.reportId));

  const doBatch = async (action) => {
    const ids = checkedIds();
    if (ids.length === 0) { await renderReviews('先勾选要处理的异常申报。', true); return; }
    const note = batchNote?.value.trim() ?? '';
    if (action === 'reject' && !note) { await renderReviews('批量驳回必须写原因。', true); return; }
    try {
      await api('/api/reports/decision/batch', { method: 'POST', body: { reportIds: ids, action, note: note || null } });
      await renderReviews(`已${action === 'accept' ? '通过' : '驳回'} ${ids.length} 份异常申报。`);
    } catch (err) {
      await renderReviews(`批量处理失败：${err.message}`, true);
    }
  };
  if (batchAccept) batchAccept.addEventListener('click', () => doBatch('accept'));
  if (batchReject) batchReject.addEventListener('click', () => doBatch('reject'));
}

// ── 我的负责：活动列表 ──────────────────────────────────────────────────
// ── 负责人端：未签到名单与签到二维码展示页 ──────────────────────────────
/** 未签到的工作人员与参与者（仅活动负责人本人可取得该数据）。 */
function uncheckedListHtml(data) {
  const c = data.counts ?? {};
  const personRows = (list, withPost) => list.map((p) => `
    <tr>
      <td>${esc(p.name)}<div class="tiny muted">${esc(p.studentNo ?? '')}${p.className ? ` · ${esc(p.className)}` : ''}</div></td>
      ${withPost ? `<td>${esc([p.postName, p.secondPostName].filter(Boolean).join(' / ') || '—')}</td>` : ''}
    </tr>`).join('');
  const block = (title, list, withPost, checked, total) => `
    <div class="card">
      <div class="spread">
        <strong>${title}未签到（${list.length} 人）</strong>
        <span class="tiny muted">已签到 ${checked}/${total}</span>
      </div>
      ${list.length
        ? `<table><thead><tr><th>姓名</th>${withPost ? '<th>岗位</th>' : ''}</tr></thead><tbody>${personRows(list, withPost)}</tbody></table>`
        : '<div class="empty">已全部签到。</div>'}
    </div>`;
  return `${block('工作人员', data.workers ?? [], true, c.workersCheckedIn ?? 0, c.workersTotal ?? (data.workers?.length ?? 0))}
    ${block('参与者', data.participants ?? [], false, c.participantsCheckedIn ?? 0, c.participantsTotal ?? (data.participants?.length ?? 0))}`;
}

async function loadUncheckedInto(container, activityId) {
  if (!container) return;
  try {
    const data = await api(`/api/manage/activities/${activityId}/checkin/roster`);
    if (container.isConnected) container.innerHTML = uncheckedListHtml(data);
  } catch (err) {
    if (container.isConnected) container.innerHTML = `<div class="notice error">${esc(err.message)}</div>`;
  }
}

/** 签到二维码展示页：大图给参与者扫码，下方同步本活动未签到的工作人员与参与者。 */
async function renderManageCheckinQr(id) {
  let item;
  try {
    ({ item } = await api(`/api/manage/activities/${id}/enrollments`));
  } catch (err) {
    app.innerHTML = layout(`
      ${backLink('#/manage', '我的负责')}
      <div class="notice error">${esc(err.message)}</div>`, 'manage');
    bindLogout();
    return;
  }
  if (Number(item.ownerId) !== Number(state.user?.id)) {
    app.innerHTML = layout(`
      ${backLink('#/manage', '我的负责')}
      <div class="notice error">签到二维码页仅向该活动负责人开放。</div>`, 'manage');
    bindLogout();
    return;
  }
  const cs = item.checkinState ?? {};
  const phaseText = CHECKIN_PHASE_TEXT[cs.phase] ?? '签到二维码';
  const phaseBadge = CHECKIN_PHASE_BADGE[cs.phase] ?? '';
  const winCfg = item.checkinWindow?.config;
  const winHint = winCfg
    ? `当前生效窗口：签到＝开始前 ${winCfg.openBefore} 分钟～结束后 ${winCfg.openAfter} 分钟；签退＝结束前 ${winCfg.closeBefore} 分钟～结束后 ${winCfg.closeAfter} 分钟。`
    : '';

  app.innerHTML = layout(`
    ${backLink('#/manage', '我的负责')}
    <h1>现场签到二维码</h1>
    <div class="card qr-stage">
      <div class="spread">
        <h3 style="margin:0">${esc(item.title)}</h3>
        <span class="badge ${phaseBadge}">${esc(phaseText)}</span>
      </div>
      <div class="muted">${esc(item.timeText)} · ${esc(item.place)}</div>
      <div id="qr-page-box" class="qr-page-box"><span class="tiny muted">正在生成二维码…</span></div>
      <div class="row" style="justify-content:center;align-items:center">
        <button type="button" class="ghost tiny" id="qr-page-refresh">立即刷新</button>
        <span class="tiny muted" id="qr-page-countdown"></span>
      </div>
      <p class="tiny muted" id="qr-page-hint" style="text-align:center;margin-bottom:0">${esc(winHint)}</p>
    </div>
    <p class="tiny muted">把本页展示给参与者扫码：签到和签退都用同一个码，每 60 秒自动换一张。未签到名单会自动更新。</p>

    <h2>未签到人员</h2>
    <div id="qr-page-unchecked"><div class="card"><span class="tiny muted">正在读取未签到名单…</span></div></div>

    <p style="margin-top:12px"><a class="quick-qr-link ghost" href="#/manage/${id}/detail">查看活动完整管理页</a></p>
  `, 'manage');
  bindLogout();

  const box = document.getElementById('qr-page-box');
  const countEl = document.getElementById('qr-page-countdown');
  const hintEl = document.getElementById('qr-page-hint');
  const refreshBtn = document.getElementById('qr-page-refresh');
  const rosterBox = document.getElementById('qr-page-unchecked');
  const openMs = cs.openAt ? Date.parse(cs.openAt) : NaN;
  const openText = cs.openAtText ?? '';
  let qrTimer = null;
  let rosterTimer = null;
  let loading = false;
  let nextRefreshAt = 0;
  let openingAt = 0;

  const stopTimers = () => {
    if (qrTimer) { clearInterval(qrTimer); qrTimer = null; }
    if (rosterTimer) { clearInterval(rosterTimer); rosterTimer = null; }
  };

  async function loadRoster() {
    if (!rosterBox?.isConnected) return;
    try {
      const data = await api(`/api/manage/activities/${id}/checkin/roster`);
      if (rosterBox.isConnected) rosterBox.innerHTML = uncheckedListHtml(data);
    } catch (err) {
      if (rosterBox.isConnected) rosterBox.innerHTML = `<div class="notice error">${esc(err.message)}</div>`;
    }
  }

  async function loadQr() {
    if (loading || !box?.isConnected) return;
    loading = true;
    try {
      const t = await api(`/api/manage/activities/${id}/checkin/ticket?origin=${encodeURIComponent(location.origin + location.search)}`);
      if (!box.isConnected) return;
      box.innerHTML = t.svg;
      box.querySelector('svg')?.setAttribute('width', '300');
      box.querySelector('svg')?.setAttribute('height', '300');
      if (t.window && hintEl) {
        hintEl.textContent = `当前生效窗口：签到＝开始前 ${t.window.openBefore} 分钟～结束后 ${t.window.openAfter} 分钟；签退＝结束前 ${t.window.closeBefore} 分钟～结束后 ${t.window.closeAfter} 分钟。`;
      }
      openingAt = 0;
      nextRefreshAt = Date.now() + Math.max(1, t.validSeconds || 60) * 1000;
      loadRoster();
    } catch (err) {
      if (!box.isConnected) return;
      if (err.code === 'NOT_YET') {
        // 开始前半小时即可进入本页；签到码按窗口规则可能稍后才开放，先倒计时，到点自动出码。
        box.innerHTML = `<div class="notice warn">${esc(err.message)}${openText ? `。预计 ${esc(openText)} 开放，到点会自动显示二维码。` : '，到点会自动显示二维码。'}</div>`;
        nextRefreshAt = 0;
        openingAt = Number.isFinite(openMs) && openMs > Date.now() ? openMs : Date.now() + 5000;
      } else {
        box.innerHTML = `<div class="notice error">${esc(err.message)}</div>`;
        nextRefreshAt = 0;
        openingAt = 0;
      }
    } finally {
      loading = false;
    }
  }

  const tick = () => {
    if (!box?.isConnected) { stopTimers(); return; }
    const now = Date.now();
    if (openingAt) {
      if (now < openingAt) {
        const left = Math.max(0, Math.ceil((openingAt - now) / 1000));
        if (countEl) countEl.textContent = `距签到码开放还有 ${Math.floor(left / 60)} 分 ${String(left % 60).padStart(2, '0')} 秒`;
        return;
      }
      openingAt = 0;
      loadQr();
      return;
    }
    if (nextRefreshAt) {
      if (now < nextRefreshAt) {
        const left = Math.max(0, Math.ceil((nextRefreshAt - now) / 1000));
        if (countEl) countEl.textContent = `${left} 秒后自动刷新`;
        return;
      }
      nextRefreshAt = 0;
      loadQr();
    }
  };

  loadQr();
  loadRoster();
  if (refreshBtn) refreshBtn.addEventListener('click', () => { if (!loading) loadQr(); });
  qrTimer = setInterval(tick, 1000);
  rosterTimer = setInterval(() => {
    if (!rosterBox?.isConnected) { clearInterval(rosterTimer); rosterTimer = null; return; }
    loadRoster();
  }, 10000);
}

async function renderManageList(message = '', isError = false) {
  const { items } = await api('/api/manage/activities');
  const cards = items.map((a) => {
    const cs = a.checkinState ?? {};
    // 负责人本人在签到时段（开始前 30 分钟起至签退窗结束）点进活动，直接落到二维码页
    const jumpQr = a.isOwner === true && cs.jumpToQr === true;
    const href = jumpQr ? `#/manage/${a.activityId}/checkin-qr` : `#/manage/${a.activityId}`;
    const unchecked = a.isOwner ? a.notCheckedIn : null;
    return `
    <div class="card">
      <div class="spread">
        <h3><a href="${href}">${esc(a.title)}</a></h3>
        <span class="badge ${a.status === 'published' ? 'ok' : 'warn'}">${a.status === 'published' ? '已发布' : a.status === 'suspended' ? '修改中（暂停展示）' : a.status}</span>
      </div>
      <div class="muted">${esc(a.timeText)} · ${esc(a.place)}</div>
      <div class="tiny muted">${esc(enrollDeadlineSummary(a))}</div>
      <div class="row" style="margin-top:8px">
        <span class="badge">工作人员 待处理 ${a.workerPending} · 已录 ${a.workerAdmitted}</span>
        <span class="badge">参与者 已录 ${a.participantAdmitted}</span>
        ${jumpQr ? `<span class="badge ${CHECKIN_PHASE_BADGE[cs.phase] ?? ''}">${esc(CHECKIN_PHASE_TEXT[cs.phase] ?? '')}</span>` : ''}
        ${unchecked ? `<span class="badge">未签到 工作人员 ${unchecked.workersNotCheckedIn} · 参与者 ${unchecked.participantsNotCheckedIn}</span>` : ''}
        ${a.preview ? `<span class="badge ${a.preview.status === 'confirmed' ? 'ok' : 'warn'}">${
          a.preview.status === 'confirmed' ? '名单已公布' : a.preview.status === 'superseded' ? '预览已被新预览取代' : '有未公布的预览'}</span>` : ''}
      </div>
      ${jumpQr ? `<div class="row" style="margin-top:10px"><a class="quick-qr-link" href="#/manage/${a.activityId}/checkin-qr">展示签到二维码</a></div>` : ''}
    </div>`;
  }).join('');

  app.innerHTML = layout(`
    ${notice(message, isError ? 'error' : '')}
    <h1>我的负责</h1>
    <p class="muted">这里只列你名下已发布的活动。名单核对与两轮分配都在活动的管理页里。</p>
    ${cards || '<div class="empty">还没有由你负责的已发布活动。先在「我的申请」提交方案，完成审核或免审确认后发布。</div>'}`, 'manage');
  bindLogout();
}

// ── 我的负责：单个活动（名单、资格核对、预览与公布） ──────────────────
let manageDetailSkipQrJump = false;
async function renderManageDetail(id, message = '', isError = false, skipQrJump = undefined) {
  if (skipQrJump !== undefined) manageDetailSkipQrJump = skipQrJump;
  let item;
  try {
    ({ item } = await api(`/api/manage/activities/${id}/enrollments`));
  } catch (err) {
    app.innerHTML = layout(`
      ${backLink('#/manage', '我的负责')}
      <div class="notice error">${esc(err.message)}</div>`, 'manage');
    bindLogout();
    return;
  }

  const isOwnerHere = Number(item.ownerId) === Number(state.user?.id);
  // 活动开始前半小时起，负责人点进负责的活动应直接到签到二维码页；完整管理页走 #/manage/:id/detail
  if (!manageDetailSkipQrJump && isOwnerHere && item.checkinState?.jumpToQr) {
    location.replace(`#/manage/${id}/checkin-qr`);
    return;
  }

  const postName = new Map(item.posts.map((p) => [p.id, p.name]));
  const people = new Map();
  for (const x of [...item.workers, ...item.participants]) people.set(x.studentId, x);

  const postRows = item.posts.map((p) => `
    <tr>
      <td>${esc(p.name)}</td>
      <td>${hoursText(p.presetMinutes ?? p.preset_minutes)}</td>
      <td>${p.admitted}/${p.capacity}${p.reserved ? ` <span class="tiny muted">（预留 ${p.reserved}）</span>` : ''}</td>
      <td>${p.remaining}</td>
    </tr>`).join('');

  const workerRows = item.workers.map((w) => {
    const first = postName.get(w.admittedPostId) ?? '—';
    const second = w.secondAdmittedPostId ? postName.get(w.secondAdmittedPostId) ?? '—' : null;
    const status = w.status === 'admitted' ? '已录取' : w.status === 'withdrawn' ? '已退出' : w.status;
    return `<tr><td>${esc(w.name)}<div class="tiny muted">${esc(w.studentNo ?? '')}${w.className ? ` · ${esc(w.className)}` : ''}</div></td><td>${esc(first)}${second ? `<div class="tiny muted">第二岗位：${esc(second)}</div>` : ''}</td><td>${status}</td><td><span class="tiny muted">系统按报名先后即时录取</span></td></tr>`;
  }).join('');

  const participantRows = item.participants.map((p) => `
    <tr>
      <td>${esc(p.name)}<div class="tiny muted">${esc(p.studentNo ?? '')}${p.className ? ` · ${esc(p.className)}` : ''}</div></td>
      <td>${p.status === 'admitted' ? '<span class="badge ok">已录取</span>'
        : p.status === 'waitlisted' ? `<span class="badge warn">候补第 ${p.queueSeq ?? '—'} 位</span>`
          : `<span class="badge">${esc(p.status)}</span>`}</td>
    </tr>`).join('');

  // 旧资格审核、预览公布和岗位调剂均不再向负责人提供；即时抢票结果已在报名时确定。
  const realtimeManagementNotice = '<div class="notice">学生自主报名，系统按先来先得原则即时录取，负责人无需、也不能进行人员审核或统一录取。</div>';

  let reports = [];
  try { ({ items: reports } = await api(`/api/manage/activities/${id}/reports`)); } catch { reports = []; }
  const admittedPeople = [...item.workers, ...item.participants].filter((p) => p.status === 'admitted');
  const personOptions = admittedPeople.map((p) => {
    const post = p.admittedPostId ? postName.get(p.admittedPostId) : null;
    return `<option value="${p.studentId}">${esc(p.name)}（${p.kind === 'worker' ? '工作人员' : '参与者'}${post ? ` · ${esc(post)}` : ''}）</option>`;
  }).join('');

  const groupLinks = Object.fromEntries((item.groupLinks ?? []).map((x) => [x.kind, x]));
  const groupQrBlock = `
    <h2>活动群聊二维码</h2>
    <div class="card">
      <p class="muted">二维码仅向对应身份的已录取学生展示。选择新图片后保存即可替换，留空不会改变原图片。</p>
      ${['worker', 'participant'].map((kind) => {
        const label = kind === 'worker' ? '工作群码' : '参与群码';
        const link = groupLinks[kind];
        return `<div style="margin-top:12px"><strong>${label}</strong>${link?.qrAttachmentId ? `<div><img class="group-qr-img" src="/api/activity-group-qr/${link.qrAttachmentId}" alt="${label}"></div>` : '<div class="tiny muted">尚未上传</div>'}<input id="manage-${kind}-qr" type="file" accept="image/png,image/jpeg,image/webp"><button class="ghost tiny manage-qr-save" data-kind="${kind}" style="margin-left:8px">保存${label}</button><span class="tiny muted" id="manage-${kind}-qr-state" style="margin-left:8px"></span></div>`;
      }).join('')}
    </div>`;
    const reportForm = isOwnerHere ? `
    <p class="muted">只有出现异常才填这张单子。正常签到由系统整理后直报管理员，不需要你逐人确认。</p>
    <div class="card">
      <label for="rep-type">这是哪种情况</label>
      <select id="rep-type">
        ${Object.entries(REPORT_TYPES).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}
      </select>
      <div id="rep-fields"></div>
      <label for="rep-narrative">文字说明</label>
      <textarea id="rep-narrative" rows="4" placeholder="至少十个字，写清谁、什么时候、实际情况是什么。"></textarea>
      <label for="rep-images">图片佐证（必填，最多 3 张，JPG/PNG，每张不超过 3MB）</label>
      <input type="file" id="rep-images" accept="image/png,image/jpeg" multiple>
      <div class="tiny muted" id="rep-file-hint"></div>
      <div class="row" style="margin-top:10px;align-items:center">
        <button id="rep-submit">提交申报</button>
        <span class="tiny muted" id="rep-save-hint">填的内容自动保存；图片要等提交时再选。</span>
      </div>
    </div>`
    : '<p class="muted">异常申报由活动负责人提交，管理员只负责核实。这里可以查看本活动已有的申报。</p>';

  const reportsBlock = `
    ${reportForm}
    ${reports.length
    ? `<h3>已提交的申报</h3>${reports.map((r) => reportCard(r)).join('')}`
    : '<p class="tiny muted">这个活动还没有提交过异常申报。</p>'}`;

  app.innerHTML = layout(`
    ${notice(message, isError ? 'error' : '')}
    ${backLink('#/manage', '我的负责')}
    <h1>${esc(item.title)}</h1>
    <div class="card">
      <div><strong>${esc(item.timeText)}</strong> · ${esc(item.place)}</div>
      <div class="tiny muted" style="margin-top:4px">${esc(enrollDeadlineSummary(item))}</div>
      <div class="row" style="margin-top:8px">
        <span class="badge">工作人员 待处理 ${item.workers.filter((w) => w.status === 'pending').length}</span>
        <span class="badge">参与者已录 ${item.participants.filter((p) => p.status === 'admitted').length}</span>
      </div>
    </div>

    <h2>岗位名额</h2>
    <table><thead><tr><th>岗位</th><th>劳动时</th><th>已录/名额</th><th>剩余</th></tr></thead>
      <tbody>${postRows || '<tr><td colspan="4" class="muted">无岗位</td></tr>'}</tbody></table>

    <h2>工作人员报名（系统即时录取）</h2>
    ${realtimeManagementNotice}
    <table><thead><tr><th>学生</th><th>岗位</th><th>状态</th><th>说明</th></tr></thead>
      <tbody>${workerRows || '<tr><td colspan="4" class="muted">还没有工作人员报名</td></tr>'}</tbody></table>

    <h2>参与者报名（系统即时录取）</h2>
    <table><thead><tr><th>学生</th><th>状态</th></tr></thead>
      <tbody>${participantRows || '<tr><td colspan="2" class="muted">还没有参与者报名</td></tr>'}</tbody></table>
    <p class="tiny muted">参与者按报名顺序录取，不需要核对资格，也不参与两轮分配；参与劳动不自动计劳动时，如需计入由你在下方「异常申报」里提交。</p>

    <h2>现场签到</h2>
    <div class="card" id="checkin-zone">
      <p class="muted">学生用手机扫下面的二维码签到／签退。二维码每 60 秒自动换一张，防止截图转发代签。</p>
      <div id="checkin-qr"><span class="tiny muted">正在生成二维码…</span></div>
      <div class="row" style="margin-top:8px;align-items:center">
        <button class="ghost tiny" id="checkin-refresh">立即刷新</button>
        <span class="tiny muted" id="checkin-countdown"></span>
      </div>
      <p class="tiny muted" style="margin-bottom:0" id="checkin-window-hint"></p>
      ${isOwnerHere ? `<p style="margin:10px 0 0"><a class="quick-qr-link" href="#/manage/${id}/checkin-qr">全屏展示签到二维码</a></p>` : ''}
    </div>

    ${isOwnerHere ? `
    <h2>未签到人员</h2>
    <div id="manage-unchecked"><div class="card"><span class="tiny muted">正在读取未签到名单…</span></div></div>` : ''}

    <h2>签到时间窗</h2>
    <div class="card">
      <p class="muted">默认：签到在活动开始前 ${item.checkinWindow?.config?.defaults?.openBefore ?? 20} 分钟到结束后 ${item.checkinWindow?.config?.defaults?.openAfter ?? 10} 分钟；签退在结束前 ${item.checkinWindow?.config?.defaults?.closeBefore ?? 10} 分钟到结束后 ${item.checkinWindow?.config?.defaults?.closeAfter ?? 20} 分钟。
        你可针对本活动单独调整，但每个方向都不能超过管理员设的上限 <strong>${item.checkinWindow?.config?.maxWindow ?? 30}</strong> 分钟。留空表示用默认。</p>
      <div class="row" style="gap:16px">
        <div style="flex:1"><label for="cw-ob">签到·提前开放（分钟）</label><input id="cw-ob" type="number" min="0" max="${item.checkinWindow?.config?.maxWindow ?? 30}" placeholder="默认 ${item.checkinWindow?.config?.defaults?.openBefore ?? 20}" value="${item.checkinWindow?.config?.overrides?.openBefore ?? ''}"></div>
        <div style="flex:1"><label for="cw-oa">签到·延后截止（分钟）</label><input id="cw-oa" type="number" min="0" max="${item.checkinWindow?.config?.maxWindow ?? 30}" placeholder="默认 ${item.checkinWindow?.config?.defaults?.openAfter ?? 10}" value="${item.checkinWindow?.config?.overrides?.openAfter ?? ''}"></div>
        <div style="flex:1"><label for="cw-cb">签退·提前开放（分钟）</label><input id="cw-cb" type="number" min="0" max="${item.checkinWindow?.config?.maxWindow ?? 30}" placeholder="默认 ${item.checkinWindow?.config?.defaults?.closeBefore ?? 10}" value="${item.checkinWindow?.config?.overrides?.closeBefore ?? ''}"></div>
        <div style="flex:1"><label for="cw-ca">签退·延后截止（分钟）</label><input id="cw-ca" type="number" min="0" max="${item.checkinWindow?.config?.maxWindow ?? 30}" placeholder="默认 ${item.checkinWindow?.config?.defaults?.closeAfter ?? 20}" value="${item.checkinWindow?.config?.overrides?.closeAfter ?? ''}"></div>
      </div>
      <div class="row" style="margin-top:10px">
        <button class="ghost" id="cw-save">保存窗口</button>
        <button class="ghost tiny" id="cw-reset">恢复默认</button>
        <span class="tiny muted" id="cw-state" style="line-height:2.6"></span>
      </div>
    </div>

    <h2>活动群聊二维码</h2>
    ${groupQrBlock}

    <h2>异常申报</h2>
    ${reportsBlock}
  `, 'manage');
  bindLogout();

  // 未签到名单：仅负责人本人可见，每 10 秒刷新一次，签到后自动从名单里消失
  const manageUncheckedBox = document.getElementById('manage-unchecked');
  if (isOwnerHere && manageUncheckedBox) {
    loadUncheckedInto(manageUncheckedBox, id);
    const uncheckedTimer = setInterval(() => {
      if (!manageUncheckedBox.isConnected) { clearInterval(uncheckedTimer); return; }
      loadUncheckedInto(manageUncheckedBox, id);
    }, 10000);
  }

  document.querySelectorAll('.manage-qr-save').forEach((btn) => btn.addEventListener('click', async () => {
    const kind = btn.dataset.kind;
    const stateEl = document.getElementById(`manage-${kind}-qr-state`);
    btn.disabled = true;
    if (stateEl) stateEl.textContent = '保存中…';
    try {
      const qrFile = await readQrFile(document, `manage-${kind}-qr`);
      if (!qrFile) throw new Error('请选择一张二维码图片');
      await api(`/api/manage/activities/${id}/group-links`, { method: 'POST', body: { kind, qrFile } });
      await renderManageDetail(id, `${kind === 'worker' ? '工作群码' : '参与群码'}已更新。`);
    } catch (err) {
      if (stateEl) stateEl.textContent = err.message;
      btn.disabled = false;
    }
  }));

  // ── 现场签到二维码：60 秒一档，自动刷新 ──
  const qrZone = document.getElementById('checkin-zone');
  if (qrZone) {
    const qrBox = document.getElementById('checkin-qr');
    const qrBtn = document.getElementById('checkin-refresh');
    const qrCount = document.getElementById('checkin-countdown');
    let qrTimer = null;
    let qrTick = 0;
    const qrUrl = `${location.origin}`;

    async function loadQr() {
      if (qrTimer) clearInterval(qrTimer);
      try {
        // origin 带上当前页面的 query（如线上部署的 ?sharecode=…），
        // 否则二维码里的 URL 少了访问口令，扫码打开会被网关 403 拦下（「缺失信息无法访问」）。
        const t = await api(`/api/manage/activities/${id}/checkin/ticket?origin=${encodeURIComponent(location.origin + location.search)}`);
        // 二维码 SVG 由服务端 qrcode-generator 生成，内容是自生成路径、不含用户输入，安全
        qrBox.innerHTML = t.svg;
        qrBox.querySelector('svg')?.setAttribute('width', '220');
        qrBox.querySelector('svg')?.setAttribute('height', '220');
        // 用服务端返回的当前生效窗口更新提示文案
        if (t.window) {
          const w = t.window;
          const hintEl = document.getElementById('checkin-window-hint');
          if (hintEl) {
            hintEl.textContent = `当前生效窗口：签到＝开始前 ${w.openBefore} 分钟～结束后 ${w.openAfter} 分钟；签退＝结束前 ${w.closeBefore} 分钟～结束后 ${w.closeAfter} 分钟。参与者签到不自动计劳动时。`;
          }
        }
        qrTick = Math.max(1, t.validSeconds || 60);
        if (qrCount) qrCount.textContent = `${qrTick} 秒后自动刷新`;
        if (qrTimer) clearInterval(qrTimer);
        qrTimer = setInterval(() => {
          if (!qrBox.isConnected) { clearInterval(qrTimer); return; }
          qrTick -= 1;
          if (qrCount) qrCount.textContent = `${qrTick} 秒后自动刷新`;
          if (qrTick <= 0) loadQr();
        }, 1000);
      } catch (err) {
        qrBox.innerHTML = `<div class="notice error">${esc(err.message)}</div>`;
      }
    }
    loadQr();
    if (qrBtn) qrBtn.addEventListener('click', loadQr);
  }

  // ── 签到时间窗：负责人覆盖，受管理员上限约束 ──
  const cwSave = document.getElementById('cw-save');
  const cwReset = document.getElementById('cw-reset');
  const cwState = document.getElementById('cw-state');
  const readCw = () => ({
    openBefore: document.getElementById('cw-ob').value === '' ? null : Number(document.getElementById('cw-ob').value),
    openAfter: document.getElementById('cw-oa').value === '' ? null : Number(document.getElementById('cw-oa').value),
    closeBefore: document.getElementById('cw-cb').value === '' ? null : Number(document.getElementById('cw-cb').value),
    closeAfter: document.getElementById('cw-ca').value === '' ? null : Number(document.getElementById('cw-ca').value)
  });
  const setCwState = (t, isError = false) => {
    if (!cwState) return;
    cwState.textContent = t;
    cwState.style.color = isError ? 'var(--danger)' : '';
  };
  if (cwSave) {
    cwSave.addEventListener('click', async () => {
      cwSave.disabled = true;
      setCwState('');
      try {
        await api(`/api/manage/activities/${id}/checkin/window`, { method: 'POST', body: readCw() });
        await renderManageDetail(id, '签到时间窗已更新。');
      } catch (err) {
        setCwState(err.message, true);
        cwSave.disabled = false;
      }
    });
  }
  if (cwReset) {
    cwReset.addEventListener('click', async () => {
      cwReset.disabled = true;
      setCwState('');
      try {
        await api(`/api/manage/activities/${id}/checkin/window`, {
          method: 'POST',
          body: { openBefore: null, openAfter: null, closeBefore: null, closeAfter: null }
        });
        await renderManageDetail(id, '签到时间窗已恢复为默认。');
      } catch (err) {
        setCwState(err.message, true);
        cwReset.disabled = false;
      }
    });
  }

  // 即时抢票不需要负责人生成或确认录取名单。
  // ── 异常申报：按类型出模板、自动保存草稿、按类型组装 people ──
  const repFields = document.getElementById('rep-fields');
  if (repFields) {
    const typeSel = document.getElementById('rep-type');
    const narrativeEl = document.getElementById('rep-narrative');
    const fileEl = document.getElementById('rep-images');
    const saveHint = document.getElementById('rep-save-hint');
    const draft = { type: 'missed_checkin', narrative: '', personId: '', peopleIds: [], periodStart: '', periodEnd: '', absentId: '', sub: null, proposedHours: '' };

    // 每种类型问不同的问题：漏签只问一个人，加班问人和时段，顶替要问两个不同的人
    const fieldsHtmlCore = (type) => {
      if (type === 'overtime') {
        return `
          <label for="rep-people">涉及的人（可多选，按住 Ctrl 或 Shift）</label>
          <select id="rep-people" multiple size="6">${personOptions}</select>
          <div class="row" style="margin-top:10px">
            <label class="tiny">实际开始<input type="datetime-local" lang="zh-CN" title="格式：年/月/日 时:分" id="rep-ps" value="${draft.periodStart}"></label>
            <label class="tiny">实际结束<input type="datetime-local" lang="zh-CN" title="格式：年/月/日 时:分" id="rep-pe" value="${draft.periodEnd}"></label>
          </div>`;
      }
      if (type === 'substitute') {
        return `
          <label for="rep-absent">没来的人（缺勤）</label>
          <select id="rep-absent"><option value="">请选择</option>${personOptions}</select>
          <label for="rep-sub-no">实际顶上的人（按学号查，可在名单外）</label>
          <div class="row">
            <input id="rep-sub-no" inputmode="numeric" placeholder="八位学号" style="max-width:220px">
            <button class="ghost" id="rep-lookup" type="button">查一下</button>
          </div>
          <div class="tiny muted" id="rep-sub-info">${draft.sub ? `已选：${draft.sub.name}（${draft.sub.studentNo}）` : '查到之后才能提交'}</div>`;
      }
      return `
        <label for="rep-person">涉及的人</label>
        <select id="rep-person"><option value="">请选择</option>${personOptions}</select>`;
    };

    // 每种类型都多问一句：这次给多少劳动时。
    // 参与者没有岗位预设值，只能靠负责人在这里给出；留空则系统不替他定数。
    const fieldsHtml = (type) => `${fieldsHtmlCore(type)}
      <label for="rep-hours">这次给多少劳动时（小时）</label>
      <input id="rep-hours" type="number" min="0" max="24" step="0.5" value="${draft.proposedHours ?? ''}" placeholder="如 1.5（0.5 的倍数）">
      <div class="tiny muted">参与者没有岗位预设值，只能靠这里给；工作人员不填就沿用岗位预设。留空的话，管理员只能认可事实、无法记录劳动时。</div>`;

    const renderFields = () => {
      repFields.innerHTML = fieldsHtml(draft.type);
      if (draft.type === 'overtime') {
        const sel = document.getElementById('rep-people');
        [...sel.options].forEach((o) => { o.selected = draft.peopleIds.includes(Number(o.value)); });
      }
      if (draft.type === 'substitute') {
        const a = document.getElementById('rep-absent');
        if (a) a.value = draft.absentId || '';
        bindLookup();
      }
      if (draft.type !== 'overtime' && draft.type !== 'substitute') {
        const el = document.getElementById('rep-person');
        if (el) el.value = draft.personId || '';
      }
      // 换模板后重新挂一次输入监听，否则新出来的控件不会被保存
      repFields.querySelectorAll('select, input').forEach((el) => {
        el.addEventListener('change', () => { collect(); scheduleSave(); });
      });
    };

    const bindLookup = () => {
      const btn = document.getElementById('rep-lookup');
      if (!btn) return;
      btn.addEventListener('click', async () => {
        const no = document.getElementById('rep-sub-no').value.trim();
        const info = document.getElementById('rep-sub-info');
        try {
          const r = await api(`/api/students/lookup?studentNo=${encodeURIComponent(no)}`);
          draft.sub = { studentId: r.studentId, name: r.name, studentNo: r.studentNo };
          if (info) info.textContent = `已选：${r.name}（${r.studentNo}${r.className ? ` · ${r.className}` : ''}）`;
          scheduleSave();
        } catch (err) {
          draft.sub = null;
          if (info) info.textContent = err.message;
        }
      });
    };

    const collect = () => {
      draft.type = typeSel.value;
      draft.narrative = narrativeEl ? narrativeEl.value : '';
      draft.proposedHours = document.getElementById('rep-hours')?.value ?? '';
      if (draft.type === 'overtime') {
        const sel = document.getElementById('rep-people');
        draft.peopleIds = sel ? [...sel.selectedOptions].map((o) => Number(o.value)) : [];
        draft.periodStart = document.getElementById('rep-ps')?.value ?? '';
        draft.periodEnd = document.getElementById('rep-pe')?.value ?? '';
      } else if (draft.type === 'substitute') {
        draft.absentId = document.getElementById('rep-absent')?.value ?? '';
      } else {
        draft.personId = document.getElementById('rep-person')?.value ?? '';
      }
      return draft;
    };

    let timer = null;
    const scheduleSave = () => {
      if (saveHint) saveHint.textContent = '正在保存…';
      clearTimeout(timer);
      timer = setTimeout(async () => {
        try {
          await api('/api/drafts/report', { method: 'PUT', body: { activityId: id, payload: collect() } });
          if (saveHint) saveHint.textContent = `已自动保存 ${new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`;
        } catch {
          if (saveHint) saveHint.textContent = '草稿没保存上（不影响提交，提交前请核对内容）';
        }
      }, 800);
    };

    // 载入上次的草稿：刷新、关页面、去核对名单再回来，填过的字都还在
    try {
      const r = await api(`/api/drafts/report?activityId=${id}`);
      if (r.draft?.payload) {
        Object.assign(draft, r.draft.payload);
        if (typeSel) typeSel.value = draft.type;
        if (narrativeEl) narrativeEl.value = draft.narrative ?? '';
        if (saveHint) saveHint.textContent = `已恢复上次填写的内容（${shortTime(r.draft.updatedAt)}）`;
      }
    } catch { /* 没有草稿或读失败，都按空白表单开始 */ }

    if (typeSel) {
      typeSel.addEventListener('change', () => { collect(); renderFields(); scheduleSave(); });
    }
    if (narrativeEl) narrativeEl.addEventListener('input', scheduleSave);
    renderFields();

    if (fileEl) {
      fileEl.addEventListener('change', () => {
        const hint = document.getElementById('rep-file-hint');
        const picked = [...(fileEl.files ?? [])];
        const big = picked.filter((f) => f.size > 3 * 1024 * 1024);
        if (hint) {
          hint.textContent = picked.length === 0 ? ''
            : `已选 ${picked.length} 张：${picked.map((f) => `${f.name}（${(f.size / 1024).toFixed(0)}KB）`).join('、')}${
              picked.length > 3 ? ' · 超过 3 张，请只留 3 张' : ''}${big.length ? ' · 有图片超过 3MB' : ''}`;
        }
      });
    }

    const repBtn = document.getElementById('rep-submit');
    if (repBtn) {
      repBtn.addEventListener('click', async () => {
        const d = collect();
        let people = [];
        if (d.type === 'overtime') {
          people = d.peopleIds.map((studentId) => ({ studentId, role: 'actual' }));
        } else if (d.type === 'substitute') {
          if (!d.absentId) { await renderManageDetail(id, '顶替要指出谁没来。', true); return; }
          if (!d.sub) { await renderManageDetail(id, '顶替人要先按学号查出来。', true); return; }
          if (Number(d.absentId) === d.sub.studentId) { await renderManageDetail(id, '没来的人和顶上的人不能是同一个。', true); return; }
          people = [
            { studentId: Number(d.absentId), role: 'absent' },
            { studentId: d.sub.studentId, role: 'actual' }
          ];
        } else {
          if (!d.personId) { await renderManageDetail(id, '先选这份申报涉及的人。', true); return; }
          people = [{ studentId: Number(d.personId), role: 'actual' }];
        }

        // 建议劳动时：参与者没有岗位预设值，只能在这里由负责人给出来
        const rawHours = String(d.proposedHours ?? '').trim();
        let proposedMinutes = null;
        if (rawHours !== '') {
          const h = Number(rawHours);
          if (!Number.isFinite(h) || h < 0 || h > 24) { await renderManageDetail(id, '建议劳动时要填 0–24 之间的数字（小时）。', true); return; }
          proposedMinutes = Math.round(h * 60);
          if (proposedMinutes % 30 !== 0) { await renderManageDetail(id, '劳动时以 0.5 小时为单位，请按 0.5 的倍数填。', true); return; }
        }
        if (proposedMinutes !== null) {
          people = people.map((p) => (p.role === 'actual' ? { ...p, proposedMinutes } : p));
        }

        const files = [...(fileEl?.files ?? [])];
        if (files.length === 0) { await renderManageDetail(id, '异常申报必须附图片佐证。', true); return; }
        if (files.length > 3) { await renderManageDetail(id, '最多 3 张图片。', true); return; }

        repBtn.disabled = true;
        try {
          const images = [];
          for (const f of files) images.push({ name: f.name, mime: f.type, base64: await fileToBase64(f) });
          const body = { type: d.type, narrative: d.narrative.trim(), people, images };
          if (d.type === 'overtime') { body.periodStart = d.periodStart; body.periodEnd = d.periodEnd; }
          await api(`/api/manage/activities/${id}/reports`, { method: 'POST', body });
          // 提交成功才清草稿：失败时留着，免得白填
          try { await api(`/api/drafts/report?activityId=${id}`, { method: 'DELETE' }); } catch { /* 清不掉也不影响 */ }
          await renderManageDetail(id, '申报已提交，等管理员核实。图片会在审核通过一小时后自动删除。');
        } catch (err) {
          await renderManageDetail(id, err.message, true);
        } finally {
          repBtn.disabled = false;
        }
      });
    }
  }
}

// ── 管理台 · 账号清单 ───────────────────────────────────────────────────
async function renderAdminUsers(scope = 'all', message = '', isError = false) {
  const scopeText = scope === 'students' ? '学生' : scope === 'reviewers' ? '审核人员' : '在用账号';

  let items = [];
  try {
    ({ items } = await api(`/api/admin/users?scope=${encodeURIComponent(scope)}`));
  } catch (err) {
    app.innerHTML = layout(`<div class="notice error">${esc(err.message)}</div>`, 'admin');
    bindLogout();
    return;
  }

  const statusText = (s) => s === 'active' ? '<span class="badge ok">在用</span>' : `<span class="badge warn">${esc(s ?? '未知')}</span>`;

  const rows = items.map((u) => `
    <tr data-user-row="${u.id}">
      <td><strong>${esc(u.name)}</strong></td>
      <td>${esc(u.studentNo ?? '—')}</td>
      <td>${esc(u.roleText || '—')}</td>
      <td>${u.className ? esc(u.className) : '—'}</td>
      <td>${statusText(u.status)}</td>
      <td><button class="ghost tiny" data-reset-pw="${u.id}">重置为初始密码</button>
        ${scope === 'reviewers' && u.isTeacher === true ? `<button class="ghost tiny" data-office="${u.id}" data-enabled="${!u.roles?.includes('office')}">${u.roles?.includes('office') ? '撤销学工权限' : '授予学工权限'}</button>` : ''}</td>
    </tr>`).join('');

  app.innerHTML = layout(`
    ${notice(message, isError ? 'error' : '')}
    ${backLink('#/admin', '管理台')}
    <h1>${esc(scopeText)}（${items.length}）</h1>
    <p class="muted">只列到「人名 + 学号」这一层，便于核对与重置密码。
      点「重置为初始密码」后需再次确认，该账号密码会被恢复为统一初始密码，对方下次登录时会被要求自己设置新密码。</p>
    <div class="card" style="overflow-x:auto">
      ${items.length
    ? `<table>
        <thead><tr><th>姓名</th><th>学号</th><th>角色</th><th>班级</th><th>状态</th><th>操作</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>`
    : '<p class="tiny muted">没有符合条件的账号。</p>'}
    </div>`, 'admin');

  bindLogout();

  app.querySelectorAll('[data-office]').forEach((btn) => btn.addEventListener('click', () => armConfirm(btn, '再点一次确认权限变更', async () => {
    try {
      await api(`/api/admin/users/${btn.dataset.office}/office`, { method: 'POST', body: { enabled: btn.dataset.enabled === 'true' } });
      await renderAdminUsers(scope, '学工权限已更新；一级审核权限保留。');
    } catch (err) { await renderAdminUsers(scope, err.message, true); }
  })));

  // 重置交互：点「重置为初始密码」后，在该行下方展开一个醒目的确认条，
  // 由用户点「确认重置」才真正提交。确认条独立呈现，不挤占按钮本身的位置。
  app.querySelectorAll('[data-reset-pw]').forEach((btn) => {
    const uid = btn.dataset.resetPw;
    const item = items.find((x) => String(x.id) === String(uid));
    const name = item?.name ?? '';
    btn.addEventListener('click', () => {
      // 先收起其它已经展开的确认条，避免同时出现多份
      app.querySelectorAll('.reset-confirm').forEach((el) => el.remove());
      const row = btn.closest('tr');
      const tr = document.createElement('tr');
      tr.className = 'reset-confirm';
      tr.innerHTML = `
        <td colspan="6">
          <div class="reset-confirm-box">
            <div class="reset-confirm-text">
              <strong>确认要重置「${esc(name)}」的密码吗？</strong>
              <div class="tiny muted">重置后密码恢复为统一初始密码，该账号本人下次登录时必须自行设置新密码。此操作不可撤销。</div>
            </div>
            <div class="reset-confirm-actions">
              <button class="danger tiny" data-confirm-reset="${uid}">确认重置</button>
              <button class="ghost tiny" data-cancel-reset>取消</button>
            </div>
          </div>
        </td>`;
      row.after(tr);

      tr.querySelector('[data-confirm-reset]').addEventListener('click', async () => {
        const confirmBtn = tr.querySelector('[data-confirm-reset]');
        confirmBtn.disabled = true;
        try {
          await api(`/api/admin/users/${uid}/password`, { method: 'POST', body: {} });
          await renderAdminUsers(scope);
          toast(`已重置「${name}」的密码，对方登录后需自行改密。`);
        } catch (err) {
          confirmBtn.disabled = false;
          toast(err.message, 'error');
        }
      });
      tr.querySelector('[data-cancel-reset]').addEventListener('click', () => tr.remove());
    });
  });
}

// ── 管理台 ──────────────────────────────────────────────────────────────
// ── 学工专属：批量导入劳动时（独立导航入口，仅学工权限教师可见） ──────
async function renderHoursImport() {
  app.innerHTML = layout(`
    <h1>批量导入劳动时</h1>
    <p class="muted">补录已核实的过往劳动时，导入后直接形成正式记录，不用于活动结束后的学工审核。同一活动名称、日期和学号不会重复导入；任一行有误则整份不写入。单次最多 5000 人。</p>
    <div class="card">
      <p class="muted">名单每行三列：学号、姓名、年级（逗号分隔，第一行表头「学号,姓名,年级」可留可删）。学号必须是八位数字，且已在系统名册里（只核对学号，不新建账号）；同一份名单里学号不能重复；年级可留空，多余列不保存。支持 <code>.csv</code> 文件（UTF-8 可直接读，Excel 另存的 GBK 也能识别）或直接粘贴名单。任一行校验失败，整份不导入。</p>
      <label for="hours-title">活动名称</label><input id="hours-title" maxlength="120">
      <label for="hours-date">活动日期</label><input id="hours-date" type="date">
      <label for="hours-value">每人劳动时（小时）</label><input id="hours-value" type="number" min="0.01" max="24" step="any">
      <label for="hours-file">名单 CSV 文件</label><input id="hours-file" type="file" accept=".csv,text/csv">
      <div id="hours-encoding" class="tiny muted"></div>
      <label for="hours-text">或粘贴名单（学号、姓名、年级）</label>
      <textarea id="hours-text" rows="5" placeholder="学号,姓名,年级&#10;20260001,张三,2026级"></textarea>
      <button id="hours-import">导入劳动时</button>
      <div id="hours-result" style="margin-top:12px" role="status" aria-live="polite"></div>
    </div>
  `, 'hours-import');
  bindLogout();

  const hoursTextEl = document.getElementById('hours-text');
  const hoursResult = document.getElementById('hours-result');
  const hoursButton = document.getElementById('hours-import');
  document.getElementById('hours-file')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const result = await readTableFile(file);
      if (result.kind === 'xlsx') throw new Error('劳动时名单请使用 CSV 文件或粘贴文本。');
      hoursTextEl.value = result.text;
      document.getElementById('hours-encoding').textContent = `已读入 ${result.label}`;
    } catch (err) {
      document.getElementById('hours-encoding').textContent = err.message;
    }
  });
  hoursButton?.addEventListener('click', () => armConfirm(hoursButton, '再点一次确认导入', async () => {
    hoursButton.disabled = true;
    try {
      const result = await api('/api/admin/hours/import', { method: 'POST', body: {
        title: document.getElementById('hours-title').value.trim(),
        workDate: document.getElementById('hours-date').value,
        hours: document.getElementById('hours-value').value,
        text: hoursTextEl.value
      } });
      hoursResult.innerHTML = result.errors?.length
        ? `<div class="notice error">整份未导入，请修正以下问题。</div><table><thead><tr><th>行号</th><th>学号</th><th>原因</th></tr></thead><tbody>${result.errors.map(e => `<tr><td>${esc(e.line)}</td><td>${esc(e.studentNo)}</td><td>${esc(e.reason)}</td></tr>`).join('')}</tbody></table>`
        : `<div class="notice">导入完成：共 ${result.total} 人，新增 ${result.recorded} 条，跳过已有记录 ${result.total - result.recorded} 条。</div>`;
    } catch (err) {
      hoursResult.innerHTML = `<div class="notice error">${esc(err.message)}</div>`;
    } finally { hoursButton.disabled = false; }
  }));
}

async function renderAdmin(message = '', isError = false) {
  let data;
  try {
    data = await api('/api/admin/overview');
  } catch (err) {
    app.innerHTML = layout(`<div class="notice error">${esc(err.message)}</div>`, 'admin');
    bindLogout();
    return;
  }

  const stat = (label, value, href = null) => {
    const inner = `
      <div class="muted tiny">${label}</div>
      <div style="font-size:22px"><strong>${value}</strong></div>`;
    return href
      ? `<a class="card stat-link" href="${href}" style="flex:1;min-width:130px;text-decoration:none;color:inherit;display:block">${inner}</a>`
      : `<div class="card" style="flex:1;min-width:130px">${inner}</div>`;
  };

  let rules = [];
  try { ({ items: rules } = await api('/api/admin/rules')); } catch { rules = []; }
  let feedback = [];
  try { ({ items: feedback } = await api('/api/admin/feedback')); } catch { feedback = []; }

  const ruleGroups = [
    ['报名、活动与场地', /^(enrollment|activity|place)\./],
    ['签到与签退', /^checkin\./],
    ['劳动时与学年', /^(labor_time|academic_year|absence)\./],
    ['活动申请与佐证', /^(plan|evidence)\./],
    ['账号与学校设置', /^(security|password|school)\./]
  ];
  // 管理台只展示有明确日常管理价值、且当前代码确实读取的规则。
  // 其余规则保留后台兼容，但不在管理员页面造成误导。
  const adminEditableRuleKeys = new Set([
    'enrollment.worker_close_hours_before_start',
    'enrollment.participant_close_hours_before_start',
    'activity.publish_minimum_lead_minutes',
    'activity.revise_deadline_hours',
    'activity.cancel_deadline_hours',
    'activity.schedule_adjust_limit',
      'academic_year.start_month',
    'academic_year.start_day',
    'checkin.max_window',
    'security.force_password_change',
    'password.min_length',
    'school.timezone_offset'
  ]);
  const ruleHints = {
    'enrollment.worker_close_hours_before_start': '例如填 24，学生可在活动开始前 24 小时前报名工作人员岗位；到点后不能再报名工作人员，不影响参与者报名。',
    'enrollment.participant_close_hours_before_start': '例如填 2，学生可报名参与者到活动开始前 2 小时；与工作人员截止分别生效，只影响之后的报名。',
    'activity.publish_minimum_lead_minutes': '发布时到报名截止至少保留这么多分钟；例如填 30，时间不足则不能发布。',
    'academic_year.start_month': '与起始日共同决定新生成记录的学年归属，不改写已有正式记录。',
    'academic_year.start_day': '例如起始月填 9、起始日填 1，则每年 9 月 1 日开始新学年。',
  };

  const ruleRow = (r, editable = true) => {
    const input = r.type === 'boolean'
      ? `<select data-rule-input="${esc(r.key)}" style="max-width:110px">
           <option value="true" ${r.value === true ? 'selected' : ''}>开</option>
           <option value="false" ${r.value === false ? 'selected' : ''}>关</option>
         </select>`
      : r.type === 'number'
        ? `<input data-rule-input="${esc(r.key)}" type="number" step="any" min="0" value="${r.value ?? ''}" style="max-width:120px">`
        : `<input data-rule-input="${esc(r.key)}" value="${esc(r.value ?? '')}" placeholder="未设定" style="max-width:260px">`;
    const statusCls = r.status === 'confirmed' ? 'ok' : r.status === 'unconfirmed' ? 'warn' : '';
    return `
      <tr>
        <td>
          <strong>${esc(r.label)}</strong>
          ${r.used ? '' : '<span class="badge warn" style="margin-left:6px">未接入</span>'}
          ${editable && (ruleHints[r.key] || r.hint) ? `<div class="tiny muted">${esc(ruleHints[r.key] || r.hint)}</div>` : ''}
        </td>
        <td>${editable ? `${input}<div class="tiny muted">默认值：${esc(r.defaultValue == null ? '未设定' : r.type === 'boolean' ? (r.defaultValue ? '开' : '关') : r.defaultValue)}</div>` : `<span class="muted">${esc(r.valueText)}</span>`}</td>
        <td><span class="badge ${statusCls}">${esc(r.statusText)}</span></td>
        <td>${editable
          ? `<button class="ghost tiny" data-rule-save="${esc(r.key)}">保存</button>
             <button class="ghost tiny" data-rule-reset="${esc(r.key)}">恢复默认</button>`
          : '<span class="tiny muted">仅供参考</span>'}</td>
      </tr>`;
  };

  const activeRules = rules.filter(r => r.used && adminEditableRuleKeys.has(r.key));
  const groups = ruleGroups.map(([label, pattern]) => [label, activeRules.filter(r => pattern.test(r.key))]);
  groups.push(['其他已接入规则', activeRules.filter(r => !ruleGroups.some(([, pattern]) => pattern.test(r.key)))]);
  const rulesBlock = rules.length ? `
    <p class="muted">修改后点该行「保存」。系统在后续执行相关操作时读取新值，无需重启。恢复默认只影响这一项。</p>
    <div class="card" style="overflow-x:auto">
      <table>
        <thead><tr><th>规则</th><th>当前值</th><th>状态</th><th>操作</th></tr></thead>
        ${groups.filter(([, rows]) => rows.length).map(([label, rows]) => `<tbody>
          <tr><th scope="rowgroup" colspan="4">${esc(label)}</th></tr>
          ${rows.map(r => ruleRow(r)).join('')}
        </tbody>`).join('')}
      </table>
      <p class="tiny muted" style="margin-bottom:0">「已确认」包含已有确认和管理员手动保存，不等同于校方政策；「产品默认」为系统预设；「待确认」为尚未定稿。保存和恢复默认都会留下审计记录。</p>
    </div>` : '<div class="notice error">暂时无法读取规则，请刷新重试。</div>';

  const feedbackRows = feedback.map((f) => `
    <tr>
      <td class="tiny">${esc(f.createdAtText ?? f.createdAt ?? '')}</td>
      <td>${f.anonymous
        ? '<span class="badge">匿名</span>'
        : `<strong>${esc(f.submitter?.name ?? '—')}</strong><div class="tiny muted">${esc(f.submitter?.studentNo ?? '—')}${f.submitter?.roleText ? ` · ${esc(f.submitter.roleText)}` : ''}</div>`}</td>
      <td>${esc(f.easeScore)} / 5</td>
      <td>${esc(f.needScore)} / 5</td>
      <td style="white-space:pre-wrap">${f.comment ? esc(f.comment) : '<span class="muted">—</span>'}</td>
    </tr>`).join('');
  const anonymousCount = feedback.filter((f) => f.anonymous).length;
  const feedbackBlock = `
    <h2>反馈</h2>
    <p class="muted">共 ${feedback.length} 条反馈${feedback.length ? `（匿名 ${anonymousCount} 条）` : ''}，按提交时间倒序。匿名提交不保存提交账号，无法追溯到个人。</p>
    <div class="card" style="overflow-x:auto">
      ${feedback.length ? `<table>
        <thead><tr><th>提交时间</th><th>提交账号</th><th>是否容易操作</th><th>是否满足需求</th><th>其他建议</th></tr></thead>
        <tbody>${feedbackRows}</tbody>
      </table>` : '<p class="tiny muted" style="margin:0">还没有收到反馈。</p>'}
    </div>`;

  app.innerHTML = layout(`
    ${notice(message, isError ? 'error' : '')}
    <h1>管理台</h1>
    <div class="row" style="align-items:stretch">
      ${stat('在用账号', data.activeUsers, '#/admin/users')}
      ${stat('学生', data.students, '#/admin/users/students')}
      ${stat('审核人员', data.reviewers, '#/admin/users/reviewers')}
    </div>
    <div class="row" style="align-items:stretch">
      ${stat('活动总数', data.activitiesTotal)}
      ${stat('已发布', data.activitiesPublished)}
      ${stat('待审核节点', data.pendingReviews)}
    </div>
    <h2>名册导入</h2>
    <div class="card">
      <p class="muted">前三列必填：姓名、八位数字学号、班级。只勾选性别或年级时，所选字段放第 4 列；两项都勾选时，性别放第 4 列、年级放第 5 列。勾选的字段每行必填，多余列不保存。支持 <code>.csv</code> 与 <code>.xlsx</code>。任一行校验失败，整份不导入。</p>
      <input type="file" id="roster-file" accept=".csv,text/csv,.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet">
      <div class="tiny muted" id="roster-enc" style="margin-top:4px"></div>
      <label for="roster-text" style="margin-top:10px">或直接粘贴（含表头也可，逗号分隔）</label>
      <textarea id="roster-text" rows="6"></textarea>
      <div class="row" style="margin-top:10px">
        <label class="check"><input type="checkbox" id="roster-include-gender" style="width:auto"> 导入性别</label>
        <label class="check"><input type="checkbox" id="roster-include-grade" style="width:auto"> 导入年级</label>
      </div>
      <div class="row" style="margin-top:10px">
        <button class="ghost" id="roster-preview">先看会改什么</button>
        <button id="roster-import">导入名册</button>
      </div>
      <div id="roster-result" style="margin-top:12px"></div>
    </div>

    <h2>老师账号导入</h2>
    <div class="card">
      <p class="muted">老师工号九位数字（区别于学生八位学号）。两列：工号、姓名；第三列填「学工」则同时授学工审核权限。
        支持 <code>.csv</code> 与 <code>.xlsx</code>。导入即授予一级审核（reviewer）角色。</p>
      <input type="file" id="teacher-file" accept=".csv,text/csv,.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet">
      <div class="tiny muted" id="teacher-enc" style="margin-top:4px"></div>
      <label for="teacher-text" style="margin-top:10px">或直接粘贴（含表头也可）</label>
      <textarea id="teacher-text" rows="6" placeholder="工号,姓名,权限&#10;202400002,李老师&#10;202400003,王学工,学工"></textarea>
      <div class="row" style="margin-top:10px">
        <button class="ghost" id="teacher-preview">先看会改什么</button>
        <button id="teacher-import">导入老师</button>
      </div>
      <div id="teacher-result" style="margin-top:12px"></div>
    </div>

    <h2>规则配置</h2>
    ${rulesBlock}

    ${feedbackBlock}
  `, 'admin');
  bindLogout();

  // ── 名册导入：读文件按 UTF-8 试，失败退 GB18030（Excel 存出来的 CSV 常是 GBK）──
  const fileEl = document.getElementById('roster-file');
  const textEl = document.getElementById('roster-text');
  const encEl = document.getElementById('roster-enc');
  let rosterBuffer = null; // xlsx 的 base64，选了文件就带上；清空 textarea 则走粘贴
  if (fileEl) {
    fileEl.addEventListener('change', async () => {
      const f = fileEl.files?.[0];
      if (!f) { rosterBuffer = null; return; }
      try {
        const r = await readTableFile(f);
        rosterBuffer = r.bufferBase64;
        if (r.kind === 'xlsx') {
          textEl.value = '';
          if (encEl) encEl.textContent = `已读入 ${r.label}，将交给系统解析。`;
        } else {
          textEl.value = r.text;
          if (encEl) encEl.textContent = `已读入 ${r.label}，${r.text.split('\n').filter((l) => l.trim()).length} 行。`;
        }
      } catch (err) {
        rosterBuffer = null;
        if (encEl) encEl.textContent = err.message;
      }
    });
  }

  const showRoster = (r) => {
    const box = document.getElementById('roster-result');
    if (!box) return;
    if (r.errors?.length) {
      box.innerHTML = `
        <div class="notice error">有 ${r.errors.length} 行不合格，整份没有导入。改完再导。</div>
        <table><thead><tr><th>行号</th><th>学号</th><th>原因</th></tr></thead>
          <tbody>${r.errors.map((e) => `<tr><td>${e.line}</td><td>${esc(e.studentNo || '—')}</td><td>${esc(e.reason)}</td></tr>`).join('')}</tbody></table>`;
      return;
    }
    const rows = (r.dryRun ? [...(r.previewCreated ?? []), ...(r.previewUpdated ?? [])] : []);
    box.innerHTML = `
      <div class="notice">${r.dryRun ? '预览（还没有写库）' : '导入完成'}：新增 ${r.created} 人，更新 ${r.updated} 人，无变化 ${r.unchanged} 人。</div>
      ${r.initialPassword ? `
        <div class="card">
          <div>新账号的统一初始密码（只显示这一次，请立即记下再分发）：</div>
          <div style="font-size:20px;margin:6px 0"><code>${esc(r.initialPassword)}</code></div>
          <div class="tiny muted">已有账号的密码没有改动；这份密码不写入任何页面，刷新就看不到了。</div>
        </div>` : ''}
      ${rows.length ? `
        <table><thead><tr><th>姓名</th><th>学号</th><th>班级</th><th>性别</th><th>年级</th></tr></thead>
          <tbody>${rows.map((x) => `<tr><td>${esc(x.name)}</td><td>${esc(x.studentNo)}</td><td>${esc(x.className)}</td><td>${esc(x.gender ?? '—')}</td><td>${esc(x.grade ?? '—')}</td></tr>`).join('')}</tbody></table>
        ${rows.length >= 50 ? '<p class="tiny muted">只列出前 50 行。</p>' : ''}` : ''}`;
  };

  const post = async (dryRun) => {
    const text = textEl?.value ?? '';
    const bufferBase64 = rosterBuffer ?? null;
    if (!bufferBase64 && !text.trim()) { await renderAdmin('先把内容贴进来或选一个文件。', true); return; }
    try {
      const includeGrade = document.getElementById('roster-include-grade').checked;
      const includeGender = document.getElementById('roster-include-gender').checked;
      const r = await api('/api/admin/roster/import', { method: 'POST', body: { text: text || null, bufferBase64, dryRun, includeGrade, includeGender } });
      if (r.imported) await renderAdmin(`名册已导入：新增 ${r.created} 人，更新 ${r.updated} 人。${r.initialPassword ? `新账号初始密码 ${r.initialPassword}（只显示这一次）` : ''}`);
      else showRoster(r);
    } catch (err) {
      await renderAdmin(err.message, true);
    }
  };

  const pvBtn = document.getElementById('roster-preview');
  if (pvBtn) pvBtn.addEventListener('click', () => post(true));

  const imBtn = document.getElementById('roster-import');
  if (imBtn) imBtn.addEventListener('click', () => armConfirm(imBtn, '再点一次导入', () => post(false)));

  // ── 老师账号导入：工号九位，管理员通道 ──
  const teacherFileEl = document.getElementById('teacher-file');
  const teacherTextEl = document.getElementById('teacher-text');
  const teacherEncEl = document.getElementById('teacher-enc');
  const teacherBox = document.getElementById('teacher-result');
  let teacherBuffer = null;

  if (teacherFileEl) {
    teacherFileEl.addEventListener('change', async () => {
      const f = teacherFileEl.files?.[0];
      if (!f) { teacherBuffer = null; return; }
      try {
        const r = await readTableFile(f);
        teacherBuffer = r.bufferBase64;
        if (r.kind === 'xlsx') {
          teacherTextEl.value = '';
          if (teacherEncEl) teacherEncEl.textContent = `已读入 ${r.label}，将交给系统解析。`;
        } else {
          teacherTextEl.value = r.text;
          if (teacherEncEl) teacherEncEl.textContent = `已读入 ${r.label}，${r.text.split('\n').filter((l) => l.trim()).length} 行。`;
        }
      } catch (err) {
        teacherBuffer = null;
        if (teacherEncEl) teacherEncEl.textContent = err.message;
      }
    });
  }

  const showTeacher = (r) => {
    if (!teacherBox) return;
    if (r.errors?.length) {
      teacherBox.innerHTML = `
        <div class="notice error">有 ${r.errors.length} 行不合格，整份没有导入。改完再导。</div>
        <table><thead><tr><th>行号</th><th>工号</th><th>原因</th></tr></thead>
          <tbody>${r.errors.map((e) => `<tr><td>${e.line}</td><td>${esc(e.no || '—')}</td><td>${esc(e.reason)}</td></tr>`).join('')}</tbody></table>`;
      return;
    }
    teacherBox.innerHTML = `
      <div class="notice">${r.dryRun ? '预览（还没有写库）' : '导入完成'}：新增 ${r.created} 人，更新 ${r.updated} 人。</div>
      ${r.initialPassword ? `
        <div class="card">
          <div>新老师账号的统一初始密码（只显示这一次，请立即记下再分发）：</div>
          <div style="font-size:20px;margin:6px 0"><code>${esc(r.initialPassword)}</code></div>
          <div class="tiny muted">已有账号的密码没有改动；这份密码不写入任何页面，刷新就看不到了。</div>
        </div>` : ''}`;
  };

  const postTeacher = async (dryRun) => {
    const text = teacherTextEl?.value ?? '';
    const bufferBase64 = teacherBuffer ?? null;
    if (!bufferBase64 && !text.trim()) { await renderAdmin('先把老师名单贴进来或选一个文件。', true); return; }
    try {
      const r = await api('/api/admin/teachers/import', { method: 'POST', body: { text: text || null, bufferBase64, dryRun } });
      if (r.imported) await renderAdmin(`老师已导入：新增 ${r.created} 人，更新 ${r.updated} 人。${r.initialPassword ? `新账号初始密码 ${r.initialPassword}（只显示这一次）` : ''}`);
      else showTeacher(r);
    } catch (err) {
      await renderAdmin(err.message, true);
    }
  };

  const tPvBtn = document.getElementById('teacher-preview');
  if (tPvBtn) tPvBtn.addEventListener('click', () => postTeacher(true));
  const tImBtn = document.getElementById('teacher-import');
  if (tImBtn) tImBtn.addEventListener('click', () => armConfirm(tImBtn, '再点一次导入', () => postTeacher(false)));

  // ── 规则配置：按类型取值，改完整页重画（值变了别处也要跟着更新） ──
  // 保存前保留二次确认：第一次点只改成确认文案，再点一次才真正提交。
  app.querySelectorAll('[data-rule-save]').forEach((btn) => btn.addEventListener('click', () => {
    const key = btn.dataset.ruleSave;
    const rule = rules.find((r) => r.key === key);
    armConfirm(btn, '再点一次确认保存', async () => {
      const el = app.querySelector(`[data-rule-input="${key}"]`);
      if (!el) return;
      let value = el.value;
      if (rule?.type === 'boolean') value = value === 'true';
      else if (value === '') value = null;  // 清空 = 回到「未设定」，不是空字符串
      try {
        const r = await api('/api/admin/rules/update', { method: 'POST', body: { key, value } });
        await renderAdmin(`已保存：${rule?.label ?? key} = ${r.valueText}。`);
      } catch (err) {
        await renderAdmin(err.message, true);
      }
    });
  }));

  app.querySelectorAll('[data-rule-reset]').forEach((btn) => btn.addEventListener('click', () => {
    armConfirm(btn, '再点一次恢复默认', async () => {
      try {
        await api('/api/admin/rules/reset', { method: 'POST', body: { key: btn.dataset.ruleReset } });
        await renderAdmin('已恢复默认值。');
      } catch (err) {
        await renderAdmin(err.message, true);
      }
    });
  }));
}

// ── 管理员：审核一份异常申报 ────────────────────────────────────────────
async function renderAdminReport(id, message = '', isError = false) {
  // 学工（office 且非 admin）从「待我审核」点进来，返回要回到那里；管理员回管理台。
  const isAdminUser = isAdmin(state.user);
  const back = isAdminUser ? backLink('#/admin', '管理台') : backLink('#/reviews', '待我审核');
  const active = isAdminUser ? 'admin' : 'reviews';
  let item;
  try {
    ({ item } = await api(`/api/reports/${id}`));
  } catch (err) {
    app.innerHTML = layout(`
      ${back}
      <div class="notice error">${esc(err.message)}</div>`, active);
    bindLogout();
    return;
  }

  const pending = item.status === 'pending' || item.status === 'needs_info';
  const actions = pending && state.user.roles.includes('office') ? `
    <input id="decide-note" maxlength="250" placeholder="驳回须填写理由（最多250字）" style="min-width:240px">
    <button data-decide="accept">通过</button>
    <button class="ghost" data-decide="reject">驳回</button>` : '';

  app.innerHTML = layout(`
    ${notice(message, isError ? 'error' : '')}
    ${back}
    <h1>${esc(item.typeText)}</h1>
    ${reportCard(item, { showActivity: true, actions })}
    ${pending ? `<div class="notice">通过后一小时，这张单子上的图片会自动删除；单子、文字说明、图片张数与哈希保留。</div>`
    : `<div class="notice">${esc(item.statusText)}${item.reviewedAt ? ` · ${shortTime(item.reviewedAt)}` : ''}</div>`}
  `, active);
  bindLogout();
  if (!pending || !state.user.roles.includes('office')) return;

  app.querySelectorAll('[data-decide]').forEach((btn) => {
    btn.addEventListener('click', () => armConfirm(btn, btn.dataset.decide === 'accept' ? '再点一次通过' : '再点一次驳回', async () => {
      const note = document.getElementById('decide-note')?.value.trim() ?? '';
      if (btn.dataset.decide === 'reject' && !note) {
        await renderAdminReport(id, '驳回必须写理由，负责人要看到原因。', true);
        return;
      }
      try {
        const r = await api(`/api/admin/reports/${id}/decision`, {
          method: 'POST',
          body: { action: btn.dataset.decide, note: note || null, expectedVersion: item.version }
        });
        await renderAdminReport(id, r.status === 'accepted'
          ? `已认可。图片将在 ${r.deleteAfter ? shortTime(r.deleteAfter) : '一小时后'} 自动删除。`
          : '已驳回。负责人可以在补正后重新提交。');
      } catch (err) {
        await renderAdminReport(id, err.message, true);
      }
    }));
  });
}

// ── 学生：与我有关的异常申报 ────────────────────────────────────────────
async function renderMyReports(message = '', isError = false) {
  let items = [];
  let loadError = '';
  try { ({ items } = await api('/api/my/reports')); }
  catch (err) { loadError = err.message || '相关申报暂时无法加载'; }
  app.innerHTML = layout(`
    ${notice(message, isError ? 'error' : '')}
    <h1>与我有关的异常申报</h1>
    <p class="muted">负责人在活动里提交的、涉及你的申报。学工核实前不影响你的劳动时；核实后按结论处理。
      图片在审核通过一小时后自动删除，文字说明会保留。</p>
    ${loadError ? `<div class="notice error">页面没能加载相关申报：${esc(loadError)}，请刷新后重试。</div>`
      : items.length ? items.map((r) => reportCard(r, { showActivity: true })).join('')
    : '<div class="empty">目前没有与你有关的申报。</div>'}`, 'reports');
  bindLogout();
}

// ── 账号 ────────────────────────────────────────────────────────────────
async function renderAccount(message = '', isError = false) {
  const u = state.user;
  const staff = isTeachingStaff(u) || isAdmin(u);

  let contact = { email: null, wechat: null, office: null, note: null, public: true };
  if (staff) {
    try { ({ contact } = await api('/api/me/contact')); } catch { /* 读不到就留空 */ }
  }

  app.innerHTML = layout(`
    ${notice(message, isError ? 'error' : '')}
    <h1>账号</h1>
    <div class="card">
      <div>${esc(u.name)}</div>
      <div class="muted">学号 ${esc(u.studentNo ?? '—')}${u.className ? ` · ${esc(u.className)}` : ''}</div>
    </div>

    ${staff ? `
      <h2>我的联系与沟通时间</h2>
      <form id="contact" class="card">
        <label for="ce">工作邮箱（选填）</label>
        <input id="ce" type="email" maxlength="120" value="${esc(contact.email ?? '')}" placeholder="name@gbu.edu.cn">
        <label for="cw">企业微信（选填）</label>
        <input id="cw" maxlength="60" value="${esc(contact.wechat ?? '')}">
        <label for="co">办公室（选填）</label>
        <input id="co" maxlength="120" value="${esc(contact.office ?? '')}" placeholder="例如：A 栋 203"> 
        <label for="cn">沟通时间（选填）</label>
        <input id="cn" maxlength="120" value="${esc(contact.note ?? '')}" placeholder="例如：工作日 14:00–17:00 回复">
        <div class="hint">学生在申请页与申请详情看到他所属审核人的这些信息。不用私人手机号。</div>
        <label class="check">
          <input id="cpub" type="checkbox" ${contact.public ? 'checked' : ''}>
          <span>向学生展示我的联系方式</span>
        </label>
        <div class="hint">不勾选时学生看到「未提供」，需通过管理员转达。</div>
        <div style="margin-top:14px"><button type="submit">保存联系方式</button></div>
      </form>` : ''}

    <h2>修改密码</h2>
    <form id="chpw" class="card">
      <label for="op">原密码</label>
      <input id="op" type="password" autocomplete="current-password" required>
      <label for="np">新密码</label>
      <input id="np" type="password" autocomplete="new-password" required>
      <div class="hint">至少 8 位，不能是纯数字。修改后需要重新登录。</div>
      <div style="margin-top:14px"><button type="submit">保存</button></div>
    </form>`, 'password');

  bindLogout();

  const cf = document.getElementById('contact');
  if (cf) {
    cf.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/api/me/contact', {
          method: 'PUT',
          body: {
            email: document.getElementById('ce').value.trim(),
            wechat: document.getElementById('cw').value.trim(),
            office: document.getElementById('co').value.trim(),
            note: document.getElementById('cn').value.trim(),
            public: document.getElementById('cpub').checked
          }
        });
        await renderAccount('联系方式已保存，学生那边立即生效。');
      } catch (err) {
        await renderAccount(err.message, true);
      }
    });
  }

  document.getElementById('chpw').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/me/password', {
        method: 'POST',
        body: {
          oldPassword: document.getElementById('op').value,
          newPassword: document.getElementById('np').value
        }
      });
      state.user = null;
      renderLogin('密码已修改，请重新登录。');
    } catch (err) {
      renderAccount(err.message, true);
    }
  });
}

// ── 劳动时记录导出（独立于劳动时审核） ────────────────────────────────
async function renderExport(message = '', isError = false) {
  const [{ detail, summary }, { items: grades }, options] = await Promise.all([
    api('/api/admin/export/columns'), api('/api/admin/grades'), api('/api/admin/export/options')
  ]);
  const cols = (kind) => (kind === 'detail' ? detail : summary);
  const checks = (kind) => cols(kind).map((c, i) => `<label class="check"><input type="checkbox" name="export-column" value="${esc(c.key)}" ${i < (kind === 'detail' ? 9 : 8) ? 'checked' : ''} style="width:auto"> ${esc(c.label)}</label>`).join('');
  app.innerHTML = layout(`
    ${notice(message, isError ? 'error' : '')}
    <h1>劳动时记录导出</h1>
    <p class="muted">本页面只导出已经正式记录的劳动时，与“活动结束后劳动时审核”分开。可按条件筛选并自行选择导出信息。</p>
    <form id="export-form" class="card">
      <div class="row"><label>导出类型<select id="export-kind"><option value="summary">汇总（每人一行）</option><option value="detail">明细（每条记录一行）</option></select></label>
      <label>文件格式<select id="export-format"><option value="csv">CSV</option><option value="xlsx">XLSX（汇总+明细）</option></select></label></div>
      <div class="row"><label>学年（选填）<select id="export-year"><option value="">不限</option>${(options.years ?? []).map(y => `<option value="${esc(y)}">${esc(y)}</option>`).join('')}</select></label>
      <label>年级（选填）<select id="export-grade"><option value="">不限</option>${grades.map(g => `<option value="${esc(g)}">${esc(g)}</option>`).join('')}</select></label>
      <label>班级（选填）<input id="export-class" placeholder="不限"></label></div>
      <label>活动类型（选填）<select id="export-activity-type"><option value="">不限</option>${(options.activityTypes ?? []).map(t => `<option value="${esc(t.code)}">${esc(t.name)}</option>`).join('')}</select></label>
      <h2>导出信息</h2><div id="export-columns">${checks('summary')}
</div>
      <div class="row" style="margin-top:16px"><button type="submit">生成下载链接</button><a id="export-download" class="button ghost" hidden download>下载</a></div>
      <div id="export-hint" class="tiny muted"></div>
    </form>`, 'export');
  bindLogout();
  const kind = document.getElementById('export-kind');
  kind.addEventListener('change', () => { document.getElementById('export-columns').innerHTML = checks(kind.value); });
  document.getElementById('export-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const params = new URLSearchParams({
      kind: kind.value, format: document.getElementById('export-format').value,
      year: document.getElementById('export-year').value.trim(), grade: document.getElementById('export-grade').value,
      className: document.getElementById('export-class').value.trim(), activityType: document.getElementById('export-activity-type').value
    });
    const selected = [...document.querySelectorAll('[name="export-column"]:checked')].map(x => x.value);
    if (selected.length) params.set('columns', selected.join(','));
    const link = document.getElementById('export-download');
    link.href = `/api/admin/export?${params}`; link.hidden = false; link.textContent = '下载导出文件';
    document.getElementById('export-hint').textContent = '筛选和列选择已应用；点击右侧链接下载。';
  });
}

async function render() {
  if (state.loading) return;
  // 站内跳转前把未保存的表单写回，避免「点一下别的页面就没了」
  if (state.flushDraft) {
    try { state.flushDraft(); } catch { /* 忽略 */ }
    state.flushDraft = null;
  }
  if (!state.user) { renderLogin(); return; }
  if (state.user.mustChangePassword) { renderForcePassword(); return; }

  // 每次换页顺手刷一次未读数：不做的话，刚接受完调剂拿到的新消息
  // 要等整页刷新才出现红点，看上去像「没通知我」。
  await refreshUnread();

  let hash = location.hash.replace(/^#/, '') || homeHash(state.user);
  let parts = hash.split('/').filter(Boolean);

  // 身份不匹配的地址一律回首页。这一步是补上次那个「审核员进学生页」的漏洞：
  // 藏导航链接只能挡住点击，挡不住地址栏和浏览器后退。
  if (!routeAllowed(parts, state.user)) {
    hash = homeHash(state.user);
    parts = hash.replace(/^\//, '').split('/').filter(Boolean);
    location.replace(`#${hash}`);
  }

  try {
    if (parts[0] === 'export') await renderExport();
    else if (parts[0] === 'hours-import') await renderHoursImport();
    else if (parts[0] === 'admin' && parts[1] === 'reports' && parts[2]) await renderAdminReport(Number(parts[2]));
    else if (parts[0] === 'report' && parts[1]) await renderAdminReport(Number(parts[1]));
    else if (parts[0] === 'admin' && parts[1] === 'users') await renderAdminUsers(parts[2] ?? 'all');
    else if (parts[0] === 'admin') await renderAdmin();
    else if (parts[0] === 'reviews' && parts[1]) await renderApplicationDetail(Number(parts[1]));
    else if (parts[0] === 'reviews') await renderReviews();
    else if (parts[0] === 'activities' && parts[1]) await renderActivityDetail(Number(parts[1]));
    else if (parts[0] === 'activities') await renderActivities();
    else if (parts[0] === 'apply') await renderApplyForm();
    else if (parts[0] === 'my' && parts[1] === 'applications' && parts[2] && parts[3] === 'revision') await renderRevisionForm(Number(parts[2]));
    else if (parts[0] === 'my' && parts[1] === 'applications' && parts[2] && parts[3] === 'edit') await renderResubmitForm(Number(parts[2]));
    else if (parts[0] === 'my' && parts[1] === 'applications' && parts[2]) await renderApplicationDetail(Number(parts[2]));
    else if (parts[0] === 'my' && parts[1] === 'applications') await renderMyApplications();
    else if (parts[0] === 'my' && parts[1] === 'enrollments' && parts[2]) await renderMyEnrollmentDetail(Number(parts[2]));
    else if (parts[0] === 'my' && parts[1] === 'enrollments') await renderMyEnrollments();
    else if (parts[0] === 'my' && parts[1] === 'messages') await renderMessages('', false, parts[2] === 'unread');
    else if (parts[0] === 'my' && parts[1] === 'reports') await renderMyReports();
    else if (parts[0] === 'my' && parts[1] === 'hours') await renderMyHours();
    else if (parts[0] === 'checkin') await renderCheckin(parts[1] ? Number(parts[1]) : null, parts[2] ?? null, parts[3] ?? null);
    else if (parts[0] === 'manage' && parts[1] && parts[2] === 'checkin-qr') await renderManageCheckinQr(Number(parts[1]));
    else if (parts[0] === 'manage' && parts[1]) await renderManageDetail(Number(parts[1]), '', false, parts[2] === 'detail');
    else if (parts[0] === 'manage') await renderManageList();
    else if (parts[0] === 'password') await renderAccount();
    else await renderActivities();
  } catch (err) {
    if (err.status === 401) {
      state.user = null;
      renderLogin('登录已过期，请重新登录。');
      return;
    }
    app.innerHTML = layout(`
      <div class="notice error">页面没能加载：${esc(err.message)}</div>
      <p class="tiny muted">先刷新一次；仍然这样，把这句话原样告诉管理员——它说明前端与后台版本对不上，或接口少返回了字段。</p>`, '');
    bindLogout();
  }
}

async function boot() {
  try {
    const r = await api('/api/me');
    state.user = r.user;
    state.unread = Number(r.unread) || 0;
  } catch {
    state.user = null;
  }
  state.loading = false;
  window.addEventListener('hashchange', render);
  document.addEventListener('click', (event) => {
    const close = event.target.closest('.system-popup-close');
    if (close) close.closest('.system-popup')?.remove();
  });
  render();
}

boot();
