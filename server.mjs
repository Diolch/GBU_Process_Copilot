// HTTP 服务入口
//
// 只做四件事：装配依赖、分发请求、提供静态文件、返回统一错误。
// 业务规则一律在 modules/ 里，这里不写判断逻辑——否则同一规则会出现两份。
//
// 环境：DATA_ENV=demo|prod 决定用哪个数据库文件。两个文件物理隔离，
// 避免演示数据混进正式库（这类事故不报错、不崩溃，只是数据悄悄脏掉）。

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { openDb, AppError } from './core/db.mjs';
import { ensureRules } from './modules/rules-default.mjs';
import {
  createRouter, readJson, sendJson, sendError, sendHtml,
  parseCookies, setSessionCookie, clearSessionCookie, isHttps, clientIp
} from './core/http.mjs';
import { login, logout, resolveSession, changePassword, resetPasswordByAdmin } from './core/auth.mjs';
import { DEMO_PASSWORD } from './core/seed.mjs';
import { respondInvitation } from './modules/invitations.mjs';
import { listInbox, unreadCount, markRead, readOne } from './modules/messages.mjs';
import { importRoster, rosterSummary, importTeachers } from './modules/roster.mjs';
import { listRules, updateRule, resetRule } from './modules/rules-admin.mjs';
import {
  remapUnmapped, ingestStatus, importAttendanceCsv
} from './modules/attendance.mjs';
import { checkinTicket, verifyCheckinTicket, doCheckin, myCheckinable, setActivityCheckinWindow, checkinWindow, checkinRoster } from './modules/checkin.mjs';
import {
  createReport, listForActivity, listForStudent, listForAdmin, reportDetail,
  decideReport, decideReportsBatch, sweepAllEvidence
} from './modules/reports.mjs';
import { evidenceFile, MAX_BYTES as MAX_IMAGE_BYTES, MAX_IMAGES } from './modules/evidence.mjs';
import { planFileForVersion, posterFilePath, posterVersionRow, publicPosterRow } from './modules/application-files.mjs';
import { qrFile, saveQrFile } from './modules/group-qr.mjs';
import { groupLinkFor, setGroupLink } from './modules/publications.mjs';
import {
  generateDrafts, listRecords, approveRecords, listEndedActivities, importHoursBatch
} from './modules/records.mjs';
import { buildDetail, buildSummary, toCsv, fileNameOf, buildWorkbook, detailColumns, summaryColumns, exportGrades, exportOptions } from './modules/export.mjs';
import { review } from './modules/applications.mjs';
import {
  listPublic, publicActivity, applyToActivity, myEnrollments, myInvitations,
  myHours, listReviewers, listTeachers, submitPlan, myApplicationList, pendingReviewList, adminOverview,
  applicationDetail, withdrawPlan, restorePlan, resubmitPlan, saveDraft, loadDraft, clearDraft,
  publishPlan, startRevisionPlan, submitRevisionPlan, cancelRevisionPlan, updateMyContact,
  myManagedActivities, activityEnrollments, setEligibilityFor, createPreview, confirmPreviewFor,
  sendInvitationFor, revokeInvitationFor, activityInvitations,
  saveReportDraft, loadReportDraft, clearReportDraft, lookupStudent,
  adminListUsers, setOfficePermission
} from './modules/views.mjs';
import { cancelEnrollment } from './modules/recruitment.mjs';
import { submitFeedback, listFeedback } from './modules/feedback.mjs';
// [内测补丁] 选择账号登录（演示用）；正式版删除本行、下方 install 调用与 patches/ 目录
import { installDemoAccountPicker } from './patches/demo-account-picker.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(here, 'public');
const TEMPLATE_FILE = path.join(here, '2026大湾区大学学生活动策划方案-模版.docx');

const PORT = Number(process.env.PORT ?? 3200);
const DATA_ENV = process.env.DATA_ENV === 'prod' ? 'prod' : 'demo';
const DB_FILE = process.env.DB_FILE ?? path.join(here, 'data', `${DATA_ENV}.db`);
// 佐证图片放库外：审核通过后一小时要真删掉，而 SQLite 删行不缩文件
const UPLOAD_ROOT = process.env.UPLOAD_DIR ?? path.join(path.dirname(DB_FILE), 'uploads');
const SESSION_DAYS = 14;

const db = openDb(DB_FILE);
ensureRules(db);
// 启动时清一次到期的佐证图片：进程可能几天没重启，没人访问就永远不会触发惰性删除
try {
  const swept = sweepAllEvidence(db, UPLOAD_ROOT);
  if (swept > 0) console.log(`已按规则删除 ${swept} 张到期佐证图片`);
} catch (err) {
  console.error('清理佐证图片失败（不影响启动）：', err.message);
}

