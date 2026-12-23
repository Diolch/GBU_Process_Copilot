// 活动申请与审批：状态机
// 现行流程（2026-12-11）：
//   提交 → 一级审核 → 学工审核 → 待发布
// 三条出口：
//   打回（return）  原因必填，回到本关，重提仍回本关，此前通过的关卡结果保留
//   终止（terminate）两级审核人都有权，原因必填，此后不可审核、不可发布
//   撤销（withdraw） 申请人本人在全部通过之前可撤
// 所有写操作在事务内完成；状态变更带期望版本，避免旧页面覆盖新结果。

import { ensure, fail, nowIso } from '../core/db.mjs';

const STAGE_ORDER = ['first', 'office'];

export function hasRole(db, userId, role) {
  return !!db.one('SELECT 1 FROM user_roles WHERE user_id = ? AND role = ?', userId, role);
}

/**
 * 授予负责人身份：申请审核通过后，申请人成为活动负责人（owner）。
 * 博士 2026-12-16：「学生账号在活动申请审核通过后才有 owner 权限」。
 * 用 NOT EXISTS 保证重复授予不会写出两行角色。
 */
export function grantOwner(db, userId) {
  db.run(
    `INSERT INTO user_roles(user_id, role, granted_at)
     SELECT ?, 'owner', ?
      WHERE NOT EXISTS (SELECT 1 FROM user_roles WHERE user_id = ? AND role = 'owner')`,
    userId, nowIso(), userId
  );
}

/** 教师资格不由 office/reviewer 角色替代。 */
export function isTeacher(db, userId) {
  return !!db.one("SELECT 1 FROM users u WHERE u.id = ? AND (u.role_type = 'teacher' OR EXISTS (SELECT 1 FROM user_roles r WHERE r.user_id = u.id AND r.role = 'teacher'))", userId);
}

export function validateGuideTeacher(db, payload) {
  const id = payload?.guide_teacher_id;
  ensure(Number.isInteger(id) && id > 0, '必须选择指导老师', 400, 'GUIDE_REQUIRED');
  ensure(db.one("SELECT 1 FROM users WHERE id = ? AND status = 'active'", id), '所选指导老师不存在或已停用', 400, 'GUIDE_NOT_FOUND');
  ensure(isTeacher(db, id), '所选用户不是教师账号', 400, 'GUIDE_NOT_TEACHER');
  return id;
}

function validateReviewer(db, id) {
  const user = db.one('SELECT status FROM users WHERE id = ?', id);
  ensure(user, '所选审核人不存在', 400, 'REVIEWER_NOT_FOUND');
  ensure(user.status === 'active', '所选审核人当前不可用');
  ensure(isTeacher(db, id), '所选用户不具备一级审核权限（必须为教师账号）', 400, 'REVIEWER_NOT_AUTHORIZED');
}

export function submissionStage(db, actor) {
  if (hasRole(db, actor.id, 'office') || hasRole(db, actor.id, 'admin')) return 'approved';
  if (hasRole(db, actor.id, 'teacher') || hasRole(db, actor.id, 'reviewer')) return 'office';
  return 'first';
}

function loadApplication(db, applicationId) {
  const app = db.one('SELECT * FROM applications WHERE id = ?', applicationId);
  ensure(app, '申请不存在', 404, 'APPLICATION_NOT_FOUND');
  return app;
}

function pendingStep(db, applicationId) {
  return db.one(
    `SELECT * FROM review_steps
      WHERE application_id = ? AND status = 'pending'
      ORDER BY id DESC LIMIT 1`,
    applicationId
  );
}

function latestVersionNo(db, applicationId) {
  const row = db.one('SELECT MAX(version) AS v FROM application_versions WHERE application_id = ?', applicationId);
  return row?.v ?? 0;
}

function assertOwner(app, actor) {
  ensure(app.owner_id === actor.id, '只能操作自己的申请', 403, 'NOT_OWNER');
}

