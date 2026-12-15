-- 004：分配预览
--
-- 依据 21 卡 C/D 两节：
--   - 生成预览不占名额、不发消息、不改变学生正式结果
--   - 报名、资格、岗位容量或另一身份状态变化后，旧预览失效，须重新生成
--   - 确认时按「固定名单 + 版本校验」提交，不把动态筛选当执行对象
--
-- 所以预览必须落库：存建议名单快照，同时存「生成时的输入摘要」。
-- 确认时重算输入摘要，不一致即判定该预览已失效——这是唯一能真正挡住
-- 「边看边变」的机制，靠界面提示挡不住。

CREATE TABLE allocation_previews(
  id           INTEGER PRIMARY KEY,
  activity_id  INTEGER NOT NULL REFERENCES activities(id),
  kind         TEXT NOT NULL DEFAULT 'regular',   -- regular 常规两轮 | backfill 单岗补位
  post_id      INTEGER REFERENCES posts(id),      -- backfill 时指定岗位
  snapshot     TEXT NOT NULL,                     -- 建议名单 JSON
  input_digest TEXT NOT NULL,                     -- 生成时的报名/资格/岗位摘要
  status       TEXT NOT NULL DEFAULT 'active',    -- active | superseded | confirmed
  created_by   INTEGER NOT NULL REFERENCES users(id),
  created_at   TEXT NOT NULL,
  confirmed_at TEXT
);

CREATE INDEX ix_alloc_prev ON allocation_previews(activity_id, status, kind);
