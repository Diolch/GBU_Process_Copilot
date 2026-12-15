-- 009：异常申报的图片佐证
--
-- 只存元数据，文件放在 data/uploads/reports/<申报单号>/ 下。
-- 为什么不把图片本身放进库：博士要求「审核通过后一小时删图」。
-- SQLite 删行不会缩小库文件，要 VACUUM 才真收缩，而 VACUUM 锁库、且要一份等大的临时空间；
-- 存文件时删文件就是真的释放空间。
--
-- deleted_at 非空表示文件已删：删的是内容，留下的是「当时交过几张、多大、哈希是多少」。

CREATE TABLE report_evidence(
  id          INTEGER PRIMARY KEY,
  report_id   INTEGER NOT NULL REFERENCES abnormal_reports(id),
  file_name   TEXT,                       -- 原始文件名，仅用于展示
  stored_name TEXT NOT NULL,              -- 随机文件名（不含目录），目录按申报单号分
  mime        TEXT NOT NULL,              -- image/jpeg | image/png
  bytes       INTEGER NOT NULL,
  sha256      TEXT NOT NULL,
  uploaded_by INTEGER NOT NULL REFERENCES users(id),
  created_at  TEXT NOT NULL,
  deleted_at  TEXT,
  deleted_by  INTEGER REFERENCES users(id)
);

CREATE INDEX ix_evidence_report ON report_evidence(report_id);
CREATE INDEX ix_evidence_live ON report_evidence(report_id) WHERE deleted_at IS NULL;

-- 申报单的更新时间与版本，供界面判断「有没有改过」
ALTER TABLE abnormal_reports ADD COLUMN updated_at TEXT;
ALTER TABLE abnormal_reports ADD COLUMN delete_after TEXT;  -- 图片何时到期删除（审核通过时算好）