/** 提交申请：创建申请、方案版本与第一关待办。一件事，一个事务。 */
export function submitApplication(db, actor, input) {
  const { title, categoryCode = null, payload, reviewerId, requestKey } = input;
  ensure(typeof title === 'string' && title.trim(), '活动主题不能为空');
  ensure(payload && typeof payload === 'object', '缺少方案内容');
  validateGuideTeacher(db, payload);
  const stage = submissionStage(db, actor);
  ensure(reviewerId !== actor.id, '不能选择自己作为审核人', 400, 'SELF_REVIEW');
  if (stage === 'first') {
    ensure(Number.isInteger(reviewerId), '必须选择一级审核人');
  }

  // 幂等：同一请求键只产生一份申请
  if (requestKey) {
    const seen = db.one('SELECT response FROM request_keys WHERE key = ?', requestKey);
    if (seen) return JSON.parse(seen.response);
  }

  return db.tx(() => {
    if (stage === 'first') {
      validateReviewer(db, reviewerId);
    }

    const at = nowIso();
    const app = db.run(
      `INSERT INTO applications(owner_id, title, category_code, current_stage, version, created_at, updated_at)
       VALUES(?,?,?,?, 1, ?, ?)`,
      actor.id, title.trim(), categoryCode, stage, at, at
    );
    const applicationId = Number(app.lastInsertRowid);

    const ver = db.run(
      `INSERT INTO application_versions(application_id, version, payload, submitted_by, submitted_at)
       VALUES(?, 1, ?, ?, ?)`,
      applicationId, JSON.stringify(payload), actor.id, at
    );
    const versionId = Number(ver.lastInsertRowid);

    if (stage !== 'approved') db.run(
      `INSERT INTO review_steps(application_id, stage, version_id, reviewer_id, status)
       VALUES(?, ?, ?, ?, 'pending')`,
      applicationId, stage, versionId, stage === 'first' ? reviewerId : null
    );

    if (stage === 'approved') {
      grantOwner(db, actor.id);
      db.audit({ actorId: actor.id, action: 'application.review_exempt', targetType: 'application', targetId: applicationId, detail: { versionId, basis: 'office_or_admin' } });
    }
    db.audit({ actorId: actor.id, action: 'application.submit', targetType: 'application', targetId: applicationId, detail: { reviewerId } });

    input.onVersion?.({ applicationId, versionId, userId: actor.id });
    const result = { applicationId, version: 1, versionId, stage };
    if (requestKey) {
      db.run('INSERT INTO request_keys(key, user_id, endpoint, response, created_at) VALUES(?,?,?,?,?)',
        requestKey, actor.id, 'submitApplication', JSON.stringify(result), at);
    }
    return result;
  });
}

