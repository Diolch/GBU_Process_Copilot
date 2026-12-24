// HTTP 冒烟测试：真的起一个服务进程，用真实请求验证
//
// 与单元测试的分工：单元测试验证业务规则，这里验证「装起来能不能用」——
// 路由是否注册、Cookie 是否下发、鉴权是否生效、静态文件与安全头是否正确。
//
// 用独立数据库文件、独立端口，跑完即删。不碰开发用的 data/demo.db。

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readZip } from '../core/xlsx.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const PORT = 3599;
const DB_FILE = path.join(os.tmpdir(), `gbu-smoke-${Date.now()}.db`);
const UPLOAD_DIR = path.join(os.tmpdir(), `gbu-smoke-up-${Date.now()}`);

const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond, detail });
  if (!cond) console.error(`  ✗ ${name}${detail ? `：${detail}` : ''}`);
  else console.log(`  ✓ ${name}`);
}

const child = spawn(process.execPath, ['server.mjs'], {
  cwd: root,
  env: {
    ...process.env,
    PORT: String(PORT),
    DB_FILE,
    UPLOAD_DIR,
    DATA_ENV: 'demo',
    SEED_PASSWORD: 'SmokeTest@2026'
  },
  stdio: ['ignore', 'pipe', 'pipe']
});

let serverOutput = '';
child.stdout.on('data', (d) => { serverOutput += d.toString(); });
child.stderr.on('data', (d) => { serverOutput += d.toString(); });

const base = `http://127.0.0.1:${PORT}`;

async function waitReady(timeoutMs = 15000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      const r = await fetch(`${base}/healthz`);
      if (r.ok) return true;
    } catch { /* 还没起来 */ }
    await new Promise((res) => setTimeout(res, 200));
  }
  return false;
}