// 演示数据只在 demo 库、且库为空时写入。正式库永不灌数。
if (DATA_ENV === 'demo') {
  const { seedDemo, ensureCheckinDemo, DEMO_PASSWORD } = await import('./core/seed.mjs');
  const r = seedDemo(db);
  if (r.seeded) {
    // 账号与初始密码落到 data/ 下的文本文件：不在 HTTP 目录内，但管理员能找到。
    // 不写进日志正文，避免随日志被转发出去。
    const credFile = path.join(path.dirname(DB_FILE), '演示账号.txt');
    const lines = [
      'GBU 劳动时平台 · 演示账号',
      `生成时间：${new Date().toISOString()}`,
      `初始密码（所有账号相同）：${DEMO_PASSWORD}`,
      '演示阶段不强制改密；建议登录后在「账号」页自行改掉。',
      '管理员重置后同样回到这个初始密码。',
      '',
      '学号\t姓名\t身份'
    ];
    for (const a of r.accounts) {
      lines.push(`${a.studentNo}\t${a.name}\t${a.roles.join('/')}`);
    }
    fs.writeFileSync(credFile, lines.join('\n'), 'utf8');
    console.log(`已写入演示数据：${r.accounts.length} 个账号。账号与初始密码见 ${credFile}`);
  }

  // 签到测试活动：无论库是否为空都幂等重建，保证线上每次部署后都有
  // 一个「签到窗口正在进行」的活动可演示（线上沙箱库持久复用，seedDemo 只在首次执行）。
  const ck = ensureCheckinDemo(db);
  if (ck.ok) {
    console.log(`已就绪签到测试活动 id=${ck.activityId}（签到/签退窗口相对本次启动时间）。`);
  } else {
    console.warn(`签到测试活动未就绪：${ck.reason}`);
  }
}
const BOOT = new Date().toISOString();
const BOOT_ID = Math.random().toString(36).slice(2, 8);

const router = createRouter();
// [内测补丁] 选择账号登录：仅演示环境且 patches/ENABLED 存在时注册接口，否则不注册、原登录行为不变
installDemoAccountPicker({ router, db, dataEnv: DATA_ENV });

// ── 健康检查：只读，不写任何业务数据 ────────────────────────────────────
// 平台部署自检会请求根路径两次，所以根路径不能有副作用；这条单独做，且只读。
router.get('/healthz', async () => {
  const h = db.health();
  return {
    ok: h.ok,
    schemaVersion: h.schemaVersion,
    env: DATA_ENV,
    bootedAt: BOOT,
    bootId: BOOT_ID,
    uptimeSeconds: Math.round(process.uptime()),
    node: process.version
  };
});

// ── 认证 ────────────────────────────────────────────────────────────────
router.post('/api/auth/login', async (ctx) => {
  const body = await readJson(ctx.req);
  const res = login(db, {
    studentNo: body.studentNo,
    password: body.password,
    ip: clientIp(ctx.req),
    ua: String(ctx.req.headers['user-agent'] ?? '').slice(0, 200)
  });
  setSessionCookie(ctx.res, res.token, {
    secure: isHttps(ctx.req),
    maxAgeSeconds: SESSION_DAYS * 86_400
  });
  return { ok: true, user: res.user };
});

router.post('/api/auth/logout', async (ctx) => {
  logout(db, ctx.token);
  clearSessionCookie(ctx.res);
  return { ok: true };
});

router.get('/api/me', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  // 未读数随身份一起返回：导航红点要在每次进站时就正确，
  // 单独再发一个请求会让首屏多一次往返，而这里本来就要查一次用户。
  return { ok: true, user: ctx.user, unread: unreadCount(db, ctx.user) };
});

// 审核员／老师维护自己的联系方式与沟通时间
router.put('/api/me/contact', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const body = await readJson(ctx.req);
  return { ok: true, ...updateMyContact(db, ctx.user, body) };
});

router.get('/api/me/contact', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const u = db.one('SELECT work_email, work_wechat, work_office, contact_note, contact_public FROM users WHERE id = ?', ctx.user.id);
  return {
    ok: true,
    contact: {
      email: u.work_email ?? null,
      wechat: u.work_wechat ?? null,
      office: u.work_office ?? null,
      note: u.contact_note ?? null,
      public: u.contact_public === 1
    }
  };
});

router.post('/api/me/password', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const body = await readJson(ctx.req);
  const r = changePassword(db, ctx.user, {
    oldPassword: body.oldPassword,
    newPassword: body.newPassword
  });
  // 改密会清掉所有会话，必须重新登录
  clearSessionCookie(ctx.res);
  return { ok: true, ...r };
});

// ── 活动与报名（本轮打通最短链路） ──────────────────────────────────────
router.get('/api/activities', async () => ({ ok: true, items: listPublic(db) }));

router.get('/api/activities/:id', async (ctx) => {
  const item = publicActivity(db, Number(ctx.params.id), ctx.user);
  if (!item) throw new AppError('ACTIVITY_NOT_FOUND', '活动不存在', 404);
  return { ok: true, item };
});

