-- 012：签到/签退时间窗的活动级覆盖
--
-- 默认窗口由全局规则（checkin.open_before / open_after / close_before / close_after）给出，
-- 负责人可对单个活动覆盖这四个值；NULL 表示「用全局默认」。
-- 覆盖值必须受 checkin.max_window 约束（由签到模块在写入时校验，这里只存）。
-- 单位统一为「分钟」，正数表示放宽。

ALTER TABLE activities ADD COLUMN checkin_open_before INTEGER;
ALTER TABLE activities ADD COLUMN checkin_open_after INTEGER;
ALTER TABLE activities ADD COLUMN checkout_open_before INTEGER;
ALTER TABLE activities ADD COLUMN checkout_open_after INTEGER;