/** 审核动作：pass | return | terminate。 */
export function review(db, actor, input) {
  const { applicationId, action, reason = null, expectedVersion } = input;
  ensure(['pass', 'return', 'terminate'].includes(action), '未知的审核动作');

  return db.tx(() => {
    const app = loadApplication(db, applicationId);
    ensure(app.version === expectedVersion, '申请已被他人更新，请刷新后重试', 409, 'VERSION_CONFLICT');
    ensure(['first', 'office'].includes(app.current_stage),
      `申请当前状态是「${app.current_stage}」，不在审核环节`, 409, 'INVALID_STAGE');

    const stage = app.current_stage === 'first' ? 'first' : 'office';
    ensure(STAGE_ORDER.includes(stage));

    const step = pendingStep(db, applicationId);
    ensure(step && step.stage === stage, '当前没有待处理的审核节点', 409, 'NO_PENDING_STEP');

    // 权限：一级关只有被指定的那位能审；学工关由具备该角色的人处理
    if (stage === 'first') {
      ensure(step.reviewer_id === actor.id, '这不是分配给你的审核任务', 403, 'NOT_ASSIGNED');
    } else {
      ensure(hasRole(db, actor.id, 'office'), '当前身份不能处理学工审核', 403, 'NOT_AUTHORIZED');
    }

    ensure(reason == null || (typeof reason === 'string' && reason.length <= 250),
      '审核理由不能超过250字', 400, 'REASON_TOO_LONG');
    if (action === 'pass') {
      db.run("UPDATE review_steps SET status = 'passed', decided_at = ? WHERE id = ?", nowIso(), step.id);
    } else {
      // 打回与终止都必须给出原因，纯空白不合格
      ensure(typeof reason === 'string' && reason.trim().length > 0, '必须填写原因');
      db.run(`UPDATE review_steps SET status = ?, decided_at = ? WHERE id = ?`,
        action === 'return' ? 'returned' : 'terminated', nowIso(), step.id);
    }

    db.run('INSERT INTO review_actions(step_id, actor_id, action, reason, at) VALUES(?,?,?,?,?)',
      step.id, actor.id, action, reason?.trim() ?? null, nowIso());

    let nextStage = app.current_stage;
    if (action === 'pass') {
      if (stage === 'first') {
        // 已发布活动的「时间或地点」修改只走一级审核。
        // 依据：博士 2026-12-14「修改时间或场地只需要一级审核通过就行」。
        // 判定方式：这个申请已经有活动行 → 说明是发布后的修改；首发申请此时还没有活动。
        const hasActivity = !!db.one('SELECT 1 FROM activities WHERE application_id = ?', applicationId);
        if (hasActivity) {
          nextStage = 'approved';
        } else {
          nextStage = 'office';
          // 学工关不预指定人：具备该角色者均可处理
          db.run(
            `INSERT INTO review_steps(application_id, stage, version_id, reviewer_id, status)
             VALUES(?, 'office', ?, NULL, 'pending')`,
            applicationId, step.version_id
          );
        }
      } else {
        nextStage = 'approved';
      }
    } else if (action === 'return') {
      nextStage = stage === 'first' ? 'returned_first' : 'returned_office';
    } else {
      nextStage = 'terminated';
    }

    db.run('UPDATE applications SET current_stage = ?, version = version + 1, updated_at = ? WHERE id = ?',
      nextStage, nowIso(), applicationId);
    if (action === 'pass' && nextStage === 'approved') {
      // 审核通过 → 申请人成为活动负责人
      grantOwner(db, app.owner_id);
    }
    db.audit({ actorId: actor.id, action: `review.${action}`, targetType: 'application', targetId: applicationId, detail: { stage, reason: reason ?? null } });

    return { applicationId, stage: nextStage, version: app.version + 1 };
  });
}

/** 打回或撤回后编辑重提：回到原审核环节，保留历史记录。 */
export function resubmit(db, actor, input) {
  const { applicationId, payload, expectedVersion } = input;
  ensure(payload && typeof payload === 'object', '缺少方案内容');
  validateGuideTeacher(db, payload);

  return db.tx(() => {
    const app = loadApplication(db, applicationId);
    assertOwner(app, actor);
    ensure(app.version === expectedVersion, '申请已被更新，请刷新后重试', 409, 'VERSION_CONFLICT');
    ensure(['returned_first', 'returned_office', 'withdrawn'].includes(app.current_stage),
      '只有被打回或已撤回的申请可以编辑后重新提交', 409, 'INVALID_STAGE');

    const prior = app.current_stage === 'withdrawn' ? app.previous_stage : app.current_stage;
    const stage = prior === 'returned_first' ? 'first' : prior === 'returned_office' ? 'office' : prior;
    ensure(['first', 'office'].includes(stage), '找不到原审核环节，请联系管理员', 409, 'INVALID_STAGE');
    const at = nowIso();
    const nextVersion = latestVersionNo(db, applicationId) + 1;

    const ver = db.run(
      `INSERT INTO application_versions(application_id, version, payload, submitted_by, submitted_at)
       VALUES(?,?,?,?,?)`,
      applicationId, nextVersion, JSON.stringify(payload), actor.id, at
    );
    const versionId = Number(ver.lastInsertRowid);

    // 一级关沿用原审核人（同一人接着看），学工关不指定
    let reviewerId = null;
    if (stage === 'first') {
      const prev = db.one(
        "SELECT reviewer_id FROM review_steps WHERE application_id = ? AND stage = 'first' ORDER BY id DESC LIMIT 1",
        applicationId
      );
      reviewerId = prev?.reviewer_id ?? null;
      ensure(reviewerId, '缺少一级审核人，无法重新提交', 409, 'NO_REVIEWER');
      validateReviewer(db, reviewerId);
    }

    db.run(
      `INSERT INTO review_steps(application_id, stage, version_id, reviewer_id, status)
       VALUES(?,?,?,?, 'pending')`,
      applicationId, stage, versionId, reviewerId
    );

    db.run(`UPDATE applications SET title = ?, category_code = ?, current_stage = ?,
      previous_stage = NULL, version = version + 1, updated_at = ? WHERE id = ?`,
      payload.title?.trim() || app.title, payload.category ?? app.category_code, stage, at, applicationId);
    db.audit({ actorId: actor.id, action: 'application.resubmit', targetType: 'application', targetId: applicationId, detail: { version: nextVersion, stage } });

    input.onVersion?.({ applicationId, versionId, userId: actor.id,
      previousVersionId: previousPlanVersionId(db, applicationId, nextVersion) });
    return { applicationId, version: nextVersion, versionId, stage };
  });
}

