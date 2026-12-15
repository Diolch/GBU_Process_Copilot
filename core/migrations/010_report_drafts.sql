-- 010：异常申报的草稿
--
-- 申报内容（类型、涉及的人、说明、加班起止）必须自动保存：
-- 负责人填到一半跑去核对名单、或者手一抖刷新，写了一半的说明不能没。
-- 图片不存草稿——浏览器不让脚本读回已选的文件，当初选了三张也没法还原，
-- 所以草稿只存文字与选择，提交时再选图。
--
-- 主键口径：(谁, 哪个活动) 一份草稿。同一个人不会同时在两个活动里填单。

CREATE TABLE report_drafts(
  user_id     INTEGER NOT NULL REFERENCES users(id),
  activity_id INTEGER NOT NULL REFERENCES activities(id),
  payload     TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  PRIMARY KEY(user_id, activity_id)
);
