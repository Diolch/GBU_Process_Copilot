-- 007：方案草稿
--
-- 博士 2026-12-14：「我们需要提供保存服务，否则必须一次性做完。」
--
-- 为什么必须落库而不是只存浏览器：
--   1. 换设备、换浏览器就没了；
--   2. 浏览器存储被清理（无痕模式、清理缓存）就没了；
--   3. 负责人可能填到一半去问老师，隔天才回来。
--
-- 与 application_versions 的区别必须说清：
--   草稿 = 未提交，任何人都看不到，不参与审核，不产生版本号；
--   版本 = 已提交，审核员看到的就是它，不可改写。
--   两者混用会出现「审核员看到的是半截稿」这种事，所以物理分开。

CREATE TABLE plan_drafts(
  id             INTEGER PRIMARY KEY,
  user_id        INTEGER NOT NULL REFERENCES users(id),
  application_id INTEGER REFERENCES applications(id),  -- NULL = 尚未提交过的新申请
  payload        TEXT NOT NULL,                        -- 原始表单内容 JSON，允许不完整
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);

-- 一个人一份新申请草稿
CREATE UNIQUE INDEX ux_draft_new ON plan_drafts(user_id)
  WHERE application_id IS NULL;

-- 一份申请一份修改草稿
CREATE UNIQUE INDEX ux_draft_app ON plan_drafts(user_id, application_id)
  WHERE application_id IS NOT NULL;