/** 申请人撤销：全部通过之前都可撤。撤回时记下当时状态，供恢复用。 */
export function withdraw(db, actor, input) {
  const { applicationId, reason = null, expectedVersion } = input;
  return db.tx(() => {
    const app = loadApplication(db, applicationId);
    assertOwner(app, actor);
    ensure(app.version === expectedVersion, '申请已被更新，请刷新后重试', 409, 'VERSION_CONFLICT');
    ensure(!['approved', 'terminated', 'withdrawn'].includes(app.current_stage),
      '已通过或已结束的申请不能撤销', 409, 'INVALID_STAGE');

    const step = pendingStep(db, applicationId);
    const at = nowIso();
    if (step) {
      db.run("UPDATE review_steps SET status = 'returned', decided_at = ? WHERE id = ?", at, step.id);
      db.run("INSERT INTO review_actions(step_id, actor_id, action, reason, at) VALUES(?,?, 'withdraw', ?, ?)",
        step.id, actor.id, reason?.trim() ?? null, at);
    }
    db.run(
      `UPDATE applications
          SET previous_stage = current_stage, current_stage = 'withdrawn',
              version = version + 1, updated_at = ?
        WHERE id = ?`,
      at, applicationId
    );
    db.audit({ actorId: actor.id, action: 'application.withdraw', targetType: 'application', targetId: applicationId, detail: { from: app.current_stage } });
    return { applicationId, stage: 'withdrawn', version: app.version + 1 };
  });
}

/**
 * 恢复撤回的申请：回到撤回时的状态。
 * 若撤回时那一关原本有待办，恢复后重新变成待办——否则审核员收不到这份申请，
 * 申请人看到一个「在审核中」却永远没人处理的状态。
 */
export function restore(db, actor, input) {
  const { applicationId, expectedVersion } = input;
  return db.tx(() => {
    const app = loadApplication(db, applicationId);
    assertOwner(app, actor);
    ensure(app.version === expectedVersion, '申请已被更新，请刷新后重试', 409, 'VERSION_CONFLICT');
    ensure(app.current_stage === 'withdrawn', '只有已撤回的申请可以恢复', 409, 'INVALID_STAGE');
    ensure(app.previous_stage && app.previous_stage !== 'withdrawn',
      '没有可恢复的状态，请重新提交一份申请', 409, 'NO_PREVIOUS_STAGE');

    const at = nowIso();
    const step = db.one(
      `SELECT s.id FROM review_steps s
         JOIN review_actions a ON a.step_id = s.id
        WHERE s.application_id = ? AND a.action = 'withdraw'
        ORDER BY a.id DESC LIMIT 1`,
      applicationId
    );
    if (step) {
      db.run("UPDATE review_steps SET status = 'pending', decided_at = NULL WHERE id = ?", step.id);
    }

    db.run(
      `UPDATE applications
          SET current_stage = ?, previous_stage = NULL,
              version = version + 1, updated_at = ?
        WHERE id = ?`,
      app.previous_stage, at, applicationId
    );
    db.audit({
      actorId: actor.id, action: 'application.restore', targetType: 'application', targetId: applicationId,
      detail: { backTo: app.previous_stage, stepReopened: !!step }
    });
    return { applicationId, stage: app.previous_stage, version: app.version + 1, stepReopened: !!step };
  });
}

