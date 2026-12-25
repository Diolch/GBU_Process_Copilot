-- 018：网页反馈问卷
-- 除管理员外所有账号可多次提交，每次各存一条记录。
-- 匿名提交时数据库不保存账号（user_id 为 NULL），非匿名才记录提交账号。
CREATE TABLE feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER REFERENCES users(id),
  ease_score INTEGER NOT NULL CHECK (ease_score BETWEEN 1 AND 5),
  need_score INTEGER NOT NULL CHECK (need_score BETWEEN 1 AND 5),
  comment TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX ix_feedback_created_at ON feedback(created_at);