function sendPoster(res, row) {
  const abs = posterFilePath(UPLOAD_ROOT, row);
  let buf;
  if (abs) try { buf = fs.readFileSync(abs); } catch { /* missing file */ }
  if (!buf) throw new AppError('POSTER_NOT_FOUND', '没有可查看的海报', 404);
  res.writeHead(200, { 'Content-Type': row.mime, 'Content-Length': buf.length,
    'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(buf);
}

router.get('/api/activities/:id/poster', async (ctx) => {
  sendPoster(ctx.res, publicPosterRow(db, Number(ctx.params.id)));
});

router.get('/api/applications/:id/poster', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const item = applicationDetail(db, ctx.user, Number(ctx.params.id));
  sendPoster(ctx.res, posterVersionRow(db, item.planVersionId));
});

router.get('/api/activity-group-qr/:attachmentId', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const attachmentId = Number(ctx.params.attachmentId);
  const found = qrFile(db, UPLOAD_ROOT, attachmentId);
  if (!found) throw new AppError('QR_NOT_FOUND', '群二维码不存在', 404);
  const link = db.one('SELECT activity_id, kind FROM group_links WHERE qr_attachment_id = ?', attachmentId);
  if (!link) throw new AppError('QR_NOT_FOUND', '群二维码不存在', 404);
  const admitted = db.one(
    `SELECT 1 FROM enrollments WHERE activity_id = ? AND student_id = ? AND kind = ? AND status = 'admitted'`,
    link.activity_id, ctx.user.id, link.kind
  );
  if (!admitted) throw new AppError('FORBIDDEN', '当前账号无权查看该群二维码', 403);
  let buf;
  try { buf = fs.readFileSync(found.abs); } catch { throw new AppError('QR_GONE', '群二维码文件不存在', 404); }
  ctx.res.writeHead(200, {
    'Content-Type': found.row.mime,
    'Content-Length': buf.length,
    'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff'
  });
  ctx.res.end(buf);
  return undefined;
});

router.post('/api/manage/activities/:id/group-links', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const body = await readJson(ctx.req, { maxBytes: 8 * 1024 * 1024 });
  const activityId = Number(ctx.params.id);
  const saved = body.qrFile ? saveQrFile(db, UPLOAD_ROOT, {
    activityId, targetId: activityId, userId: ctx.user.id, file: body.qrFile
  }) : null;
  return { ok: true, ...setGroupLink(db, ctx.user, {
    activityId, kind: body.kind,
    qrAttachmentId: saved?.id ?? (Number.isInteger(body.qrAttachmentId) ? body.qrAttachmentId : null),
    url: body.url, note: body.note
  }) };
});

router.post('/api/activities/:id/apply', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const body = await readJson(ctx.req);
  return { ok: true, ...applyToActivity(db, ctx.user, Number(ctx.params.id), body) };
});

router.get('/api/my/enrollments', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  return { ok: true, items: myEnrollments(db, ctx.user) };
});

// 学生本人取消报名：仅报名截止前可取消（工作人员/参与者分别按各自截止时间判定）
router.post('/api/enrollments/:id/withdraw', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  return { ok: true, ...cancelEnrollment(db, ctx.user, { enrollmentId: Number(ctx.params.id) }) };
});

router.get('/api/my/invitations', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  return { ok: true, items: myInvitations(db, ctx.user) };
});

router.post('/api/invitations/:id/respond', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const body = await readJson(ctx.req);
  const r = respondInvitation(db, ctx.user, {
    invitationId: Number(ctx.params.id),
    accept: body.accept === true
  });
  return { ok: true, ...r };
});

// ── 站内消息（收件箱） ──────────────────────────────────────────────────
// 只读本收件人的消息。越权读别人的消息会泄露录取结果与联系方式，
// 所以所有查询都带 recipient_id 条件，不靠上层判断。
router.get('/api/my/messages', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const onlyUnread = ctx.query.onlyUnread === '1' || ctx.query.onlyUnread === 'true';
  return {
    ok: true,
    items: listInbox(db, ctx.user, { onlyUnread }),
    unread: unreadCount(db, ctx.user)
  };
});

router.post('/api/my/messages/read', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const body = await readJson(ctx.req);
  return { ok: true, ...markRead(db, ctx.user, { ids: body.ids }) };
});

router.post('/api/my/messages/:id/read', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const item = readOne(db, ctx.user, { id: ctx.params.id });
  if (!item) throw new AppError('MESSAGE_NOT_FOUND', '没有这条消息', 404);
  return { ok: true, item };
});

// ── 学生端：我的劳动时、申请活动 ────────────────────────────────────────
router.get('/api/hours/mine', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  return { ok: true, ...myHours(db, ctx.user) };
});

router.get('/api/reviewers', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  return { ok: true, items: listReviewers(db) };
});

// 指导老师候选：不是审核角色，只在需要调整场地时间时被征询同意
router.get('/api/staff', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  return { ok: true, items: listTeachers(db) };
});

// ── 草稿：保存服务 ──────────────────────────────────────────────────────
// 草稿不校验完整性（允许半截），只有提交那一步才做全量校验。
router.get('/api/drafts/plan', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  return { ok: true, ...loadDraft(db, ctx.user, { applicationId: ctx.query.applicationId ?? null }) };
});

