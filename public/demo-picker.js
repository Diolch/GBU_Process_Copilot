// ⚠ 内测补丁：选择账号登录页（演示用，正式版整体删除）
//
// 由 public/app.js 的 renderLogin 首行钩子调用：
//   window.__demoAccountPicker.render(app, message, renderLogin)
// 返回 true 表示补丁已接管登录页；返回 false 表示继续走原有的学号 + 密码表单。
// 服务端接口未启用（404 NOT_FOUND）时自动退回原登录页，因此本文件单独存在不会改变正式版行为。
// 登录成功后整页重载，由原启动流程读取 /api/me 并进入对应角色首页（不复制原前端的身份逻辑）。

(() => {
  'use strict';

  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));

  let mode = 'choose'; // choose | password
  let justSwitchedToPassword = false;
  let disabled = false; // 服务端未启用：彻底退回原登录页
  let data = null; // 账号分组数据
  let loading = false;
  let loadingError = '';
  let loadVersion = 0;
  let submitting = false;
  let cssInjected = false;
  let pollTimer = null; // 登录页停留期间每 2 秒刷新一次设备数
  let polling = false;
  const POLL_MS = 2000;
  let ctx = { app: null, message: '', originalRender: null };

  const deviceText = (n) => `${Math.max(0, Number(n) || 0)} 台设备`;

  function stopPolling() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  }

  function startPolling() {
    if (pollTimer) return;
    pollTimer = setInterval(refreshCounts, POLL_MS);
  }

  async function refreshCounts() {
    if (polling || submitting || disabled || mode !== 'choose' || !data || document.hidden) return;
    polling = true;
    try {
      const res = await fetch('/api/auth/picker/accounts', { headers: { Accept: 'application/json' } });
      const payload = await res.json().catch(() => ({}));
      if (res.status === 404 && payload.code === 'NOT_FOUND') { stopPolling(); return; }
      if (!res.ok || !payload.ok || !Array.isArray(payload.groups)) return;
      data = payload;
      paintDeviceCounts();
    } catch { /* 网络抖动：等下一轮轮询再试，不清空页面 */ } finally {
      polling = false;
    }
  }

  /** 只改数字，不重绘整页：避免按钮状态/焦点/动画被打断。 */
  function paintDeviceCounts() {
    const total = Math.max(0, Number(data?.totalDevices) || 0);
    const totalEl = document.getElementById('picker-total-devices');
    if (totalEl && totalEl.textContent !== String(total)) totalEl.textContent = String(total);
    const counts = new Map();
    for (const g of data?.groups ?? []) for (const a of g.accounts ?? []) counts.set(Number(a.id), Number(a.devices) || 0);
    for (const el of document.querySelectorAll('.picker-account-devices')) {
      const n = counts.get(Number(el.dataset.deviceFor));
      if (n === undefined) continue;
      const text = deviceText(n);
      if (el.textContent !== text) el.textContent = text;
      el.classList.toggle('on', n > 0);
    }
  }

  function ensureCss() {
    if (cssInjected) return;
    if (document.querySelector('link[data-demo-picker]')) { cssInjected = true; return; }
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/demo-picker.css';
    link.setAttribute('data-demo-picker', '1');
    (document.head || document.body)?.appendChild(link);
    cssInjected = true;
  }

  function render(app, message, originalRender) {
    ctx = { app, message: typeof message === 'string' ? message : '', originalRender };
    if (disabled || mode === 'password') {
      stopPolling();
      if (!disabled) {
        // 处于学号密码页且「无提示地」回到登录页（例如退出登录）：回到选择账号页。
        // 点了页底「用学号与密码登录」的那一次由 justSwitchedToPassword 放行；
        // 带错误提示的重绘（如密码填错、登录过期）留在原表单显示提示。
        if (mode === 'password' && !justSwitchedToPassword && !ctx.message) {
          mode = 'choose';
          if (data) { paint(); return true; }
        }
        queueMicrotask(() => decoratePasswordForm(app));
      }
      justSwitchedToPassword = false;
      return false;
    }
    ensureCss();
    if (data) {
      paint();
      return true;
    }
    if (!loading) {
      loading = true;
      loadingError = '';
      const version = ++loadVersion;
      loadAccounts(version);
    }
    paint();
    return true;
  }

  async function loadAccounts(version) {
    try {
      const res = await fetch('/api/auth/picker/accounts', { headers: { Accept: 'application/json' } });
      const payload = await res.json().catch(() => ({}));
      if (res.status === 404 && payload.code === 'NOT_FOUND') {
        // 补丁未启用：交还给原学号密码登录页
        loading = false;
        disabled = true;
        mode = 'password';
        stopPolling();
        if (version === loadVersion && ctx.originalRender) ctx.originalRender(ctx.message);
        return;
      }
      if (!res.ok || !payload.ok) throw new Error(payload.message || '账号列表加载失败，请重试');
      data = payload;
      loadingError = '';
    } catch (err) {
      loadingError = err?.message || '账号列表加载失败，请重试';
    } finally {
      loading = false;
    }
    if (version === loadVersion && mode === 'choose' && !disabled) paint();
  }

  function paint() {
    const { app, message } = ctx;
    if (!app) return;
    const noticeHtml = message ? `<div class="notice error">${esc(message)}</div>` : '';

    if (!data) {
      app.innerHTML = `
        <div class="login-box picker-box"><div class="card">
          <div class="picker-kicker"><span class="badge warn">内测版本 · 演示入口</span></div>
          <h1>选择账号登录</h1>
          <p class="muted picker-sub">点击账号即可直接登录，无需输入密码。</p>
          ${noticeHtml}
          ${loading
            ? '<p class="muted picker-state">正在加载账号…</p>'
            : `<div class="notice error">${esc(loadingError || '账号列表加载失败')}</div>
               <div class="picker-state"><button type="button" class="ghost" id="picker-retry">重新加载</button></div>`}
        </div></div>`;
      const retry = document.getElementById('picker-retry');
      if (retry) retry.addEventListener('click', () => {
        if (loading) return;
        loading = true;
        loadingError = '';
        const version = ++loadVersion;
        paint();
        loadAccounts(version);
      });
      return;
    }

    const groupsHtml = data.groups.map((g) => `
      <section class="picker-group" aria-label="${esc(g.title)}">
        <h2 class="picker-group-title">
          ${esc(g.title)}
          <span class="picker-count">${g.accounts.length} 个账号</span>
          <span class="picker-caption">${esc(g.caption || '')}</span>
        </h2>
        <div class="picker-accounts">
          ${g.accounts.map((a) => {
            const n = Math.max(0, Number(a.devices) || 0);
            return `
            <button type="button" class="picker-account" data-account-id="${Number(a.id)}">
              <span class="picker-account-main">
                <span class="picker-account-name">${esc(a.name)}</span>
                <span class="picker-account-no">${esc(a.studentNo)}</span>
                <span class="picker-account-devices${n > 0 ? ' on' : ''}" data-device-for="${Number(a.id)}">${deviceText(n)}</span>
              </span>
              <span class="picker-account-tags">${a.roleTags.map((t) => `<span class="badge tiny">${esc(t)}</span>`).join('')}</span>
            </button>`;
          }).join('')}
        </div>
      </section>`).join('');

    app.innerHTML = `
      <div class="login-box picker-box"><div class="card">
        <div class="picker-kicker"><span class="badge warn">内测版本 · 演示入口</span></div>
        <h1>选择账号登录</h1>
        <p class="muted picker-sub">点击账号即可直接登录，无需输入密码。共 ${Number(data.total) || 0} 个账号 · 当前已登录 <strong id="picker-total-devices" aria-live="polite">${Math.max(0, Number(data.totalDevices) || 0)}</strong> 台设备；本入口仅用于内测展示，正式版会移除。</p>
        ${noticeHtml}
        <div id="picker-error" role="alert"></div>
        ${groupsHtml}
        <div class="picker-foot">
          <span class="tiny muted">展示用测试账号，进错身份时点右上角「退出」重选即可。</span>
          <a href="#" id="picker-password-link">用学号与密码登录</a>
        </div>
      </div></div>`;

    for (const btn of app.querySelectorAll('.picker-account')) {
      btn.addEventListener('click', () => loginAs(Number(btn.dataset.accountId), btn));
    }
    const link = document.getElementById('picker-password-link');
    if (link) link.addEventListener('click', (e) => {
      e.preventDefault();
      if (submitting) return;
      mode = 'password';
      stopPolling();
      justSwitchedToPassword = true;
      ctx = { ...ctx, message: '' };
      ctx.originalRender('');
    });
    paintDeviceCounts();
    startPolling();
  }

  async function loginAs(userId, btn) {
    if (submitting || !Number.isInteger(userId) || userId <= 0) return;
    submitting = true;
    for (const b of document.querySelectorAll('.picker-account')) b.disabled = true;
    if (btn) btn.classList.add('busy');
    const errorBox = document.getElementById('picker-error');
    if (errorBox) errorBox.innerHTML = '';
    try {
      const res = await fetch('/api/auth/picker/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId })
      });
      const payload = await res.json().catch(() => ({}));
      if (res.status === 404 && payload.code === 'NOT_FOUND') {
        disabled = true;
        mode = 'password';
        submitting = false;
        stopPolling();
        ctx.originalRender(ctx.message);
        return;
      }
      if (!res.ok || !payload.ok) throw new Error(payload.message || '登录失败，请重试');
      // 登录成功：整页重载，交给原启动流程读取身份并进入对应首页。
      // 保留地址里的 #/checkin/... 扫码签到路由。
      location.reload();
    } catch (err) {
      submitting = false;
      for (const b of document.querySelectorAll('.picker-account')) b.disabled = false;
      if (btn) btn.classList.remove('busy');
      const box = document.getElementById('picker-error');
      if (box) box.innerHTML = `<div class="notice error">${esc(err?.message || '登录失败，请重试')}</div>`;
    }
  }

  function decoratePasswordForm(app) {
    if (disabled || mode !== 'password' || !app) return;
    const card = app.querySelector('.login-box .card');
    if (!card || card.querySelector('#picker-back-link')) return;
    const p = document.createElement('p');
    p.className = 'tiny picker-back';
    p.innerHTML = '<a href="#" id="picker-back-link">← 返回选择账号登录</a>';
    card.appendChild(p);
    const back = p.querySelector('#picker-back-link');
    if (back) back.addEventListener('click', (e) => {
      e.preventDefault();
      mode = 'choose';
      ctx = { ...ctx, message: '' };
      if (data) paint();
      else { loading = false; loadingError = ''; render(ctx.app, '', ctx.originalRender); }
    });
  }

  // 从后台切回页面时立即刷新一次设备数（隐藏期间不请求，省流量也避免无谓唤醒）
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && mode === 'choose' && data && !disabled) refreshCounts();
  });

  window.__demoAccountPicker = { render };
})();