/** 我的申请列表：本人可见的申请与当前节点。 */
export function listMine(db, actor) {
  return db.all(
    `SELECT a.id, a.title, a.current_stage, a.version, a.updated_at,
            (SELECT COUNT(*) FROM application_versions v WHERE v.application_id = a.id) AS version_count,
            (SELECT s.reviewer_id FROM review_steps s
              WHERE s.application_id = a.id AND s.stage = 'first' ORDER BY s.id DESC LIMIT 1) AS first_reviewer_id
       FROM applications a
      WHERE a.owner_id = ?
      ORDER BY a.updated_at DESC`,
    actor.id
  );
}

/** 待我处理的审核任务。 */
export function listPendingFor(db, actor) {
  const rows = db.all(
    `SELECT s.id AS step_id, s.stage, s.application_id, a.title, a.version,
            v.version AS version_no, a.updated_at
       FROM review_steps s
       JOIN applications a ON a.id = s.application_id
       JOIN application_versions v ON v.id = s.version_id
      WHERE s.status = 'pending'
        AND ((s.stage = 'first' AND s.reviewer_id = ?)
             OR (s.stage = 'office' AND ? = 1))
      ORDER BY a.updated_at ASC`,
    actor.id, hasRole(db, actor.id, 'office') ? 1 : 0
  );
  return rows;
}

/** 取当前生效方案（最新版本）。 */
export function currentVersion(db, applicationId) {
  const row = db.one(
    'SELECT * FROM application_versions WHERE application_id = ? ORDER BY version DESC LIMIT 1',
    applicationId
  );
  if (!row) return null;
  return { ...row, payload: JSON.parse(row.payload) };
}

// ── 修改流程 ─────────────────────────────────────────────────────────────
// 博士 2026-12-11 20:40：
//   「如果在修改，就说明没有审核通过，没有审核通过，就不能发布活动。」
// 所以发起修改的同时，已发布的活动必须暂停展示——不能让学生在线上看到一个
// 正在被改、且当前版本未通过审核的活动。
// 修改稿通过两级审核后，再走一次发布，才重新上线。

const SUSPEND = 'suspended';

/** 发起修改：申请回到「修改中」，已发布活动转暂停展示。 */
export function startRevision(db, actor, input) {
  const { applicationId, expectedVersion } = input ?? {};
  return db.tx(() => {
    const app = loadApplication(db, applicationId);
    assertOwner(app, actor);
    ensure(app.version === expectedVersion, '申请已被他人更新，请刷新后重试', 409, 'VERSION_CONFLICT');
    ensure(['approved', 'published'].includes(app.current_stage),
      '只有已通过两级审核的申请才需要走修改流程；审核中的申请请先撤销或等审核结论',
      409, 'INVALID_STAGE');

    const act = db.one('SELECT * FROM activities WHERE application_id = ?', applicationId);
    if (act && act.status === 'published') {
      db.run('UPDATE activities SET status = ?, version = version + 1 WHERE id = ?', SUSPEND, act.id);
    }

    const at = nowIso();
    db.run("UPDATE applications SET current_stage = 'revising', version = version + 1, updated_at = ? WHERE id = ?",
      at, applicationId);
    db.audit({
      actorId: actor.id, action: 'application.start_revision', targetType: 'application', targetId: applicationId,
      detail: { activitySuspended: !!(act && act.status === 'published') }
    });
    return { applicationId, stage: 'revising', version: app.version + 1, activitySuspended: !!(act && act.status === 'published') };
  });
}