router.put('/api/drafts/plan', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const body = await readJson(ctx.req);
  return { ok: true, ...saveDraft(db, ctx.user, {
    applicationId: body.applicationId ?? null,
    payload: body.payload
  }) };
});

router.del('/api/drafts/plan', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  return { ok: true, ...clearDraft(db, ctx.user, { applicationId: ctx.query.applicationId ?? null }) };
});

router.post('/api/applications', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const body = await readJson(ctx.req, { maxBytes: 15 * 1024 * 1024 });
  body.uploadRoot = UPLOAD_ROOT;
  return { ok: true, ...submitPlan(db, ctx.user, body) };
});

router.get('/api/my/applications', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  return { ok: true, items: myApplicationList(db, ctx.user) };
});

// 申请详情：申请人看自己的、审核员看待他处理的那一版、管理员可查阅
router.get('/api/applications/:id', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  return { ok: true, item: applicationDetail(db, ctx.user, Number(ctx.params.id)) };
});

router.get('/api/application-plan-template', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  let buf;
  try { buf = fs.readFileSync(TEMPLATE_FILE); }
  catch { throw new AppError('TEMPLATE_NOT_FOUND', '活动方案模板暂不可用', 404); }
  ctx.res.writeHead(200, {
    'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'Content-Length': buf.length,
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent('2026大湾区大学学生活动策划方案-模版.docx')}`,
    'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff'
  });
  ctx.res.end(buf);
  return undefined;
});

router.get('/api/applications/:id/plan-file', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const item = applicationDetail(db, ctx.user, Number(ctx.params.id));
  if (!item.planAttachment) throw new AppError('PLAN_FILE_NOT_FOUND', '当前方案没有附件', 404);
  const found = planFileForVersion(db, UPLOAD_ROOT, item.planVersionId);
  if (!found || found.row.id !== item.planAttachment.id) throw new AppError('PLAN_FILE_NOT_FOUND', '方案附件不存在', 404);
  let buf;
  try { buf = fs.readFileSync(found.abs); } catch { throw new AppError('PLAN_FILE_GONE', '方案附件已不在服务器上', 404); }
  ctx.res.writeHead(200, {
    'Content-Type': found.row.mime || 'application/octet-stream',
    'Content-Length': buf.length,
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(found.row.file_name)}`,
    'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff'
  });
  ctx.res.end(buf);
  return undefined;
});

// 撤回：全部通过之前申请人可撤（博士 2026-12-14 指出此前没有入口）
router.post('/api/applications/:id/withdraw', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const body = await readJson(ctx.req);
  return { ok: true, ...withdrawPlan(db, ctx.user, {
    applicationId: Number(ctx.params.id),
    expectedVersion: Number(body.expectedVersion),
    reason: body.reason ?? null
  }) };
});

// 发布：只有两级审核都通过才允许；发布后内容锁定
router.post('/api/applications/:id/publish', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const body = await readJson(ctx.req, { maxBytes: 8 * 1024 * 1024 });
  const qrChoices = body.qrChoices;
  if (!qrChoices || ['worker', 'participant'].some((kind) => !['upload', 'none'].includes(qrChoices[kind]))) {
    throw new AppError('QR_CHOICE_REQUIRED', '发布前必须分别选择工作人员群码和参与者群码：上传或不上传', 400);
  }
  body.qrChoices = qrChoices;
  body.applicationId = Number(ctx.params.id);
  body.uploadRoot = UPLOAD_ROOT;
  return { ok: true, ...publishPlan(db, ctx.user, body) };
});

// 修改：已发布只能改时间与地点，改完重新走两级审核
router.post('/api/applications/:id/revision/start', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const body = await readJson(ctx.req);
  return { ok: true, ...startRevisionPlan(db, ctx.user, {
    applicationId: Number(ctx.params.id), expectedVersion: Number(body.expectedVersion)
  }) };
});

router.post('/api/applications/:id/revision/submit', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const body = await readJson(ctx.req, { maxBytes: 15 * 1024 * 1024 });
  body.uploadRoot = UPLOAD_ROOT;
  return { ok: true, ...submitRevisionPlan(db, ctx.user, {
    applicationId: Number(ctx.params.id),
    expectedVersion: Number(body.expectedVersion),
    body
  }) };
});

router.post('/api/applications/:id/revision/cancel', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const body = await readJson(ctx.req);
  return { ok: true, ...cancelRevisionPlan(db, ctx.user, {
    applicationId: Number(ctx.params.id), expectedVersion: Number(body.expectedVersion)
  }) };
});

// 恢复撤回：回到撤回时的状态，原本那一关的待办重新打开
router.post('/api/applications/:id/restore', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const body = await readJson(ctx.req);
  return { ok: true, ...restorePlan(db, ctx.user, {
    applicationId: Number(ctx.params.id),
    expectedVersion: Number(body.expectedVersion)
  }) };
});

// 补正重提：被打回后改完再交，回到被打回的那一关
router.post('/api/applications/:id/resubmit', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const body = await readJson(ctx.req, { maxBytes: 15 * 1024 * 1024 });
  body.uploadRoot = UPLOAD_ROOT;
  return { ok: true, ...resubmitPlan(db, ctx.user, {
    applicationId: Number(ctx.params.id),
    expectedVersion: Number(body.expectedVersion),
    body
  }) };
});

