-- GBU Process Copilot — schema v1
-- 术语约定：业务动作一律称「记录」（正式记录）；按钮称「批准并记录」。
-- 禁用词：入账 / 到账 / 发放 / 补报 / 申诉（界面与注释均不使用）。
-- 时间统一 TEXT，ISO8601 UTC；比较依赖字典序。

------------------------------------------------------------
-- A. 身份与会话
------------------------------------------------------------

CREATE TABLE users(
  id            INTEGER PRIMARY KEY,
  student_no    TEXT UNIQUE,                 -- 八位数字；管理员/教师可为空
  name          TEXT NOT NULL,
  class_name    TEXT,
  password_hash TEXT NOT NULL,               -- scrypt：algo$N$r$p$salt$hash
  must_change   INTEGER NOT NULL DEFAULT 1,  -- 1=首登必须改密（统一初始密码）
  status        TEXT NOT NULL DEFAULT 'active',  -- active | disabled
  -- 工作联系方式：只用于申请人与该审核员之间的流程沟通。
  -- 不展示给其他学生，不使用私人手机号；为空时界面提示「未提供」而非编造。
  work_email    TEXT,
  work_wechat   TEXT,
  contact_note  TEXT,                        -- 例如「工作日 9:00-17:00 回复」
  contact_public INTEGER NOT NULL DEFAULT 1,  -- 0 = 本人要求不展示联系方式
  created_at    TEXT NOT NULL,
  last_login_at TEXT
);
CREATE INDEX ix_users_class ON users(class_name);

CREATE TABLE user_roles(
  id          INTEGER PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id),
  role        TEXT NOT NULL,       -- student|owner|reviewer|office|admin
                                   -- admin 负责劳动时批准、名册、导出、配置
                                   -- teacher 预留未启用（2026-12-11 定为管理员批准）
  scope_class TEXT,                -- 可空；限定可作用的班级范围
  granted_by  INTEGER REFERENCES users(id),
  granted_at  TEXT NOT NULL
);
CREATE UNIQUE INDEX ux_user_roles ON user_roles(user_id, role, IFNULL(scope_class, ''));

CREATE TABLE sessions(
  token_hash TEXT PRIMARY KEY,     -- 只存哈希，不存明 token
  user_id    INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen  TEXT,
  ip         TEXT,
  ua         TEXT
);
CREATE INDEX ix_sessions_user ON sessions(user_id);
CREATE INDEX ix_sessions_exp  ON sessions(expires_at);

CREATE TABLE login_attempts(
  id         INTEGER PRIMARY KEY,
  student_no TEXT NOT NULL,
  ok         INTEGER NOT NULL,
  ip         TEXT,
  at         TEXT NOT NULL
);
CREATE INDEX ix_attempts_no ON login_attempts(student_no, at);
CREATE INDEX ix_attempts_ip ON login_attempts(ip, at);

CREATE TABLE password_resets(
  id       INTEGER PRIMARY KEY,
  user_id  INTEGER NOT NULL REFERENCES users(id),
  by_admin INTEGER NOT NULL REFERENCES users(id),
  reason   TEXT,
  at       TEXT NOT NULL
);

------------------------------------------------------------
-- B. 配置：活动分类 + 规则注册表
------------------------------------------------------------

-- 分类不写死枚举。此表为空时，界面不出现「活动分类」筛选项。
CREATE TABLE categories(
  code    TEXT PRIMARY KEY,
  name    TEXT NOT NULL,
  kind    TEXT NOT NULL DEFAULT 'activity',  -- activity | school_batch
  sort    INTEGER NOT NULL DEFAULT 100,
  enabled INTEGER NOT NULL DEFAULT 1
);

-- 规则注册表：任何业务数值不得硬编码。
-- status: confirmed（有依据已确认）| product_default（可调整的产品默认）| unconfirmed（未定）
CREATE TABLE rules(
  key        TEXT PRIMARY KEY,
  value      TEXT,                  -- JSON 或标量；未定时可为 NULL
  status     TEXT NOT NULL,
  source     TEXT,                  -- 依据（卡号 / 日期 / 访谈转述）
  version    INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  updated_by INTEGER REFERENCES users(id)
);