/** 提交修改稿：新版本从第一关重新审。一级审核人沿用上次那位，避免重新选人。 */
export function submitRevision(db, actor, input) {
  const { applicationId, payload, expectedVersion } = input ?? {};
  ensure(payload && typeof payload === 'object', '缺少方案内容');
  validateGuideTeacher(db, payload);

  return db.tx(() => {
    const app = loadApplication(db, applicationId);
    assertOwner(app, actor);
    ensure(app.version === expectedVersion, '申请已被更新，请刷新后重试', 409, 'VERSION_CONFLICT');
    ensure(app.current_stage === 'revising', '当前不处于修改中，无法提交修改稿', 409, 'INVALID_STAGE');

    const prev = db.one(
      "SELECT reviewer_id FROM review_steps WHERE application_id = ? AND stage = 'first' ORDER BY id DESC LIMIT 1",
      applicationId
    );
    const stage = submissionStage(db, actor);
    ensure(stage !== 'first' || prev?.reviewer_id, '缺少一级审核人，无法提交修改稿', 409, 'NO_REVIEWER');
    if (stage === 'first') validateReviewer(db, prev.reviewer_id);

    const at = nowIso();
    const nextVersion = latestVersionNo(db, applicationId) + 1;
    const ver = db.run(
      `INSERT INTO application_versions(application_id, version, payload, submitted_by, submitted_at)
       VALUES(?,?,?,?,?)`,
      applicationId, nextVersion, JSON.stringify(payload), actor.id, at
    );
    if (stage !== 'approved') db.run(
      `INSERT INTO review_steps(application_id, stage, version_id, reviewer_id, status)
       VALUES(?, ?, ?, ?, 'pending')`,
      applicationId, stage, Number(ver.lastInsertRowid), stage === 'first' ? prev.reviewer_id : null
    );
    db.run('UPDATE applications SET current_stage = ?, version = version + 1, updated_at = ? WHERE id = ?',
      stage, at, applicationId);

    if (stage === 'approved') db.audit({ actorId: actor.id, action: 'application.review_exempt', targetType: 'application', targetId: applicationId, detail: { versionId: Number(ver.lastInsertRowid), basis: 'office_or_admin' } });
    db.audit({
      actorId: actor.id, action: 'application.submit_revision', targetType: 'application', targetId: applicationId,
      detail: { version: nextVersion }
    });
    const versionId = Number(ver.lastInsertRowid);
    input.onVersion?.({ applicationId, versionId, userId: actor.id,
      previousVersionId: previousPlanVersionId(db, applicationId, nextVersion) });
    return { applicationId, version: nextVersion, versionId, stage };
  });
}

function previousPlanVersionId(db, applicationId, version) {
  return db.one('SELECT id FROM application_versions WHERE application_id = ? AND version < ? ORDER BY version DESC LIMIT 1',
    applicationId, version)?.id;
}

/** 放弃修改：撤销修改意图，活动恢复到修改前的已发布状态。 */
export function cancelRevision(db, actor, input) {
  const { applicationId, expectedVersion } = input ?? {};
  return db.tx(() => {
    const app = loadApplication(db, applicationId);
    assertOwner(app, actor);
    ensure(app.version === expectedVersion, '申请已被更新，请刷新后重试', 409, 'VERSION_CONFLICT');
    ensure(app.current_stage === 'revising', '当前不处于修改中', 409, 'INVALID_STAGE');

    const act = db.one('SELECT * FROM activities WHERE application_id = ?', applicationId);
    const back = act ? 'published' : 'approved';
    if (act && act.status === SUSPEND) {
      db.run("UPDATE activities SET status = 'published', version = version + 1 WHERE id = ?", act.id);
    }

    const at = nowIso();
    db.run('UPDATE applications SET current_stage = ?, version = version + 1, updated_at = ? WHERE id = ?',
      back, at, applicationId);
    db.audit({
      actorId: actor.id, action: 'application.cancel_revision', targetType: 'application', targetId: applicationId,
      detail: { backTo: back }
    });
    return { applicationId, stage: back, version: app.version + 1 };
  });
}