// ── 审核端 ──────────────────────────────────────────────────────────────
router.get('/api/reviews/pending', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  return { ok: true, items: pendingReviewList(db, ctx.user) };
});

router.post('/api/applications/:id/review', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const body = await readJson(ctx.req);
  const r = review(db, ctx.user, {
    applicationId: Number(ctx.params.id),
    action: body.action,
    reason: body.reason ?? null,
    expectedVersion: Number(body.expectedVersion)
  });
  return { ok: true, ...r };
});

// ── 负责人端：名单与两轮分配 ────────────────────────────────────────────
router.get('/api/manage/activities', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  return { ok: true, items: myManagedActivities(db, ctx.user) };
});

router.get('/api/manage/activities/:id/enrollments', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  return { ok: true, item: activityEnrollments(db, ctx.user, Number(ctx.params.id)) };
});

router.post('/api/enrollments/:id/eligibility', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const body = await readJson(ctx.req);
  throw new AppError('RECRUITMENT_REVIEW_DISABLED', '报名已改为学生自主报名，系统按先来先得即时录取', 410);
});

// 生成预览：只落建议名单，不改录取状态
router.post('/api/manage/activities/:id/preview', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  throw new AppError('RECRUITMENT_REVIEW_DISABLED', '报名已改为学生自主报名，系统按先来先得即时录取', 410);
});

// 公布：整批一次提交，失败则整批不生效
router.post('/api/manage/activities/:id/preview/:previewId/confirm', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  throw new AppError('RECRUITMENT_REVIEW_DISABLED', '报名已改为学生自主报名，系统按先来先得即时录取', 410);
});

// 名单公布后：对未录取的候补工作人员提出岗位调剂（学生须自己接受）
router.get('/api/manage/activities/:id/invitations', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  return { ok: true, items: activityInvitations(db, ctx.user, Number(ctx.params.id)) };
});

router.post('/api/manage/activities/:id/invitations', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const body = await readJson(ctx.req);
  throw new AppError('RECRUITMENT_REVIEW_DISABLED', '岗位调剂已取消，请由学生自主选择岗位报名', 410);
});

router.post('/api/invitations/:id/revoke', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const body = await readJson(ctx.req);
  return { ok: true, ...revokeInvitationFor(db, ctx.user, {
    invitationId: Number(ctx.params.id),
    reason: body.reason
  }) };
});

// ── 签到接入状态与补正 ─────────────────────────────────────────────────
// 签到事实的来源只有两条：现场扫码（source='web'）与签到表导入（source='csv'）。
// 外部 HMAC 接入（小程序/设备直连）已移除——站内扫码替代了它。
router.get('/api/admin/ingest/status', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  return { ok: true, ...ingestStatus(db, ctx.user, { limit: Number(ctx.query.limit) || 20 }) };
});

router.post('/api/admin/ingest/remap', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const body = await readJson(ctx.req);
  return { ok: true, ...remapUnmapped(db, ctx.user, { activityId: body.activityId ? Number(body.activityId) : null }) };
});

// 签到表导入：只在管理员端开放，用于收录历史/存量签到数据（如网站上线前已有的纸质签到表）。
// 负责人页不再提供导入入口；负责人现场签到走站内扫码。
router.post('/api/admin/attendance/import', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const body = await readJson(ctx.req);
  return {
    ok: true,
    ...importAttendanceCsv(db, ctx.user, {
      activityId: Number(body.activityId),
      text: body.text,
      dryRun: body.dryRun === true
    })
  };
});

// ── 站内扫码签到 ────────────────────────────────────────────────────────
// 负责人取现场签到二维码（60 秒一档，带 HMAC 签名）
router.get('/api/manage/activities/:id/checkin/ticket', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  return { ok: true, ...checkinTicket(db, ctx.user, {
    activityId: Number(ctx.params.id),
    origin: ctx.query.origin ?? null
  }) };
});

// 负责人查看本活动尚未签到的工作人员与参与者（仅该活动负责人本人）
router.get('/api/manage/activities/:id/checkin/roster', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  return { ok: true, ...checkinRoster(db, ctx.user, { activityId: Number(ctx.params.id) }) };
});

// 负责人覆盖单个活动的签到/签退窗口（受管理员 checkin.max_window 上限约束）
router.post('/api/manage/activities/:id/checkin/window', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const body = await readJson(ctx.req);
  return { ok: true, ...setActivityCheckinWindow(db, ctx.user, {
    activityId: Number(ctx.params.id),
    openBefore: body.openBefore,
    openAfter: body.openAfter,
    closeBefore: body.closeBefore,
    closeAfter: body.closeAfter
  }) };
});