------------------------------------------------------------
-- C. 活动申请与审批（09 / 10）
------------------------------------------------------------

CREATE TABLE applications(
  id           INTEGER PRIMARY KEY,
  owner_id     INTEGER NOT NULL REFERENCES users(id),
  title        TEXT NOT NULL,
  category_code TEXT REFERENCES categories(code),   -- 可空 = 未分类
  current_stage TEXT NOT NULL DEFAULT 'first',
                -- first            一级审核中
                -- office           学工审核中
                -- approved         全部通过 / 待发布
                -- published        已发布（activities 表已建行）
                -- returned_first   一级打回补正
                -- returned_office  学工打回补正
                -- terminated       审核员终止（取消本次申请）
                -- withdrawn        申请人撤销（全部通过前均可）
  version      INTEGER NOT NULL DEFAULT 1,          -- 乐观锁
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
CREATE INDEX ix_apps_owner ON applications(owner_id, updated_at);

CREATE TABLE application_versions(
  id             INTEGER PRIMARY KEY,
  application_id INTEGER NOT NULL REFERENCES applications(id),
  version        INTEGER NOT NULL,
  payload        TEXT NOT NULL,        -- 完整方案快照 JSON
  submitted_by   INTEGER NOT NULL REFERENCES users(id),
  submitted_at   TEXT NOT NULL,
  UNIQUE(application_id, version)
);

-- 两关：first（申报人选定的一级审核员）→ office（学工）
CREATE TABLE review_steps(
  id             INTEGER PRIMARY KEY,
  application_id INTEGER NOT NULL REFERENCES applications(id),
  stage          TEXT NOT NULL,        -- first | office
  version_id     INTEGER NOT NULL REFERENCES application_versions(id),
  reviewer_id    INTEGER REFERENCES users(id),
  status         TEXT NOT NULL DEFAULT 'pending',  -- pending|passed|returned|terminated
  decided_at     TEXT,
  UNIQUE(application_id, stage, version_id)
);

-- 审核动作。terminate（终止 = 取消本次申请）一级审核员与学工均有权执行；
-- 与 pass 不同，terminate 之后不能再发布，也不自动恢复。
CREATE TABLE review_actions(
  id       INTEGER PRIMARY KEY,
  step_id  INTEGER NOT NULL REFERENCES review_steps(id),
  actor_id INTEGER NOT NULL REFERENCES users(id),
  action   TEXT NOT NULL,             -- pass | return | terminate | withdraw
  reason   TEXT,                      -- return/terminate 必填，业务层强制
  at       TEXT NOT NULL
);

------------------------------------------------------------
-- D. 活动与发布（11）
------------------------------------------------------------

CREATE TABLE activities(
  id             INTEGER PRIMARY KEY,
  application_id INTEGER NOT NULL UNIQUE REFERENCES applications(id),
  owner_id       INTEGER NOT NULL REFERENCES users(id),
  category_code  TEXT REFERENCES categories(code),
  title          TEXT NOT NULL,
  content        TEXT,
  place          TEXT NOT NULL,        -- 发布必需
  start_at       TEXT NOT NULL,        -- 发布必需
  end_at         TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'draft',  -- draft|published|closed|cancelled
  version        INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX ix_act_place_time ON activities(place, start_at, end_at);
CREATE INDEX ix_act_status ON activities(status, start_at);

CREATE TABLE publications(
  id                  INTEGER PRIMARY KEY,
  activity_id         INTEGER NOT NULL REFERENCES activities(id),
  version             INTEGER NOT NULL,
  approved_version_id INTEGER NOT NULL REFERENCES application_versions(id),
  public_payload      TEXT NOT NULL,   -- 学生可见内容快照
  published_by        INTEGER NOT NULL REFERENCES users(id),
  published_at        TEXT NOT NULL,
  UNIQUE(activity_id, version)
);

-- 群入口：活动发布后向已录取者展示。形态以二维码图片为主（学生扫码进群），
-- 链接为备选。两者都只对对应身份的已录取者返回，公开招募页不下发。
-- qr_attachment_id 指向 attachments（该表在本文件末尾定义，SQLite 允许前向引用）。
CREATE TABLE group_links(
  id               INTEGER PRIMARY KEY,
  activity_id      INTEGER NOT NULL REFERENCES activities(id),
  kind             TEXT NOT NULL,      -- worker | participant
  qr_attachment_id INTEGER REFERENCES attachments(id),
  url              TEXT,
  note             TEXT,               -- 例如「入群请改备注：学号-姓名」
  updated_by       INTEGER NOT NULL REFERENCES users(id),
  updated_at       TEXT NOT NULL,
  CHECK (qr_attachment_id IS NOT NULL OR url IS NOT NULL),
  UNIQUE(activity_id, kind)
);

-- 工作岗位：负责人手动填写。职责范围必填，能力要求选填。
-- preset_minutes：该岗位的预设劳动时，来源是负责人提交的最终版活动方案，
--   由方案内容提取后随发布固定下来。为空表示方案里没写，系统不得自行猜测。
CREATE TABLE posts(
  id             INTEGER PRIMARY KEY,
  activity_id    INTEGER NOT NULL REFERENCES activities(id),
  name           TEXT NOT NULL,
  duties         TEXT NOT NULL,      -- 职责范围，必填
  requirements   TEXT,               -- 能力要求，选填；空 = 不限
  capacity       INTEGER NOT NULL,
  work_start     TEXT,               -- 筹备/正式/收尾时段单列
  work_end       TEXT,
  preset_minutes INTEGER,            -- 预设劳动时（分钟），来自方案
  version        INTEGER NOT NULL DEFAULT 1,
  UNIQUE(activity_id, name)
);

-- 入门引导：活动方案模板、劳动岗位建议、申报流程说明。
-- 内容由管理员维护。学校未提供正式模板时显示「待学校提供」，
-- 不允许把示例内容冒充校方规定（18-A01）。example=1 表示示例。
CREATE TABLE guidance(
  id         INTEGER PRIMARY KEY,
  kind       TEXT NOT NULL,     -- plan_template | post_suggestion | process_guide | policy_doc
  title      TEXT NOT NULL,
  body       TEXT NOT NULL,     -- Markdown 或结构化 JSON
  example    INTEGER NOT NULL DEFAULT 0,
  sort       INTEGER NOT NULL DEFAULT 100,
  enabled    INTEGER NOT NULL DEFAULT 1,
  updated_by INTEGER REFERENCES users(id),
  updated_at TEXT NOT NULL
);
CREATE INDEX ix_guidance_kind ON guidance(kind, enabled, sort);

------------------------------------------------------------
-- E. 报名、录用与调剂（12 / 20 / 21）
------------------------------------------------------------

CREATE TABLE enrollments(
  id               INTEGER PRIMARY KEY,
  activity_id      INTEGER NOT NULL REFERENCES activities(id),
  student_id       INTEGER NOT NULL REFERENCES users(id),
  kind             TEXT NOT NULL,            -- worker | participant
  first_post_id    INTEGER REFERENCES posts(id),
  second_post_id   INTEGER REFERENCES posts(id),
  experience       TEXT,
  eligibility      TEXT NOT NULL DEFAULT 'pending',  -- pending|ok|no
  eligibility_note TEXT,
  status           TEXT NOT NULL DEFAULT 'pending',  -- pending|admitted|waitlisted|withdrawn|rejected
  admitted_post_id INTEGER REFERENCES posts(id),
  admit_round      INTEGER,
  queue_seq        INTEGER,                  -- 候补序号
  submitted_at     TEXT NOT NULL,
  effective_at     TEXT NOT NULL,            -- 排序时间：修改志愿后更新
  version          INTEGER NOT NULL DEFAULT 1,
  UNIQUE(activity_id, student_id, kind)
);
CREATE INDEX ix_enr_act ON enrollments(activity_id, kind, status);
CREATE INDEX ix_enr_stu ON enrollments(student_id, submitted_at);

-- 核心不变量：同一活动、同一学生，最多一个有效录取身份（跨两类互斥）
CREATE UNIQUE INDEX ux_one_seat ON enrollments(activity_id, student_id)
  WHERE status = 'admitted';

-- 调剂邀请：一份有效邀请预留一个岗位名额，计入容量占用
CREATE TABLE invitations(
  id            INTEGER PRIMARY KEY,
  enrollment_id INTEGER NOT NULL REFERENCES enrollments(id),
  post_id       INTEGER NOT NULL REFERENCES posts(id),
  deadline      TEXT NOT NULL,        -- 不晚于岗位工作开始
  status        TEXT NOT NULL DEFAULT 'pending',  -- pending|accepted|declined|revoked|expired
  created_by    INTEGER NOT NULL REFERENCES users(id),
  created_at    TEXT NOT NULL,
  responded_at  TEXT,
  version       INTEGER NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX ux_one_invitation ON invitations(enrollment_id)
  WHERE status = 'pending';
CREATE INDEX ix_inv_deadline ON invitations(status, deadline);

------------------------------------------------------------
-- F. 签到事件、参与认定、学校统一发放（16 / 14）
------------------------------------------------------------

-- 签到事件与个人记录分离。来源：manual_csv|open_source|external_miniprogram
CREATE TABLE attendance_events(
  id               INTEGER PRIMARY KEY,
  source           TEXT NOT NULL,
  external_id      TEXT NOT NULL,
  external_version INTEGER NOT NULL DEFAULT 1,
  activity_id      INTEGER REFERENCES activities(id),
  student_id       INTEGER REFERENCES users(id),   -- 未匹配时为空，进异常区
  post_id          INTEGER REFERENCES posts(id),
  kind             TEXT NOT NULL,                  -- check_in | check_out
  occurred_at      TEXT NOT NULL,
  received_at      TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'valid',  -- valid|void|disputed
  UNIQUE(source, external_id, external_version)
);
CREATE INDEX ix_evt_act ON attendance_events(activity_id, occurred_at);
CREATE INDEX ix_evt_stu ON attendance_events(student_id, occurred_at);

-- 学校统一发放的批次（宿舍清洁等）：无发布、无报名、无签到
CREATE TABLE school_batches(
  id          INTEGER PRIMARY KEY,
  title       TEXT NOT NULL,          -- 事由，如「9月宿舍清洁」
  category_code TEXT REFERENCES categories(code),
  work_date   TEXT NOT NULL,          -- 学年归属按此日期
  file_name   TEXT,
  file_sha256 TEXT,
  row_count   INTEGER NOT NULL DEFAULT 0,
  ok_count    INTEGER NOT NULL DEFAULT 0,
  status      TEXT NOT NULL DEFAULT 'imported',  -- imported|recorded|partially_failed
  imported_by INTEGER NOT NULL REFERENCES users(id),
  imported_at TEXT NOT NULL
);

-- 个人认定条目：原始值、系统建议值、最终记录值分列保存
CREATE TABLE participations(
  id                INTEGER PRIMARY KEY,
  source            TEXT NOT NULL,      -- activity | cafe | venue | school_batch
  activity_id       INTEGER REFERENCES activities(id),
  school_batch_id   INTEGER REFERENCES school_batches(id),
  student_id        INTEGER NOT NULL REFERENCES users(id),
  post_id           INTEGER REFERENCES posts(id),
  occurred_on       TEXT NOT NULL,      -- 劳动日期，决定学年归属
  raw_minutes       INTEGER,            -- 原始时长（可为空）
  suggested_minutes INTEGER,            -- 系统建议值（可为空）
  final_minutes     INTEGER,            -- 最终记录值（可为空，不默认 0）
  rule_version      TEXT,
  status            TEXT NOT NULL DEFAULT 'draft',  -- draft|submitted|under_review|returned|recorded|rejected
  abnormal          INTEGER NOT NULL DEFAULT 0,
  abnormal_note     TEXT,
  evidence_ref      TEXT,               -- 佐证附件引用
  ext_ref           TEXT,               -- 来源行级幂等键
  submitted_by      INTEGER REFERENCES users(id),
  submitted_at      TEXT,
  version           INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX ix_part_act ON participations(activity_id, status);
CREATE INDEX ix_part_stu ON participations(student_id, occurred_on);
CREATE UNIQUE INDEX ux_part_ext ON participations(source, ext_ref)
  WHERE ext_ref IS NOT NULL;

-- 认定值的历史版本：每次重算保存旧值，不覆盖。
-- 「已保留、未审核」的数据因此不会因为一次重算而消失（17 卡要求）。
CREATE TABLE participation_versions(
  id               INTEGER PRIMARY KEY,
  participation_id INTEGER NOT NULL REFERENCES participations(id),
  version          INTEGER NOT NULL,
  raw_minutes      INTEGER,
  suggested_minutes INTEGER,
  final_minutes    INTEGER,
  rule_version     TEXT,
  changed_by       INTEGER REFERENCES users(id),
  changed_at       TEXT NOT NULL,
  reason           TEXT,          -- 重算原因：申报认可 / 规则变更 / 数据更正
  UNIQUE(participation_id, version)
);

-- 异常申报单：负责人统一提交，一张单子可涉及多名参与者。
-- 形态对应「问卷式模板」：选人 + 文字说明 + 图片佐证（图片必需，业务层强制）。
-- 类型：overtime（加班/超时）|missed_checkin（漏签到）|missed_checkout（漏签退）
--      |substitute（顶替）|other（其他）
CREATE TABLE abnormal_reports(
  id            INTEGER PRIMARY KEY,
  activity_id   INTEGER NOT NULL REFERENCES activities(id),
  type          TEXT NOT NULL,
  occurred_on   TEXT NOT NULL,
  period_start  TEXT,                    -- 加班/超时需给出实际起止
  period_end    TEXT,
  narrative     TEXT NOT NULL,           -- 文字说明，必填
  submitted_by  INTEGER NOT NULL REFERENCES users(id),
  submitted_at  TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending',
                -- pending    待核实
                -- reviewing  核验中
                -- needs_info 需负责人补充材料
                -- accepted   事实已认可，尚未写入统计
                -- recorded   已批准并记录（含差额调整已写入）
                -- rejected   不认可
  reviewer_id   INTEGER REFERENCES users(id),
  reviewed_at   TEXT,
  review_note   TEXT,
  version       INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX ix_report_act ON abnormal_reports(activity_id, status);

-- 加分键：缺席处理（无有效签到签退且无申报）
--   absence.auto_zero        confirmed    缺席预记 0 劳动时并送审（2026-12-11 定）
--   absence.penalty          unconfirmed  缺席惩罚机制：未定，预留入口不启用
-- 替班继承：名单外实际参与者按被顶替者的预设劳动时生成，不手填
--   substitute.inherit       confirmed    继承原岗位预设值

-- 申报单里的个人条目。role 区分两种人：
--   actual  = 实际参与的人（漏签者、替班上岗者）
--   absent  = 录取但未到场的人（替班情形下的原人员，标记缺勤）
-- 替班仅适用于工作人员（worker）；参与者缺席不适用替班，直接预记 0。
--
-- proposed_minutes：负责人在异常申报中给出的实际劳动时。
--   常规流程里没有逐人填写的入口；只有异常情形（加班、全程在场但漏签、替班时长不同）
--   才在这里给出实际值，由管理员核验后作为认定依据。
--   为空 = 沿用该岗位或活动的预设值。
CREATE TABLE abnormal_report_items(
  id               INTEGER PRIMARY KEY,
  report_id        INTEGER NOT NULL REFERENCES abnormal_reports(id),
  student_id       INTEGER NOT NULL REFERENCES users(id),
  role             TEXT NOT NULL DEFAULT 'actual',  -- actual | absent
  participation_id INTEGER REFERENCES participations(id),
  proposed_minutes INTEGER,                         -- 可空 = 沿用预设
  result           TEXT NOT NULL DEFAULT 'pending',  -- pending|accepted|rejected
  UNIQUE(report_id, student_id)
);

------------------------------------------------------------
-- G. 统计与调整（06 / 17）
------------------------------------------------------------

-- 只有正式记录的净额参与累计。待审、退回不进入本表。
-- 例外：缺席经管理员批准后记录 0 分钟，仍写一行（minutes=0）。
-- 这样「某人缺席已被处理过」本身也是可查的正式结果，不会在统计里凭空消失。
CREATE TABLE ledger(
  id             INTEGER PRIMARY KEY,
  student_id     INTEGER NOT NULL REFERENCES users(id),
  source         TEXT NOT NULL,        -- activity|cafe|venue|school_batch
  participation_id INTEGER REFERENCES participations(id),
  minutes        INTEGER NOT NULL,     -- 本次记录净额（正/负）
  year           TEXT NOT NULL,        -- 2026-2027
  ref_key        TEXT NOT NULL UNIQUE, -- 幂等键，防重复记录
  recorded_by    INTEGER NOT NULL REFERENCES users(id),
  recorded_at    TEXT NOT NULL
);
CREATE INDEX ix_ledger_stu_year ON ledger(student_id, year);

-- 正式记录后的更正：只写差额，不覆盖原记录。
-- 差额不是独立待办：它只有一个来源 —— 某张异常申报单被认可后由系统算出，
-- 管理员在申报单详情里一次「批准并记录」把差额一并写入。
-- 因此管理员不需要另一个「待授权调整」列表，异常申报单就是处理入口。
CREATE TABLE ledger_adjustments(
  id             INTEGER PRIMARY KEY,
  ledger_id      INTEGER NOT NULL REFERENCES ledger(id),
  report_id      INTEGER REFERENCES abnormal_reports(id),  -- 来源申报单；除规则变更外必填
  delta_minutes  INTEGER NOT NULL,     -- 正=补发，负=扣减
  reason         TEXT NOT NULL,
  approved_by    INTEGER NOT NULL REFERENCES users(id),
  approved_at    TEXT NOT NULL,
  ref_key        TEXT NOT NULL UNIQUE  -- 幂等：同一申报单同一条目不会重复调整
);

------------------------------------------------------------
-- H. 消息、审计、幂等、导出、附件（19）
------------------------------------------------------------

CREATE TABLE messages(
  id           INTEGER PRIMARY KEY,
  recipient_id INTEGER NOT NULL REFERENCES users(id),
  category     TEXT NOT NULL,     -- enrollment|invitation|group_link|hours|approval
  title        TEXT NOT NULL,
  body         TEXT,
  link         TEXT,
  event_key    TEXT NOT NULL,     -- 业务事件唯一键，同一事件不重复投递
  read_at      TEXT,
  created_at   TEXT NOT NULL,
  UNIQUE(recipient_id, event_key)
);
CREATE INDEX ix_msg_inbox ON messages(recipient_id, created_at);

CREATE TABLE audit_log(
  id          INTEGER PRIMARY KEY,
  actor_id    INTEGER REFERENCES users(id),
  action      TEXT NOT NULL,
  target_type TEXT,
  target_id   TEXT,
  detail      TEXT,
  ip          TEXT,
  at          TEXT NOT NULL
);
CREATE INDEX ix_audit_target ON audit_log(target_type, target_id);

-- 请求幂等：网络超时重试不产生第二份业务结果
CREATE TABLE request_keys(
  key        TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL,
  endpoint   TEXT NOT NULL,
  response   TEXT,
  created_at TEXT NOT NULL
);

-- 导出留痕：谁、按什么条件、多少行
CREATE TABLE export_jobs(
  id         INTEGER PRIMARY KEY,
  admin_id   INTEGER NOT NULL REFERENCES users(id),
  filters    TEXT NOT NULL,       -- JSON：学年/班级/活动/来源
  row_count  INTEGER NOT NULL,
  file_sha256 TEXT,
  at         TEXT NOT NULL
);

CREATE TABLE attachments(
  id          INTEGER PRIMARY KEY,
  owner_id    INTEGER REFERENCES users(id),
  target_type TEXT NOT NULL,
  target_id   INTEGER,
  file_name   TEXT NOT NULL,
  mime        TEXT,
  size        INTEGER,
  sha256      TEXT,
  storage_path TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
CREATE INDEX ix_att_target ON attachments(target_type, target_id);