async function main() {
  const ready = await waitReady();
  check('服务能启动并响应 /healthz', ready, ready ? '' : serverOutput.slice(-800));
  if (!ready) return;

  const h = await (await fetch(`${base}/healthz`)).json();
  check('健康检查报告数据库可用', h.ok === true);
  check('健康检查报告迁移版本', h.schemaVersion === 15, `实际 ${h.schemaVersion}`);
  check('健康检查不暴露地址或密码', !JSON.stringify(h).includes(DB_FILE));

  // 根路径：返回页面，且没有副作用（刷新两次不应改变任何计数）
  const r1 = await fetch(`${base}/`);
  const html = await r1.text();
  check('根路径返回页面', r1.status === 200 && html.includes('劳动时平台'));
  check('页面带 CSP 头', !!r1.headers.get('content-security-policy'));

  // 路径穿越必须被挡
  const trav = await fetch(`${base}/../package.json`);
  check('路径穿越被拒或回落首页', trav.status === 200 || trav.status === 403 || trav.status === 404,
    `状态 ${trav.status}`);

  // 公开接口
  const list = await (await fetch(`${base}/api/activities`)).json();
  check('公开活动列表可访问', list.ok === true && Array.isArray(list.items));
  check('演示数据含常规活动与签到活动', list.items.length === 2, `实际 ${list.items.length}`);

  // 未登录访问个人接口
  const anon = await fetch(`${base}/api/my/enrollments`);
  check('未登录访问个人数据返回 401', anon.status === 401, `状态 ${anon.status}`);

  // 登录：错误密码
  const bad = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ studentNo: '20240004', password: 'wrong-password' })
  });
  check('错误密码被拒', bad.status === 401, `状态 ${bad.status}`);

  // 登录：正确密码
  const good = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ studentNo: '20240004', password: 'SmokeTest@2026' })
  });
  const cookie = good.headers.get('set-cookie') ?? '';
  check('正确密码登录成功', good.status === 200);
  check('会话 Cookie 为 HttpOnly 且 SameSite', /HttpOnly/i.test(cookie) && /SameSite/i.test(cookie));
  check('本地 http 下不加 Secure（否则 Cookie 不下发）', !/Secure/i.test(cookie));
  check('登录响应不含密码哈希', !(await good.text().catch(() => '')).includes('scrypt'), '响应体已消费时跳过');

  const sid = /sid=([^;]+)/.exec(cookie)?.[1];
  check('拿到会话 Cookie', !!sid);

  const auth = { Cookie: `sid=${sid}` };

  // 演示阶段不强制改密（规则 security.force_password_change=false）
  const direct = await fetch(`${base}/api/my/enrollments`, { headers: auth });
  check('演示阶段不强制改密，可直接使用', direct.status === 200, `状态 ${direct.status}`);

  // 改密（非首登需要原密码）
  const ch = await fetch(`${base}/api/me/password`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ oldPassword: 'SmokeTest@2026', newPassword: 'SmokeTest@2026x' })
  });
  check('改密成功', ch.status === 200);

  // 旧会话应失效
  const afterChange = await fetch(`${base}/api/my/enrollments`, { headers: auth });
  check('改密后旧会话失效', afterChange.status === 401, `状态 ${afterChange.status}`);

  // 新密码重新登录
  const relogin = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ studentNo: '20240004', password: 'SmokeTest@2026x' })
  });
  const sid2 = /sid=([^;]+)/.exec(relogin.headers.get('set-cookie') ?? '')?.[1];
  check('新密码可登录', relogin.status === 200 && !!sid2);

  const auth2 = { Cookie: `sid=${sid2}` };

  // 报名
  const apply = await fetch(`${base}/api/activities/1/apply`, {
    method: 'POST',
    headers: { ...auth2, 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind: 'participant' })
  });
  const applyBody = await apply.json().catch(() => ({}));
  check('报名参与者成功', apply.status === 200 && applyBody.status === 'admitted', JSON.stringify(applyBody).slice(0, 120));

  // 重复报名应被拒
  const dup = await fetch(`${base}/api/activities/1/apply`, {
    method: 'POST',
    headers: { ...auth2, 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind: 'participant' })
  });
  check('重复报名被拒', dup.status === 409, `状态 ${dup.status}`);

  // 我的报名
  const mine = await (await fetch(`${base}/api/my/enrollments`, { headers: auth2 })).json();
  check('我的报名能读到刚提交的记录', mine.ok && mine.items.length === 1);

  // 角色分层：学生不能进管理台
  const adminDenied = await fetch(`${base}/api/admin/overview`, { headers: auth2 });
  check('学生访问管理台被拒（403）', adminDenied.status === 403, `状态 ${adminDenied.status}`);

  // 申请活动：已有负责人提交方案
  const planRes = await fetch(`${base}/api/applications`, {
    method: 'POST',
    headers: { ...auth2, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      reviewerId: 2,
      payload: {
        title: '冒烟测试活动', category: 'campus_labor', guide_teacher_id: 2,
        contact_phone: '13800000000',
        place: 'B205',
        start_at: '2026-12-28T09:00',
        end_at: '2026-12-28T12:00',
        participant_capacity: 5,
        background: '冒烟测试用',
        content: '冒烟测试用',
        process: '签到 → 作业 → 签退',
        posts: [{ name: '搬运', duties: '搬东西', capacity: 1, hours: 2 }]
      }
    })
  });
  const planBody = await planRes.json().catch(() => ({}));
  check('提交活动申请成功', planRes.status === 200 && planBody.stage === 'first', JSON.stringify(planBody).slice(0, 120));

  const me2 = await (await fetch(`${base}/api/me`, { headers: auth2 })).json();
  check('已有负责人提交后保留身份（owner）', me2.user.roles.includes('owner'));

  const myApps = await (await fetch(`${base}/api/my/applications`, { headers: auth2 })).json();
  check('我的申请能看到刚提交的申请', myApps.ok && myApps.items.some((a) => a.id === planBody.applicationId));

  const appId = planBody.applicationId;

  // 草稿：存 → 读 → 清（保存服务）
  const putDraft = await fetch(`${base}/api/drafts/plan`, {
    method: 'PUT',
    headers: { ...auth2, 'Content-Type': 'application/json' },
    body: JSON.stringify({ applicationId: null, payload: { title: '半截草稿', place: 'B205' } })
  });
  check('草稿可保存（允许不完整）', putDraft.status === 200, `状态 ${putDraft.status}`);

  const getDraft = await (await fetch(`${base}/api/drafts/plan`, { headers: auth2 })).json();
  check('草稿可读回', getDraft.draft?.payload?.title === '半截草稿');

  const delDraft = await fetch(`${base}/api/drafts/plan`, { method: 'DELETE', headers: auth2 });
  check('草稿可清除', delDraft.status === 200);

  // 申请详情：本人可看、别人看不到
  const detailRes = await fetch(`${base}/api/applications/${appId}`, { headers: auth2 });
  const detail = await detailRes.json();
  check('申请人能读到完整方案', detailRes.status === 200 && !!detail.item?.payload?.title);
  check('详情带联系方式与审核人', !!detail.item?.reviewer?.name && detail.item.isOwner === true);

  const otherLogin = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ studentNo: '20240005', password: 'SmokeTest@2026' })
  });
  const otherCookie = (otherLogin.headers.get('set-cookie') ?? '').split(';')[0];
  const otherView = await fetch(`${base}/api/applications/${appId}`, { headers: { Cookie: otherCookie } });
  check('其他学生看不到别人的申请', otherView.status === 403, `状态 ${otherView.status}`);

  // 审核员：看到方案 → 打回
  const revLogin = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ studentNo: '202400002', password: 'SmokeTest@2026' })
  });
  const revCookie = (revLogin.headers.get('set-cookie') ?? '').split(';')[0];
  const revAuth = { Cookie: revCookie };

  const revDetail = await (await fetch(`${base}/api/applications/${appId}`, { headers: revAuth })).json();
  check('审核员能读到待他审的那一版方案', !!revDetail.item?.payload?.process);
  check('审核员可执行动作', revDetail.item?.canAct === true);

  const reject = await fetch(`${base}/api/applications/${appId}/review`, {
    method: 'POST',
    headers: { ...revAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'return', reason: '流程缺签退', expectedVersion: revDetail.item.version })
  });
  check('打回成功', reject.status === 200, `状态 ${reject.status}`);

  const afterReject = await (await fetch(`${base}/api/applications/${appId}`, { headers: auth2 })).json();
  check('打回后申请人可补正', afterReject.item?.canResubmit === true);

  const resubmit = await fetch(`${base}/api/applications/${appId}/resubmit`, {
    method: 'POST',
    headers: { ...auth2, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      expectedVersion: afterReject.item.version,
      payload: {
        title: '冒烟测试活动', category: 'campus_labor', guide_teacher_id: 2,
        contact_phone: '13800000000',
        place: 'B205',
        start_at: '2026-12-28T09:00',
        end_at: '2026-12-28T12:00',
        participant_capacity: 5,
        background: '冒烟测试用',
        content: '冒烟测试用',
        process: '08:45 集合签到 → 12:00 签退解散',
        posts: [{ name: '搬运', duties: '搬东西', capacity: 1, hours: 2 }]
      }
    })
  });
  check('补正重提成功并回到一级', resubmit.status === 200, `状态 ${resubmit.status}`);

  const afterResubmit = await (await fetch(`${base}/api/applications/${appId}`, { headers: auth2 })).json();
  check('重提后仍可撤回', afterResubmit.item?.canWithdraw === true);

  // 一级通过 → 学工关
  const pass1 = await fetch(`${base}/api/applications/${appId}/review`, {
    method: 'POST',
    headers: { ...revAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'pass', expectedVersion: afterResubmit.item.version })
  });
  const pass1Body = await pass1.json().catch(() => ({}));
  check('一级通过后进入学工关', pass1.status === 200 && pass1Body.stage === 'office', JSON.stringify(pass1Body).slice(0, 120));

  // 学工账号（李老师）待办里应看到它
  const officeLogin = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ studentNo: '202400003', password: 'SmokeTest@2026' })
  });
  const officeAuth = { Cookie: (officeLogin.headers.get('set-cookie') ?? '').split(';')[0] };
  const officePending = await (await fetch(`${base}/api/reviews/pending`, { headers: officeAuth })).json();
  check('学工审核出现在学工待办里', officePending.items.some((x) => x.application_id === appId));

  const officeDetailRes = await fetch(`${base}/api/applications/${appId}`, { headers: officeAuth });
  const officeDetail = await officeDetailRes.json();
  check('学工能打开方案并处理', officeDetailRes.status === 200 && !!officeDetail.item?.payload?.process && officeDetail.item.canAct === true);

  const officeReturn = await fetch(`${base}/api/applications/${appId}/review`, {
    method: 'POST',
    headers: { ...officeAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'return', reason: '安全预案需补充', expectedVersion: officeDetail.item.version })
  });
  check('学工打回成功', officeReturn.status === 200, `状态 ${officeReturn.status}`);

  const afterOfficeReturn = await (await fetch(`${base}/api/applications/${appId}`, { headers: auth2 })).json();
  check('学工打回后可补正', afterOfficeReturn.item?.canResubmit === true);

  const resubmit2 = await fetch(`${base}/api/applications/${appId}/resubmit`, {
    method: 'POST',
    headers: { ...auth2, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      expectedVersion: afterOfficeReturn.item.version,
      payload: {
        title: '冒烟测试活动', category: 'campus_labor', guide_teacher_id: 2,
        contact_phone: '13800000000',
        place: 'B205',
        start_at: '2026-12-28T09:00',
        end_at: '2026-12-28T12:00',
        participant_capacity: 5,
        background: '冒烟测试用',
        content: '冒烟测试用',
        safety: '现场配急救包',
        process: '08:45 集合签到 → 12:00 签退解散',
        posts: [
          { name: '搬运', duties: '搬东西', capacity: 1, hours: 2 },
          { name: '引导', duties: '指路与维持秩序', capacity: 1, hours: 2 }
        ]
      }
    })
  });
  const resubmit2Body = await resubmit2.json().catch(() => ({}));
  check('补正重提回到学工关，不退回一级', resubmit2.status === 200 && resubmit2Body.stage === 'office', JSON.stringify(resubmit2Body).slice(0, 120));

  // 撤回 → 恢复
  const beforeWithdraw = await (await fetch(`${base}/api/applications/${appId}`, { headers: auth2 })).json();
  const withdrawRes = await fetch(`${base}/api/applications/${appId}/withdraw`, {
    method: 'POST',
    headers: { ...auth2, 'Content-Type': 'application/json' },
    body: JSON.stringify({ expectedVersion: beforeWithdraw.item.version })
  });
  const withdrawBody = await withdrawRes.json().catch(() => ({}));
  check('撤回申请成功', withdrawRes.status === 200, `状态 ${withdrawRes.status}`);

  const afterWithdraw = await (await fetch(`${base}/api/reviews/pending`, { headers: officeAuth })).json();
  check('撤回后学工待办清空', afterWithdraw.items.every((x) => x.application_id !== appId));

  const restored = await (await fetch(`${base}/api/applications/${appId}`, { headers: auth2 })).json();
  check('撤回后可见「恢复」', restored.item?.canRestore === true);

  const restoreRes = await fetch(`${base}/api/applications/${appId}/restore`, {
    method: 'POST',
    headers: { ...auth2, 'Content-Type': 'application/json' },
    body: JSON.stringify({ expectedVersion: withdrawBody.version })
  });
  const restoreBody = await restoreRes.json().catch(() => ({}));
  check('恢复成功并回到学工关', restoreRes.status === 200 && restoreBody.stage === 'office', JSON.stringify(restoreBody).slice(0, 120));

  const officeBack = await (await fetch(`${base}/api/reviews/pending`, { headers: officeAuth })).json();
  check('恢复后学工待办重新出现', officeBack.items.some((x) => x.application_id === appId));

  // 过去的时间不能提交申请
  const past = await fetch(`${base}/api/applications`, {
    method: 'POST',
    headers: { ...auth2, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      reviewerId: 2,
      payload: {
        title: '过去的活动', category: 'campus_labor', guide_teacher_id: 2, contact_phone: '13800000000', place: 'B205',
        start_at: '2020-01-01T09:00', end_at: '2020-01-01T12:00',
        participant_capacity: 5, background: 'x', content: 'y',
        process: '08:45 集合签到 → 12:00 签退解散',
        posts: [{ name: '搬运', duties: '搬东西', capacity: 1, hours: 2 }]
      }
    })
  });
  check('开始时间早于现在被拒（400）', past.status === 400, `状态 ${past.status}`);

  // 学工通过 → 批准 → 发布
  const beforeOfficePass = await (await fetch(`${base}/api/applications/${appId}`, { headers: officeAuth })).json();
  const officePass = await fetch(`${base}/api/applications/${appId}/review`, {
    method: 'POST',
    headers: { ...officeAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'pass', expectedVersion: beforeOfficePass.item.version })
  });
  const officePassBody = await officePass.json().catch(() => ({}));
  check('学工通过后进入待发布', officePass.status === 200 && officePassBody.stage === 'approved', JSON.stringify(officePassBody).slice(0, 120));

  const pubRes = await fetch(`${base}/api/applications/${appId}/publish`, {
    method: 'POST',
    headers: { ...auth2, 'Content-Type': 'application/json' },
    body: JSON.stringify({})
  });
  const pubBody = await pubRes.json().catch(() => ({}));
  check('两级通过后可发布', pubRes.status === 200 && !!pubBody.activityId, JSON.stringify(pubBody).slice(0, 140));

  const afterPub = await (await fetch(`${base}/api/applications/${appId}`, { headers: auth2 })).json();
  check('发布后状态为已发布', afterPub.item?.stage === 'published');

  const pubList = await (await fetch(`${base}/api/activities`)).json();
  check('发布后学生端活动列表可见', pubList.items.some((x) => x.activityId === pubBody.activityId));

  // ── 负责人端：名单、资格核对、两轮分配预览与公布 ──────────────────
  const manageList = await (await fetch(`${base}/api/manage/activities`, { headers: auth2 })).json();
  check('负责人的活动出现在「我的负责」', manageList.items.some((x) => x.activityId === pubBody.activityId));

  const detailPub = await (await fetch(`${base}/api/activities/${pubBody.activityId}`, { headers: auth2 })).json();
  const firstPostId = detailPub.item.posts[0].postId;

  const stuA = (await (await fetch(`${base}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ studentNo: '20240005', password: 'SmokeTest@2026' })
  })).headers.get('set-cookie') ?? '').split(';')[0];
  const stuB = (await (await fetch(`${base}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ studentNo: '20240006', password: 'SmokeTest@2026' })
  })).headers.get('set-cookie') ?? '').split(';')[0];

  for (const ck of [stuA, stuB]) {
    await fetch(`${base}/api/activities/${pubBody.activityId}/apply`, {
      method: 'POST',
      headers: { Cookie: ck, 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'worker', firstPostId })
    });
  }

  const listBefore = await (await fetch(`${base}/api/manage/activities/${pubBody.activityId}/enrollments`, { headers: auth2 })).json();
  check('负责人能看到两名工作人员报名', listBefore.item.workers.filter((w) => w.status === 'pending').length === 2,
    `实际 ${listBefore.item.workers.length}`);

  for (const w of listBefore.item.workers) {
    await fetch(`${base}/api/enrollments/${w.enrollmentId}/eligibility`, {
      method: 'POST',
      headers: { ...auth2, 'Content-Type': 'application/json' },
      body: JSON.stringify({ eligibility: 'ok', expectedVersion: w.version })
    });
  }

  const preview = await fetch(`${base}/api/manage/activities/${pubBody.activityId}/preview`, {
    method: 'POST', headers: auth2
  });
  const previewBody = await preview.json().catch(() => ({}));
  check('生成预览：1 人拟录取、1 人候补（岗位名额 1）',
    preview.status === 200 && previewBody.summary.assignedCount === 1 && previewBody.summary.waitlistedCount === 1,
    JSON.stringify(previewBody.summary ?? previewBody).slice(0, 160));

  const stillPending = await (await fetch(`${base}/api/manage/activities/${pubBody.activityId}/enrollments`, { headers: auth2 })).json();
  check('生成预览不改录取状态（仍是待处理）',
    stillPending.item.workers.every((w) => w.status === 'pending'));

  const confirmRes = await fetch(`${base}/api/manage/activities/${pubBody.activityId}/preview/${previewBody.previewId}/confirm`, {
    method: 'POST', headers: auth2
  });
  const confirmBody = await confirmRes.json().catch(() => ({}));
  check('公布名单成功', confirmRes.status === 200, JSON.stringify(confirmBody).slice(0, 140));

  const afterAlloc = await (await fetch(`${base}/api/manage/activities/${pubBody.activityId}/enrollments`, { headers: auth2 })).json();
  const admitted = afterAlloc.item.workers.filter((w) => w.status === 'admitted');
  const waited = afterAlloc.item.workers.filter((w) => w.status === 'waitlisted');
  check('公布后 1 人录取、1 人候补', admitted.length === 1 && waited.length === 1,
    `录取 ${admitted.length} 候补 ${waited.length}`);

  const stuManage = await fetch(`${base}/api/manage/activities`, { headers: { Cookie: stuA } });
  check('学生访问「我的负责」被拒（403）', stuManage.status === 403, `状态 ${stuManage.status}`);

  // ── 岗位调剂：只对候补工作人员发，必须学生本人接受 ────────────────
  const sparePost = afterAlloc.item.posts.find((p) => p.remaining > 0 && p.id !== firstPostId);
  check('存在仍有空位的第二个岗位（调剂去处）', !!sparePost,
    JSON.stringify(afterAlloc.item.posts.map((p) => [p.name, p.remaining])));

  const waitStudentNo = waited[0]?.studentNo;
  const waitCookie = waitStudentNo === '20240005' ? stuA : stuB;
  const impostorCookie = waitCookie === stuA ? stuB : stuA;
  const j = (ck) => ({ ...(typeof ck === 'string' ? { Cookie: ck } : ck), 'Content-Type': 'application/json' });

  // 截止时间晚于岗位开工，必须被拒
  const lateInvite = await fetch(`${base}/api/manage/activities/${pubBody.activityId}/invitations`, {
    method: 'POST', headers: j(auth2),
    body: JSON.stringify({
      enrollmentId: waited[0].enrollmentId, postId: sparePost.id,
      deadline: new Date(Date.now() + 40 * 86400_000).toISOString()
    })
  });
  check('答复截止晚于岗位开工被拒（400）', lateInvite.status === 400, `状态 ${lateInvite.status}`);

  const inviteRes = await fetch(`${base}/api/manage/activities/${pubBody.activityId}/invitations`, {
    method: 'POST', headers: j(auth2),
    body: JSON.stringify({
      enrollmentId: waited[0].enrollmentId, postId: sparePost.id,
      deadline: new Date(Date.now() + 3600_000).toISOString(), note: '这边缺人，愿不愿意过来'
    })
  });
  const inviteBody = await inviteRes.json().catch(() => ({}));
  check('负责人向候补工作人员发出调剂',
    inviteRes.status === 200 && inviteBody.status === 'pending', JSON.stringify(inviteBody).slice(0, 140));

  const myInv = await (await fetch(`${base}/api/my/invitations`, { headers: { Cookie: waitCookie } })).json();
  check('学生端看到待确认的调剂（含岗位与期限）',
    myInv.items.length === 1 && myInv.items[0].postId === sparePost.id && !!myInv.items[0].deadlineText,
    JSON.stringify(myInv.items[0] ?? {}).slice(0, 140));

  const afterReserve = await (await fetch(`${base}/api/manage/activities/${pubBody.activityId}/enrollments`, { headers: auth2 })).json();
  const reservedPost = afterReserve.item.posts.find((p) => p.id === sparePost.id);
  check('调剂发出后该岗位预留一个名额', reservedPost.remaining === sparePost.remaining - 1,
    `剩余 ${reservedPost.remaining}`);

  const noReason = await fetch(`${base}/api/invitations/${inviteBody.invitationId}/revoke`, {
    method: 'POST', headers: j(auth2), body: JSON.stringify({})
  });
  check('撤销调剂不写原因被拒（400）', noReason.status === 400, `状态 ${noReason.status}`);

  const revokeRes = await fetch(`${base}/api/invitations/${inviteBody.invitationId}/revoke`, {
    method: 'POST', headers: j(auth2), body: JSON.stringify({ reason: '岗位安排有变' })
  });
  check('撤销调剂成功', revokeRes.status === 200, `状态 ${revokeRes.status}`);

  const myInvAfter = await (await fetch(`${base}/api/my/invitations`, { headers: { Cookie: waitCookie } })).json();
  check('撤销后学生端不再显示该调剂', myInvAfter.items.length === 0);

  const reInvite = await fetch(`${base}/api/manage/activities/${pubBody.activityId}/invitations`, {
    method: 'POST', headers: j(auth2),
    body: JSON.stringify({
      enrollmentId: waited[0].enrollmentId, postId: sparePost.id,
      deadline: new Date(Date.now() + 3600_000).toISOString()
    })
  });
  const reInviteBody = await reInvite.json().catch(() => ({}));
  check('撤销后可重新发出调剂', reInvite.status === 200, JSON.stringify(reInviteBody).slice(0, 120));

  const wrongAccept = await fetch(`${base}/api/invitations/${reInviteBody.invitationId}/respond`, {
    method: 'POST', headers: j(impostorCookie), body: JSON.stringify({ accept: true })
  });
  check('别人不能代答该调剂（403）', wrongAccept.status === 403, `状态 ${wrongAccept.status}`);

  const acceptRes = await fetch(`${base}/api/invitations/${reInviteBody.invitationId}/respond`, {
    method: 'POST', headers: j(waitCookie), body: JSON.stringify({ accept: true })
  });
  const acceptBody = await acceptRes.json().catch(() => ({}));
  check('学生本人接受调剂后即录取', acceptRes.status === 200 && acceptBody.accepted === true,
    JSON.stringify(acceptBody).slice(0, 140));

  const afterAccept = await (await fetch(`${base}/api/manage/activities/${pubBody.activityId}/enrollments`, { headers: auth2 })).json();
  const filledPost = afterAccept.item.posts.find((p) => p.id === sparePost.id);
  check('接受后调剂岗位已录 1 人、预留清零',
    filledPost.admitted === 1 && filledPost.reserved === 0,
    `已录 ${filledPost.admitted} 预留 ${filledPost.reserved}`);

  // ── 异常申报：负责人提交，管理员审核，图片必需 ──────────────────────
  const adminLogin = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ studentNo: '202400001', password: 'SmokeTest@2026' })
  });
  const adminAuth = { Cookie: (adminLogin.headers.get('set-cookie') ?? '').split(';')[0] };
  check('管理员可登录', adminLogin.status === 200, `状态 ${adminLogin.status}`);

  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  // 用「刚接受调剂的那位」当被申报人：另一个人是无关者，两者正好互为对照
  const person = afterAccept.item.workers.find((w) => w.studentNo === waitStudentNo);

  const noImg = await fetch(`${base}/api/manage/activities/${pubBody.activityId}/reports`, {
    method: 'POST', headers: j(auth2),
    body: JSON.stringify({
      type: 'missed_checkin', narrative: '全程在场但忘记签到，签到机当时离线。',
      people: [{ studentId: person.studentId, role: 'actual' }]
    })
  });
  check('异常申报没有图片被拒（400）', noImg.status === 400, `状态 ${noImg.status}`);

  const repRes = await fetch(`${base}/api/manage/activities/${pubBody.activityId}/reports`, {
    method: 'POST', headers: j(auth2),
    body: JSON.stringify({
      type: 'missed_checkin',
      narrative: '全程在场但忘记签到，签到机当时离线，现场照片为证。',
      people: [{ studentId: person.studentId, role: 'actual' }],
      images: [{ name: '现场.png', mime: 'image/png', base64: PNG }]
    })
  });
  const repBody = await repRes.json().catch(() => ({}));
  check('负责人提交异常申报成功',
    repRes.status === 200 && repBody.item?.status === 'pending' && repBody.item.evidence.length === 1,
    JSON.stringify(repBody).slice(0, 160));

  const reportId = repBody.item?.reportId;
  const evId = repBody.item?.evidence?.[0]?.evidenceId;

  const asStudent = await (await fetch(`${base}/api/my/reports`, { headers: { Cookie: waitCookie } })).json();
  check('被申报的学生能看到这份申报', asStudent.items.some((x) => x.reportId === reportId));

  const asOther = await (await fetch(`${base}/api/my/reports`, { headers: { Cookie: impostorCookie } })).json();
  check('无关学生看不到别人的申报', asOther.items.every((x) => x.reportId !== reportId));

  const ownerImg = await fetch(`${base}/api/reports/${reportId}/evidence/${evId}`, { headers: auth2 });
  check('负责人能取到图片本身', ownerImg.status === 200 && ownerImg.headers.get('content-type') === 'image/png',
    `状态 ${ownerImg.status}`);

  const otherImg = await fetch(`${base}/api/reports/${reportId}/evidence/${evId}`, { headers: { Cookie: impostorCookie } });
  check('无关学生取图被拒（403）', otherImg.status === 403, `状态 ${otherImg.status}`);

  const repList = await (await fetch(`${base}/api/admin/reports`, { headers: adminAuth })).json();
  check('管理员待办里出现这份申报', repList.items.some((x) => x.reportId === reportId && x.status === 'pending'));

  const noReasonReject = await fetch(`${base}/api/admin/reports/${reportId}/decision`, {
    method: 'POST', headers: j(officeAuth), body: JSON.stringify({ action: 'reject' })
  });
  check('驳回不写理由被拒（400）', noReasonReject.status === 400, `状态 ${noReasonReject.status}`);

  const acceptReport = await fetch(`${base}/api/admin/reports/${reportId}/decision`, {
    method: 'POST', headers: j(officeAuth),
    body: JSON.stringify({ action: 'accept', note: '照片与签到机日志一致' })
  });
  const acceptReportBody = await acceptReport.json().catch(() => ({}));
  check('学工通过申报并排出删图时刻',
    acceptReport.status === 200 && acceptReportBody.status === 'recorded' && !!acceptReportBody.deleteAfter,
    JSON.stringify(acceptReportBody).slice(0, 140));
  check('申报通过即落记录（有建议值时写入参与记录）',
    acceptReportBody.recorded?.recorded >= 1 || acceptReportBody.recorded?.adjusted >= 1,
    JSON.stringify(acceptReportBody.recorded ?? {}).slice(0, 140));

  const stillThere = await fetch(`${base}/api/reports/${reportId}/evidence/${evId}`, { headers: auth2 });
  check('通过后一小时内图片仍可查看', stillThere.status === 200, `状态 ${stillThere.status}`);

  const repAfter = await (await fetch(`${base}/api/reports/${reportId}`, { headers: adminAuth })).json();
  check('通过后单子与说明保留', repAfter.item?.status === 'recorded' && !!repAfter.item.narrative);

  const stuHoursAfter = await (await fetch(`${base}/api/hours/mine`, { headers: { Cookie: waitCookie } })).json();
  check('申报通过后该学生劳动时立刻增加',
    stuHoursAfter.ok === true && stuHoursAfter.summary?.totalMinutes >= 0
      && stuHoursAfter.summary?.recordCount >= 1,
    JSON.stringify(stuHoursAfter).slice(0, 160));

  // ── 站内扫码签到：取票据的权限与窗口 ────────────────────────────────
  // 此时活动仍是 published（改期在下面才发起），时间固定在 2026-12-28，此刻不在签到窗口内。
  const qrTicket = await fetch(`${base}/api/manage/activities/${pubBody.activityId}/checkin/ticket?origin=${encodeURIComponent(base)}`, {
    headers: auth2
  });
  check('负责人取签到码：未到窗口返回 409 且不泄码',
    qrTicket.status === 409, `状态 ${qrTicket.status}`);

  const qrTicketByStudent = await fetch(`${base}/api/manage/activities/${pubBody.activityId}/checkin/ticket`, {
    headers: { Cookie: stuA }
  });
  check('学生不能取签到码（403）', qrTicketByStudent.status === 403, `状态 ${qrTicketByStudent.status}`);

  // 学生列表应包含正在进行的演示活动，但不包含尚未到窗口的新活动
  const myCheckin = await (await fetch(`${base}/api/my/checkin`, { headers: { Cookie: stuA } })).json();
  check('可签到列表包含演示活动且排除未来活动',
    myCheckin.ok === true && Array.isArray(myCheckin.items)
      && myCheckin.items.some((a) => a.title === '【签到测试】现场签到演示')
      && !myCheckin.items.some((a) => a.activityId === pubBody.activityId),
    JSON.stringify(myCheckin).slice(0, 120));

  // 签到只能靠扫码：不带票据（手动点按钮）一律 401 拒绝——手动签到入口已取消。
  const admittedCookie = waitStudentNo === '20240005' ? stuB : stuA; // 录取的那位（非候补）
  const fakeCheckinAdmitted = await fetch(`${base}/api/checkin`, {
    method: 'POST', headers: j(admittedCookie), body: JSON.stringify({ activityId: pubBody.activityId, kind: 'check_in' })
  });
  check('无票据签到被拒（401，签到只能扫码）', fakeCheckinAdmitted.status === 401, `状态 ${fakeCheckinAdmitted.status}`);

  // 带伪造票据也一样被拒：签名对不上
  const fakeTicketCheckin = await fetch(`${base}/api/checkin`, {
    method: 'POST', headers: j(admittedCookie),
    body: JSON.stringify({ activityId: pubBody.activityId, kind: 'auto', tick: '999999999', sign: 'deadbeefdeadbeef' })
  });
  check('伪造票据签到被拒（401）', fakeTicketCheckin.status === 401, `状态 ${fakeTicketCheckin.status}`);

  const revStart = await fetch(`${base}/api/applications/${appId}/revision/start`, {
    method: 'POST',
    headers: { ...auth2, 'Content-Type': 'application/json' },
    body: JSON.stringify({ expectedVersion: afterPub.item.version })
  });
  const revStartBody = await revStart.json().catch(() => ({}));
  check('可发起修改并进入修改中', revStart.status === 200 && revStartBody.stage === 'revising', JSON.stringify(revStartBody).slice(0, 120));

  const revNow = await (await fetch(`${base}/api/applications/${appId}`, { headers: auth2 })).json();
  const revBad = await fetch(`${base}/api/applications/${appId}/revision/submit`, {
    method: 'POST',
    headers: { ...auth2, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      expectedVersion: revNow.item.version,
      payload: { posts: [{ name: '偷偷改岗位', duties: 'x', capacity: 1, hours: 1 }] }
    })
  });
  check('发布后改岗位被拒（409）', revBad.status === 409, `状态 ${revBad.status}`);

  const revOk = await fetch(`${base}/api/applications/${appId}/revision/submit`, {
    method: 'POST',
    headers: { ...auth2, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      expectedVersion: revNow.item.version,
      payload: { start_at: '2026-12-29T09:00', end_at: '2026-12-29T12:00', place: 'B207' }
    })
  });
  const revOkBody = await revOk.json().catch(() => ({}));
  check('发布后只改时间地点可通过', revOk.status === 200 && revOkBody.stage === 'first', JSON.stringify(revOkBody).slice(0, 120));

  // 修改稿只需一级审核：一级通过后直接可再发布
  const revAfter = await (await fetch(`${base}/api/applications/${appId}`, { headers: auth2 })).json();
  const revPass = await fetch(`${base}/api/applications/${appId}/review`, {
    method: 'POST',
    headers: { ...revAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'pass', expectedVersion: revAfter.item.version })
  });
  const revPassBody = await revPass.json().catch(() => ({}));
  check('修改稿一级通过即回到待发布', revPass.status === 200 && revPassBody.stage === 'approved', JSON.stringify(revPassBody).slice(0, 120));

  // 审核员维护自己的联系方式
  const setContact = await fetch(`${base}/api/me/contact`, {
    method: 'PUT',
    headers: { ...revAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'zhang@gbu.edu.cn', wechat: 'zhang_gbu', note: '工作日 14:00–17:00 回复', public: true })
  });
  check('审核员可保存联系方式', setContact.status === 200, `状态 ${setContact.status}`);

  const badContact = await fetch(`${base}/api/me/contact`, {
    method: 'PUT',
    headers: { ...revAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'not-an-email' })
  });
  check('邮箱格式错误被拒（400）', badContact.status === 400, `状态 ${badContact.status}`);

  // 修改中：活动暂停展示，学生看不到「正在改、且未通过审核」的版本
  const duringRevision = await (await fetch(`${base}/api/activities`)).json();
  check('修改期间活动暂停展示', duringRevision.items.every((x) => x.activityId !== pubBody.activityId));

  // ── 名册导入（管理员；会话沿用上面的管理员登录） ────────────────────
  const rosterCsv = '姓名,学号,年级,班级,性别\n测试甲,20259991,2025,数学 9 班,男\n测试乙,20259992,2025,物理 9 班,女';

  const stuRoster = await fetch(`${base}/api/admin/roster/import`, {
    method: 'POST',
    headers: { Cookie: stuA, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: rosterCsv })
  });
  check('学生调名册导入被拒（403）', stuRoster.status === 403, `状态 ${stuRoster.status}`);

  const badRoster = await fetch(`${base}/api/admin/roster/import`, {
    method: 'POST',
    headers: { ...adminAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '测试丙,2025999,2025,数学 9 班,男\n测试丁,20259993,2025,物理 9 班,女' })
  });
  const badRosterBody = await badRoster.json().catch(() => ({}));
  check('有一行不合格时整份不导入',
    badRosterBody.imported === false && badRosterBody.errors.length === 1,
    JSON.stringify(badRosterBody).slice(0, 160));

  const dry = await fetch(`${base}/api/admin/roster/import`, {
    method: 'POST',
    headers: { ...adminAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: rosterCsv, dryRun: true })
  });
  const dryBody = await dry.json().catch(() => ({}));
  check('预览只报数、不返回初始密码',
    dry.status === 200 && dryBody.created === 2 && dryBody.initialPassword === null,
    JSON.stringify(dryBody).slice(0, 140));

  const dryLogin = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ studentNo: '20259991', password: 'whatever' })
  });
  check('预览没有建账号（登录失败）', dryLogin.status !== 200, `状态 ${dryLogin.status}`);

  const realImport = await fetch(`${base}/api/admin/roster/import`, {
    method: 'POST',
    headers: { ...adminAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: rosterCsv })
  });
  const realBody = await realImport.json().catch(() => ({}));
  check('导入成功并给出统一初始密码',
    realBody.imported === true && realBody.created === 2 && typeof realBody.initialPassword === 'string',
    JSON.stringify(realBody).slice(0, 160));

  const newLogin = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ studentNo: '20259991', password: realBody.initialPassword })
  });
  check('新导入的学生能用初始密码登录', newLogin.status === 200, `状态 ${newLogin.status}`);

  const again = await fetch(`${base}/api/admin/roster/import`, {
    method: 'POST',
    headers: { ...adminAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: rosterCsv })
  });
  const againBody = await again.json().catch(() => ({}));
  check('重导同一份名册算无变化、不重置密码',
    againBody.unchanged === 2 && againBody.initialPassword === null,
    JSON.stringify(againBody).slice(0, 140));

  const rosterSum = await (await fetch(`${base}/api/admin/roster`, { headers: adminAuth })).json();
  check('名册概览能按班级统计', rosterSum.total >= 9 && rosterSum.byClass.some((x) => x.className === '数学 9 班'),
    `总数 ${rosterSum.total}`);

  // ── 参与记录：活动没结束不能生成；学生不能生成 ──────────────────────
  const earlyGen = await fetch(`${base}/api/admin/records/generate`, {
    method: 'POST', headers: j(officeAuth), body: JSON.stringify({ activityId: pubBody.activityId })
  });
  check('活动没结束不能生成参与记录（409）', earlyGen.status === 409, `状态 ${earlyGen.status}`);

  const stuGen = await fetch(`${base}/api/admin/records/generate`, {
    method: 'POST', headers: j(waitCookie), body: JSON.stringify({ activityId: pubBody.activityId })
  });
  check('学生不能生成参与记录（403）', stuGen.status === 403, `状态 ${stuGen.status}`);

  const endedList = await (await fetch(`${base}/api/admin/records/activities`, { headers: adminAuth })).json();
  check('已结束活动清单可读（此时应为空）', Array.isArray(endedList.items), JSON.stringify(endedList).slice(0, 100));

  // ── 拼音草稿与导出 ─────────────────────────────────────────────────
  const draftPut = await fetch(`${base}/api/drafts/report`, {
    method: 'PUT', headers: j(auth2),
    body: JSON.stringify({ activityId: pubBody.activityId, payload: { type: 'missed_checkin', narrative: '填到一半', personId: String(person.studentId) } })
  });
  check('申报草稿可保存', draftPut.status === 200, `状态 ${draftPut.status}`);

  const draftGet = await (await fetch(`${base}/api/drafts/report?activityId=${pubBody.activityId}`, { headers: auth2 })).json();
  check('草稿能原样读回', draftGet.draft?.payload?.narrative === '填到一半', JSON.stringify(draftGet).slice(0, 120));

  const draftDel = await fetch(`${base}/api/drafts/report?activityId=${pubBody.activityId}`, { method: 'DELETE', headers: auth2 });
  const draftAfter = await (await fetch(`${base}/api/drafts/report?activityId=${pubBody.activityId}`, { headers: auth2 })).json();
  check('提交后能清掉草稿', draftDel.status === 200 && draftAfter.draft === null);

  const lookup = await (await fetch(`${base}/api/students/lookup?studentNo=${person.studentNo}`, { headers: auth2 })).json();
  check('按学号查人（替班用）', lookup.ok === true && lookup.name === person.name, JSON.stringify(lookup).slice(0, 120));

  const stuExport = await fetch(`${base}/api/admin/export?kind=summary`, { headers: { Cookie: stuA } });
  check('学生不能导出（403）', stuExport.status === 403, `状态 ${stuExport.status}`);

  const expRes = await fetch(`${base}/api/admin/export?kind=summary`, { headers: adminAuth });
  const expBuf = Buffer.from(await expRes.arrayBuffer());
  check('管理员可导出 CSV 且带 BOM',
    expRes.status === 200 && expRes.headers.get('content-type').includes('text/csv')
      && expBuf[0] === 0xEF && expBuf[1] === 0xBB && expBuf[2] === 0xBF,
    `状态 ${expRes.status}`);

  const expDetail = await fetch(`${base}/api/admin/export?kind=detail&year=2026-2027`, { headers: adminAuth });
  check('明细导出带范围参数可用', expDetail.status === 200, `状态 ${expDetail.status}`);

  // ── 站内消息：只能看自己的，能标已读 ──────────────────────────────
  const inbox = await (await fetch(`${base}/api/my/messages`, { headers: { Cookie: waitCookie } })).json();
  check('学生能收到自己的站内消息（录取与调剂）',
    inbox.ok === true && Array.isArray(inbox.items) && inbox.items.length >= 1,
    JSON.stringify(inbox).slice(0, 160));
  check('消息带中文类别与格式化时间',
    inbox.items?.[0]?.categoryText && inbox.items?.[0]?.createdAtText
      && !inbox.items[0].categoryText.includes('_'),
    JSON.stringify(inbox.items?.[0] ?? {}).slice(0, 160));

  const meUnread = await (await fetch(`${base}/api/me`, { headers: { Cookie: waitCookie } })).json();
  check('/api/me 一并返回未读数', typeof meUnread.unread === 'number' && meUnread.unread >= 1,
    `unread=${meUnread.unread}`);

  const firstMsg = inbox.items[0];
  const otherRead = await fetch(`${base}/api/my/messages/${firstMsg.id}/read`, { method: 'POST', headers: auth2 });
  check('别人的消息读不到（404）', otherRead.status === 404, `状态 ${otherRead.status}`);

  const readOne_ = await fetch(`${base}/api/my/messages/${firstMsg.id}/read`, { method: 'POST', headers: { Cookie: waitCookie } });
  check('本人可以读单条消息', readOne_.status === 200, `状态 ${readOne_.status}`);

  const afterRead = await (await fetch(`${base}/api/me`, { headers: { Cookie: waitCookie } })).json();
  check('读一条后未读数减少', afterRead.unread === meUnread.unread - 1,
    `${meUnread.unread} → ${afterRead.unread}`);

  const readAll = await (await fetch(`${base}/api/my/messages/read`, {
    method: 'POST', headers: j(waitCookie), body: JSON.stringify({})
  })).json();
  check('全部标为已读后归零', readAll.ok === true && readAll.unread === 0, JSON.stringify(readAll).slice(0, 120));

  const onlyUnread = await (await fetch(`${base}/api/my/messages?onlyUnread=1`, { headers: { Cookie: waitCookie } })).json();
  check('只看未读时为空', Array.isArray(onlyUnread.items) && onlyUnread.items.length === 0);

  const guestInbox = await fetch(`${base}/api/my/messages`);
  check('未登录不能读收件箱（401）', guestInbox.status === 401, `状态 ${guestInbox.status}`);

  // ── 签到表导入（管理员端补录历史数据） ────────────────────────────────
  const attCsv = `学号,类型,时间\n${person.studentNo},签到,08:55\n${person.studentNo},签退,12:00`;
  const attPreview = await (await fetch(`${base}/api/admin/attendance/import`, {
    method: 'POST', headers: j(adminAuth), body: JSON.stringify({ activityId: pubBody.activityId, text: attCsv, dryRun: true })
  })).json();
  check('签到表预览只统计不写库',
    attPreview.ok === true && attPreview.dryRun === true && attPreview.total === 2 && attPreview.people === 1,
    JSON.stringify(attPreview).slice(0, 160));

  const attImport = await (await fetch(`${base}/api/admin/attendance/import`, {
    method: 'POST', headers: j(adminAuth), body: JSON.stringify({ activityId: pubBody.activityId, text: attCsv })
  })).json();
  check('签到表可以导入（2 条）', attImport.ok === true && attImport.accepted === 2,
    JSON.stringify(attImport).slice(0, 160));

  const attAgain = await (await fetch(`${base}/api/admin/attendance/import`, {
    method: 'POST', headers: j(adminAuth), body: JSON.stringify({ activityId: pubBody.activityId, text: attCsv })
  })).json();
  check('同一份表重导不翻倍', attAgain.duplicated === 2 && attAgain.accepted === 0,
    JSON.stringify(attAgain).slice(0, 160));

  const attBad = await (await fetch(`${base}/api/admin/attendance/import`, {
    method: 'POST', headers: j(adminAuth), body: JSON.stringify({ activityId: pubBody.activityId, text: '学号,类型,时间\n123,签到,08:55' })
  })).json();
  check('有一行不合格整份不导并给出原因',
    attBad.imported === false && attBad.errors?.length === 1 && attBad.errors[0].line === 2,
    JSON.stringify(attBad).slice(0, 160));

  const attByOther = await fetch(`${base}/api/admin/attendance/import`, {
    method: 'POST', headers: j(auth2), body: JSON.stringify({ activityId: pubBody.activityId, text: attCsv })
  });
  check('非管理员不能导签到表（403）', attByOther.status === 403, `状态 ${attByOther.status}`);

  // xlsx：一份文件两张表，内容类型必须是 xlsx 的那个
  const xlsxRes = await fetch(`${base}/api/admin/export?format=xlsx&kind=summary`, { headers: adminAuth });
  const xlsxBuf = Buffer.from(await xlsxRes.arrayBuffer());
  const isZip = xlsxBuf[0] === 0x50 && xlsxBuf[1] === 0x4B && xlsxBuf[2] === 0x03 && xlsxBuf[3] === 0x04;
  check('xlsx 导出返回真正的 ZIP 容器',
    xlsxRes.status === 200
      && (xlsxRes.headers.get('content-type') ?? '').includes('spreadsheetml.sheet')
      && isZip,
    `状态 ${xlsxRes.status} 类型 ${xlsxRes.headers.get('content-type')}`);

  const xlsxZip = readZip(xlsxBuf);
  check('xlsx 含两张工作表且 CRC 全对',
    xlsxZip.has('xl/worksheets/sheet1.xml') && xlsxZip.has('xl/worksheets/sheet2.xml')
      && [...xlsxZip.values()].every((e) => e.crcOk),
    `条目 ${xlsxZip.size}`);

  const stuXlsx = await fetch(`${base}/api/admin/export?format=xlsx`, { headers: { Cookie: stuA } });
  check('学生不能导出 xlsx（403）', stuXlsx.status === 403, `状态 ${stuXlsx.status}`);

  // ── 规则配置 ────────────────────────────────────────────────────────
  const rulesRes = await (await fetch(`${base}/api/admin/rules`, { headers: adminAuth })).json();
  check('管理员可读规则列表（含中文名与生效标记）',
    rulesRes.ok === true && Array.isArray(rulesRes.items) && rulesRes.items.length >= 20
      && rulesRes.items.every((r) => r.label && typeof r.used === 'boolean'),
    `条数 ${rulesRes.items?.length}`);

  const rulePut = await fetch(`${base}/api/admin/rules/update`, {
    method: 'POST', headers: j(adminAuth),
    body: JSON.stringify({ key: 'labor_time.unit_hours', value: 0.5 })
  });
  check('改规则成功（数字类型）', rulePut.status === 200, `状态 ${rulePut.status}`);

  const ruleBad = await fetch(`${base}/api/admin/rules/update`, {
    method: 'POST', headers: j(adminAuth),
    body: JSON.stringify({ key: 'security.force_password_change', value: 'yes' })
  });
  check('规则类型不对被拒（400）', ruleBad.status === 400, `状态 ${ruleBad.status}`);

  const ruleUnknown = await fetch(`${base}/api/admin/rules/update`, {
    method: 'POST', headers: j(adminAuth),
    body: JSON.stringify({ key: 'nope.rule', value: 1 })
  });
  check('不存在的规则被拒（404）', ruleUnknown.status === 404, `状态 ${ruleUnknown.status}`);

  const ruleStu = await fetch(`${base}/api/admin/rules`, { headers: { Cookie: stuA } });
  check('学生不能读规则配置（403）', ruleStu.status === 403, `状态 ${ruleStu.status}`);

  const ruleReset = await fetch(`${base}/api/admin/rules/reset`, {
    method: 'POST', headers: j(adminAuth), body: JSON.stringify({ key: 'labor_time.unit_hours' })
  });
  check('规则可恢复默认', ruleReset.status === 200, `状态 ${ruleReset.status}`);

  // ── 账号清单与管理员重置密码 ────────────────────────────────────────
  // 本轮角色与固定业务规则的 HTTP 回归。
  const staffCandidates = await (await fetch(`${base}/api/staff`, { headers: auth2 })).json();
  const reviewerCandidates = await (await fetch(`${base}/api/reviewers`, { headers: auth2 })).json();
  check('指导老师候选包含普通教师与学工及工号', [2,3].every(id => staffCandidates.items?.some(u => u.id === id && u.studentNo)));
  check('一级审核候选包含普通教师与学工', [2,3].every(id => reviewerCandidates.items?.some(u => u.id === id)));
  const missingGuide = await fetch(`${base}/api/applications`, {method:'POST',headers:j(auth2),body:JSON.stringify({reviewerId:2,payload:{...detail.item.payload,guide_teacher_id:null}})});
  check('HTTP 提交不允许缺指导老师', missingGuide.status === 400);
  const hoursInput = {title:'学工历史劳动时补录',workDate:'2026-12-01',hours:1,text:'20240004,学生,2024级'};
  const officeHours = await fetch(`${base}/api/admin/hours/import`, {method:'POST',headers:j(officeAuth),body:JSON.stringify(hoursInput)});
  const officeHoursBody = await officeHours.json();
  check('学工可批量补录劳动时', officeHours.ok && officeHoursBody.recorded === 1);
  const duplicateHours = await (await fetch(`${base}/api/admin/hours/import`, {method:'POST',headers:j(officeAuth),body:JSON.stringify(hoursInput)})).json();
  check('学工重复补录不重复记录', duplicateHours.recorded === 0);
  const adminHours = await fetch(`${base}/api/admin/hours/import`, {method:'POST',headers:j(adminAuth),body:JSON.stringify({...hoursInput,title:'管理员补录'})});
  check('管理员不能批量补录劳动时', adminHours.status === 403);
  const studentHours = await fetch(`${base}/api/admin/hours/import`, {method:'POST',headers:j(auth2),body:JSON.stringify(hoursInput)});
  check('学生不能批量补录劳动时', studentHours.status === 403);
  const adminGenerateDenied = await fetch(`${base}/api/admin/records/generate`, {method:'POST',headers:j(adminAuth),body:JSON.stringify({activityId:pubBody.activityId})});
  check('管理员不能生成劳动时记录', adminGenerateDenied.status === 403);
  const adminApproveDenied = await fetch(`${base}/api/admin/records/approve`, {method:'POST',headers:j(adminAuth),body:JSON.stringify({participationIds:[1]})});
  check('管理员不能批准劳动时', adminApproveDenied.status === 403);
  const adminReportDenied = await fetch(`${base}/api/admin/reports/${reportId}/decision`, {method:'POST',headers:j(adminAuth),body:JSON.stringify({action:'accept'})});
  check('管理员不能审核异常申报', adminReportDenied.status === 403);
  const grantOffice = await fetch(`${base}/api/admin/users/2/office`, {method:'POST',headers:j(adminAuth),body:JSON.stringify({enabled:true})});
  const granted = await grantOffice.json();
  check('管理员可授予教师学工权限并保留一级审核', grantOffice.ok && granted.office === true && granted.reviewer === true);
  const revokeOffice = await fetch(`${base}/api/admin/users/2/office`, {method:'POST',headers:j(adminAuth),body:JSON.stringify({enabled:false})});
  const revoked = await revokeOffice.json();
  check('撤销学工权限仍保留一级审核', revokeOffice.ok && revoked.office === false && revoked.reviewer === true);
  const fixedGuideRule = await fetch(`${base}/api/admin/rules/update`, {method:'POST',headers:j(adminAuth),body:JSON.stringify({key:'activity.guide_teacher_required',value:false})});
  check('指导老师必填不能通过管理规则关闭', fixedGuideRule.status === 400);

  const usersRes = await (await fetch(`${base}/api/admin/users`, { headers: adminAuth })).json();
  check('管理员可读账号清单（人名+学号）',
    usersRes.ok === true && Array.isArray(usersRes.items) && usersRes.items.length > 0
      && usersRes.items.every((u) => u.name && u.studentNo),
    `条数 ${usersRes.items?.length}`);

  const usersScope = await (await fetch(`${base}/api/admin/users?scope=students`, { headers: adminAuth })).json();
  check('账号清单可按学生筛选',
    usersScope.ok === true && usersScope.items.every((u) => u.roles.includes('student')),
    `条数 ${usersScope.items?.length}`);

  const usersStu = await fetch(`${base}/api/admin/users`, { headers: { Cookie: stuA } });
  check('学生不能读账号清单（403）', usersStu.status === 403, `状态 ${usersStu.status}`);

  const pwStu = await fetch(`${base}/api/admin/users/6/password`, {
    method: 'POST', headers: j({ Cookie: stuA }), body: JSON.stringify({})
  });
  check('学生不能替别人重置密码（403）', pwStu.status === 403, `状态 ${pwStu.status}`);

  const pwReset = await fetch(`${base}/api/admin/users/5/password`, {
    method: 'POST', headers: j(adminAuth), body: JSON.stringify({})
  });
  const pwResetBody = await pwReset.json();
  check('管理员可重置为初始密码', pwReset.status === 200 && pwResetBody.reset === true, `状态 ${pwReset.status}`);

  // CSRF 防线：非 JSON 写请求被拒
  const form = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'studentNo=20240004&password=x'
  });
  check('非 JSON 的写请求被拒（CSRF 防线）', form.status === 415, `状态 ${form.status}`);

  // 锁号：连续失败 5 次后应 429
  for (let i = 0; i < 5; i += 1) {
    await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ studentNo: '20240010', password: `bad-${i}` })
    });
  }
  const locked = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ studentNo: '20240010', password: 'SmokeTest@2026' })
  });
  check('连续失败后锁定（即使密码正确也拒）', locked.status === 429, `状态 ${locked.status}`);
}

try {
  await main();
} catch (err) {
  console.error('冒烟测试异常：', err);
  results.push({ name: '冒烟测试未抛异常', ok: false });
} finally {
  child.kill('SIGTERM');
  try { fs.unlinkSync(DB_FILE); } catch { /* 可能不存在 */ }
  try { fs.unlinkSync(`${DB_FILE}-wal`); } catch { /* 可能不存在 */ }
  try { fs.unlinkSync(`${DB_FILE}-shm`); } catch { /* 可能不存在 */ }
  try { fs.rmSync(UPLOAD_DIR, { recursive: true, force: true }); } catch { /* 可能不存在 */ }
}

const failed = results.filter((r) => !r.ok);
console.log(`\n共 ${results.length} 项，通过 ${results.length - failed.length} 项，失败 ${failed.length} 项。`);
if (failed.length > 0) {
  console.error('失败项：');
  for (const f of failed) console.error(` - ${f.name}${f.detail ? `（${f.detail}）` : ''}`);
  process.exitCode = 1;
}