// 学生执行签到/签退。签到只能靠扫码：二维码票据是「从现场扫码」的唯一凭证，
// 必须带 tick/sign 并通过校验，否则拒绝——手动点按钮的入口已取消。
// kind 传 'auto'（或不传）：没签到就签到，已签到就签退，一个码管到底。
router.post('/api/checkin', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const body = await readJson(ctx.req);
  if (!body.tick || !body.sign) {
    throw new AppError('BAD_TICKET', '请从现场二维码扫码签到', 401);
  }
  verifyCheckinTicket(db, {
    activityId: body.activityId,
    tick: body.tick,
    sign: body.sign
  });
  return { ok: true, ...doCheckin(db, ctx.user, { activityId: Number(body.activityId), kind: body.kind || 'auto' }) };
});

// 学生端：我当前能签到/签退的活动列表
router.get('/api/my/checkin', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  return { ok: true, items: myCheckinable(db, ctx.user) };
});

// ── 网页反馈问卷 ────────────────────────────────────────────────────────
// 除管理员外所有已登录账号可提交，可多次提交；匿名提交由服务端决定是否存账号。
router.post('/api/feedback', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const body = await readJson(ctx.req);
  return { ok: true, ...submitFeedback(db, ctx.user, body) };
});

// 管理台：反馈列表（仅管理员）
router.get('/api/admin/feedback', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  return { ok: true, ...listFeedback(db, ctx.user) };
});

// ── 规则配置 ────────────────────────────────────────────────────────────
router.get('/api/admin/rules', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  return { ok: true, items: listRules(db, ctx.user) };
});

router.post('/api/admin/rules/update', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const body = await readJson(ctx.req);
  return { ok: true, ...updateRule(db, ctx.user, { key: body.key, value: body.value }) };
});

router.post('/api/admin/rules/reset', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const body = await readJson(ctx.req);
  return { ok: true, ...resetRule(db, ctx.user, { key: body.key }) };
});

// ── 管理台 ──────────────────────────────────────────────────────────────
router.get('/api/admin/overview', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  return { ok: true, ...adminOverview(db, ctx.user) };
});

// 账号清单：统计卡片点进去的详情页，只给到人名 + 学号 + 角色 + 状态
router.get('/api/admin/users', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const scope = ctx.query.scope ?? 'all';
  return { ok: true, ...adminListUsers(db, ctx.user, { scope }) };
});

router.post('/api/admin/users/:id/office', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const body = await readJson(ctx.req);
  return { ok: true, ...setOfficePermission(db, ctx.user, {
    userId: Number(ctx.params.id), enabled: body.enabled
  }) };
});

// 管理员重置指定账号密码：回到统一初始密码，对方下次登录后强制自己改密。
// 管理员不输入新密码——密码由被重置的账号本人登录后设置。
router.post('/api/admin/users/:id/password', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const r = resetPasswordByAdmin(db, ctx.user, {
    userId: Number(ctx.params.id),
    newPassword: DEMO_PASSWORD
  });
  return { ok: true, ...r, initialPassword: DEMO_PASSWORD };
});

// 名册导入：整份校验，任何一行不合格则整份不写库。
// 支持两种来源：text（CSV 文本）或 bufferBase64（xlsx 文件的 base64）。
router.post('/api/admin/roster/import', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const body = await readJson(ctx.req, { maxBytes: 20 * 1024 * 1024 });
  const buffer = body.bufferBase64 ? Buffer.from(body.bufferBase64, 'base64') : null;
  return { ok: true, ...importRoster(db, ctx.user, {
    text: body.text ?? null, buffer, dryRun: body.dryRun === true,
    includeGrade: body.includeGrade === true, includeGender: body.includeGender === true
  }) };
});

// 老师账号导入：工号九位，管理员通道。支持 CSV 文本或 xlsx base64。
router.post('/api/admin/teachers/import', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const body = await readJson(ctx.req, { maxBytes: 20 * 1024 * 1024 });
  const buffer = body.bufferBase64 ? Buffer.from(body.bufferBase64, 'base64') : null;
  return { ok: true, ...importTeachers(db, ctx.user, { text: body.text ?? null, buffer, dryRun: body.dryRun === true }) };
});

// 导出可选列清单：前端把表格标题做成多选
router.get('/api/admin/export/columns', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  return { ok: true, detail: detailColumns(), summary: summaryColumns() };
});

// 年级列表：导出筛选用
router.get('/api/admin/grades', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  return { ok: true, items: exportGrades(db) };
});

// 导出筛选选项：学年来自正式劳动时记录，活动类型来自活动分类表
router.get('/api/admin/export/options', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  return { ok: true, ...exportOptions(db, ctx.user) };
});

// ── 异常申报（负责人提交 / 管理员审核） ────────────────────────────────
// 图片随请求体一起上来（base64），所以这条路由单独放宽上限：
// 3 张 × 3MB × 4/3 ≈ 12MB，留 2MB 余量给文字。
const REPORT_BODY_LIMIT = MAX_IMAGES * MAX_IMAGE_BYTES * 1.34 + 2 * 1024 * 1024;

