-- 003：发布后锁定与窄通道调整
--
-- 博士 2026-12-11 20:40 的口径：
--   1. 活动发布后原则上不允许任何修改。内容要改 → 审核通过即失效 → 不能处于已发布状态。
--   2. 只留一条窄通道：场地与时间可调，但每次必须经负责的指导老师同意，且限次数。
--   3. 指导老师不是负责人，也不是审核角色；是活动关联人，可空。
--   4. 场地按编号填写（格式待学校定），另可加自由注释。
--
-- 结构变动清单：
--   activities.guide_teacher_id   指导老师（可空，非角色，不参与审批）
--   activities.place_note         场地自由注释，报名页显示
--   activities.status 新增 suspended（修改待审期间暂停展示）
--   schedule_adjustments          场地/时间调整留痕，含老师同意记录与第几次

ALTER TABLE activities ADD COLUMN guide_teacher_id INTEGER REFERENCES users(id);
ALTER TABLE activities ADD COLUMN place_note TEXT;

CREATE TABLE schedule_adjustments(
  id                     INTEGER PRIMARY KEY,
  activity_id            INTEGER NOT NULL REFERENCES activities(id),
  seq                    INTEGER NOT NULL,          -- 第几次调整，从 1 开始
  old_place              TEXT,
  new_place              TEXT,
  old_place_note         TEXT,
  new_place_note         TEXT,
  old_start_at           TEXT,
  new_start_at           TEXT,
  old_end_at             TEXT,
  new_end_at             TEXT,
  reason                 TEXT NOT NULL,             -- 负责人写的调整原因
  approved_by_teacher_id INTEGER NOT NULL REFERENCES users(id),
  approved_at            TEXT NOT NULL,             -- 老师口头/书面同意的时刻，由负责人如实填写
  operator_id            INTEGER NOT NULL REFERENCES users(id),
  created_at             TEXT NOT NULL,
  UNIQUE(activity_id, seq)
);

CREATE INDEX ix_sched_adj_act ON schedule_adjustments(activity_id, seq);
