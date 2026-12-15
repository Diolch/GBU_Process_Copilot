-- 外部签到接入
--
-- 依据设计文档 14（外部接入）与 16（参与记录提交）。
-- 这一版只做「接收事实」，不做「认定」：收到签到不等于给劳动时（14 明写
-- 「不默认收到数据就到账」）。认定仍走「生成草案 → 管理员批准 → 写统计」。
--
-- 三张表的分工：
--   ingest_connections  谁有权送数据（来源标识绑定在凭据上，不信请求自报）
--   ingest_batches      每次同步的结果，用来回答「昨天那批到底收没收到」
--   ingest_conflicts    同一版本内容不同——必须留证据，不能只丢一条日志

CREATE TABLE IF NOT EXISTS ingest_connections(
  id           INTEGER PRIMARY KEY,
  source       TEXT NOT NULL UNIQUE,      -- 来源标识，如 xiaochengxu
  label        TEXT NOT NULL,             -- 给人看的名字
  secret       TEXT NOT NULL,             -- HMAC 共享密钥（签名需要原文，不能只存散列）
  secret_hint  TEXT NOT NULL,             -- 末四位，便于确认「换没换过」
  status       TEXT NOT NULL DEFAULT 'active',   -- active|disabled
  created_by   INTEGER NOT NULL REFERENCES users(id),
  created_at   TEXT NOT NULL,
  last_seen_at TEXT
);

CREATE TABLE IF NOT EXISTS ingest_batches(
  id          INTEGER PRIMARY KEY,
  source      TEXT NOT NULL,
  received_at TEXT NOT NULL,
  total       INTEGER NOT NULL,
  accepted    INTEGER NOT NULL,
  duplicated  INTEGER NOT NULL DEFAULT 0,
  conflicted  INTEGER NOT NULL DEFAULT 0,
  stale       INTEGER NOT NULL DEFAULT 0,
  rejected    INTEGER NOT NULL DEFAULT 0,
  note        TEXT
);
CREATE INDEX IF NOT EXISTS ix_ingest_batch ON ingest_batches(source, received_at);

-- 同来源同编号同版本、内容却不同：两边都要留，事后才判得出谁改了
CREATE TABLE IF NOT EXISTS ingest_conflicts(
  id               INTEGER PRIMARY KEY,
  source           TEXT NOT NULL,
  external_id      TEXT NOT NULL,
  external_version INTEGER NOT NULL,
  existing_sha256  TEXT,
  incoming_sha256  TEXT NOT NULL,
  payload          TEXT NOT NULL,
  created_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_ingest_conflict ON ingest_conflicts(source, external_id);

-- 原始上报内容要留着：学号打错、活动引用错，补正后能重处理，不用对方重发
ALTER TABLE attendance_events ADD COLUMN payload TEXT;
ALTER TABLE attendance_events ADD COLUMN payload_sha256 TEXT;
ALTER TABLE attendance_events ADD COLUMN reject_reason TEXT;
-- 被更新版本取代的旧行指向新行，原行不删不改内容（14：旧数据不覆盖，保留有痕）
ALTER TABLE attendance_events ADD COLUMN superseded_by INTEGER;