router.post('/api/manage/activities/:id/reports', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const body = await readJson(ctx.req, { maxBytes: REPORT_BODY_LIMIT });
  return { ok: true, item: createReport(db, UPLOAD_ROOT, ctx.user, {
    activityId: Number(ctx.params.id),
    type: body.type,
    narrative: body.narrative,
    people: body.people,
    periodStart: body.periodStart ?? null,
    periodEnd: body.periodEnd ?? null,
    images: body.images
  }) };
});

router.get('/api/manage/activities/:id/reports', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  return { ok: true, items: listForActivity(db, UPLOAD_ROOT, ctx.user, Number(ctx.params.id)) };
});

// 申报草稿：只存文字与选择，图片提交时再选
router.get('/api/drafts/report', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  return { ok: true, ...loadReportDraft(db, ctx.user, { activityId: Number(ctx.query.activityId) }) };
});

router.put('/api/drafts/report', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const body = await readJson(ctx.req);
  return { ok: true, ...saveReportDraft(db, ctx.user, {
    activityId: Number(body.activityId), payload: body.payload
  }) };
});

router.del('/api/drafts/report', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  return { ok: true, ...clearReportDraft(db, ctx.user, { activityId: Number(ctx.query.activityId) }) };
});

router.get('/api/students/lookup', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  return { ok: true, ...lookupStudent(db, ctx.user, { studentNo: ctx.query.studentNo }) };
});

router.get('/api/my/reports', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  return { ok: true, items: listForStudent(db, UPLOAD_ROOT, ctx.user) };
});

router.get('/api/reports/:id', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  return { ok: true, item: reportDetail(db, UPLOAD_ROOT, ctx.user, Number(ctx.params.id)) };
});

// 取图：每次都验身份，不做静态直链
router.get('/api/reports/:id/evidence/:eid', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const reportId = Number(ctx.params.id);
  const found = evidenceFile(db, UPLOAD_ROOT, Number(ctx.params.eid));
  if (!found || found.row.report_id !== reportId) {
    throw new AppError('EVIDENCE_NOT_FOUND', '图片不存在或已删除', 404);
  }
  // 先确认这个人能看这份申报，再发文件
  reportDetail(db, UPLOAD_ROOT, ctx.user, reportId);

  let buf;
  try { buf = fs.readFileSync(found.abs); }
  catch { throw new AppError('EVIDENCE_GONE', '图片文件已不在磁盘上', 404); }
  ctx.res.writeHead(200, {
    'Content-Type': found.mime,
    'Content-Length': buf.length,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  ctx.res.end(buf);
  return undefined; // 已经自己写了响应
});

router.get('/api/admin/reports', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  return { ok: true, items: listForAdmin(db, UPLOAD_ROOT, ctx.user, { status: ctx.query.status ?? null }) };
});

router.post('/api/admin/reports/:id/decision', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const body = await readJson(ctx.req);
  return { ok: true, ...decideReport(db, UPLOAD_ROOT, ctx.user, {
    reportId: Number(ctx.params.id),
    action: body.action,
    note: body.note ?? null,
    expectedVersion: body.expectedVersion === undefined ? undefined : Number(body.expectedVersion)
  }) };
});

// 批量审核异常申报：勾选多份一次性通过/驳回（学工在「待我审核」版面用）
router.post('/api/reports/decision/batch', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const body = await readJson(ctx.req);
  return { ok: true, ...decideReportsBatch(db, UPLOAD_ROOT, ctx.user, {
    reportIds: body.reportIds,
    action: body.action,
    note: body.note ?? null
  }) };
});

router.get('/api/admin/roster', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  return { ok: true, ...rosterSummary(db, ctx.user) };
});

// ── 参与记录与批准 ──────────────────────────────────────────────────────
router.get('/api/admin/records/activities', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  return { ok: true, items: listEndedActivities(db, ctx.user) };
});

router.post('/api/admin/records/generate', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const body = await readJson(ctx.req);
  return { ok: true, ...generateDrafts(db, ctx.user, Number(body.activityId)) };
});

router.get('/api/admin/records', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  return {
    ok: true,
    items: listRecords(db, ctx.user, {
      status: ctx.query.status ?? 'submitted',
      activityId: ctx.query.activityId ? Number(ctx.query.activityId) : null
    })
  };
});

router.post('/api/admin/records/approve', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const body = await readJson(ctx.req);
  return { ok: true, ...approveRecords(db, ctx.user, {
    participationIds: body.participationIds,
    note: body.note ?? null
  }) };
});

// 批量导入劳动时（「签到接入」版面 = 补录过往学时，不是签到记录）
router.post('/api/admin/hours/import', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const body = await readJson(ctx.req, { maxBytes: 20 * 1024 * 1024 });
  const buffer = body.bufferBase64 ? Buffer.from(body.bufferBase64, 'base64') : null;
  return { ok: true, ...importHoursBatch(db, ctx.user, {
    title: body.title,
    workDate: body.workDate,
    hours: body.hours,
    text: body.text ?? null,
    buffer
  }) };
});

// 导出 CSV：范围由管理员或学工手选，只含已正式记录的条目
router.get('/api/admin/export', async (ctx) => {
  if (!ctx.user) throw new AppError('UNAUTHENTICATED', '请先登录', 401);
  const kind = ctx.query.kind === 'detail' ? 'detail' : 'summary';
  const filters = {
    year: ctx.query.year ?? null,
    grade: ctx.query.grade ?? null,
    className: ctx.query.className ?? null,
    activityId: ctx.query.activityId ?? null,
    activityType: ctx.query.activityType ?? null,
    source: ctx.query.source ?? null
  };
  // 列多选：?columns=name,studentNo,grade 逗号分隔；不传 = 全部列
  const columns = ctx.query.columns
    ? String(ctx.query.columns).split(',').map((s) => s.trim()).filter(Boolean)
    : null;

  // xlsx：一个文件两张表（汇总 + 明细）。CSV 那边只能一个文件一张表，
  // 所以这边不是 kind 的二选一，而是两种都给。
  if (ctx.query.format === 'xlsx') {
    const wb = buildWorkbook(db, ctx.user, filters, columns);
    const name = fileNameOf('ledger', wb.filters, 'xlsx');
    ctx.res.writeHead(200, {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Length': wb.buffer.length,
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
      'Cache-Control': 'no-store'
    });
    ctx.res.end(wb.buffer);
    return undefined;
  }

  const built = kind === 'detail' ? buildDetail(db, ctx.user, filters, columns) : buildSummary(db, ctx.user, filters, columns);
  const csv = toCsv(built);
  const name = fileNameOf(kind, built.filters);
  ctx.res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Length': Buffer.byteLength(csv),
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
    'Cache-Control': 'no-store'
  });
  ctx.res.end(csv);
  return undefined;
});

// ── 静态文件 ────────────────────────────────────────────────────────────
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2'
};

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  const target = path.resolve(publicDir, `.${rel}`);

  // 路径穿越防护：解析后必须仍在 public 目录内
  if (!target.startsWith(publicDir + path.sep) && target !== publicDir) {
    sendHtml(res, 403, '<!doctype html><meta charset="utf-8"><p>禁止访问</p>');
    return true;
  }
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) return false;

  const ext = path.extname(target).toLowerCase();
  const body = fs.readFileSync(target);
  res.writeHead(200, {
    'Content-Type': MIME[ext] ?? 'application/octet-stream',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; object-src 'none'"
  });
  res.end(body);
  return true;
}

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  let pathname = '/';
  try {
    const url = new URL(req.url, 'http://localhost');
    pathname = decodeURIComponent(url.pathname);

    const cookies = parseCookies(req.headers.cookie);
    const token = cookies.sid ?? null;
    const resolved = token ? resolveSession(db, token) : null;

    const ctx = { req, res, db, token, user: resolved?.user ?? null };

    // 首登未改密时，除查看自己、改密、退出外，其它接口一律拒绝。
    // 只在界面上拦是不够的——直接调接口就绕过去了。
    // 演示阶段由规则 security.force_password_change 关闭（博士 2026-12-14），正式上线可打开。
    if (db.rule('security.force_password_change') === true
      && ctx.user?.mustChangePassword && pathname.startsWith('/api/')) {
      const allowed = ['/api/me', '/api/me/password', '/api/auth/logout'];
      if (!allowed.includes(pathname)) {
        throw new AppError('MUST_CHANGE_PASSWORD', '请先修改初始密码', 403);
      }
    }

    const result = await router.handle(ctx);
    // 发图片这类接口自己写了响应头，不能再套一层 JSON
    if (res.headersSent) return;
    if (result !== undefined) {
      sendJson(res, 200, result);
      return;
    }

    if (req.method === 'GET') {
      // 单页应用：未命中的前端路由回 index.html，由前端自己渲染
      if (serveStatic(req, res, pathname)) return;
      if (!pathname.startsWith('/api/')) {
        if (serveStatic(req, res, '/')) return;
      }
    }

    if (pathname.startsWith('/api/')) {
      throw new AppError('NOT_FOUND', '接口不存在', 404);
    }
    sendHtml(res, 404, '<!doctype html><meta charset="utf-8"><p>页面不存在</p>');
  } catch (err) {
    if (!(err instanceof AppError)) {
      console.error(`[${new Date().toISOString()}] ${req.method} ${pathname} 未处理异常：`, err);
    }
    if (!res.headersSent) sendError(res, err);
    else res.end();
  } finally {
    const ms = Date.now() - started;
    if (pathname.startsWith('/api/')) {
      console.log(`${req.method} ${pathname} ${res.statusCode} ${ms}ms`);
    }
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`GBU 劳动时平台已启动`);
  console.log(`  环境：${DATA_ENV}  数据库：${DB_FILE}`);
  console.log(`  Node：${process.version}  端口：${PORT}`);
  console.log(`  健康检查：http://127.0.0.1:${PORT}/healthz`);
});

function shutdown(signal) {
  console.log(`收到 ${signal}，正在关闭…`);
  server.close(() => {
    try { db.close(); } catch { /* 已关闭 */ }
    process.exit(0);
  });
  // 兜底：10 秒内没关完就强退，避免容器挂住
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
