-- 014：活动分类固定为四项
--
-- 学校确定的分类（2026-12-16）：场馆运营维护、社会文化实践、校园劳动、其他。
-- 申请活动时必选其一，故不再允许「未分类」的空值走正式发布。
-- kind 统一 'activity'；sort 决定下拉里的顺序。

INSERT INTO categories(code, name, kind, sort, enabled) VALUES
  ('venue_ops',      '场馆运营维护', 'activity', 10, 1),
  ('social_practice','社会文化实践', 'activity', 20, 1),
  ('campus_labor',   '校园劳动',     'activity', 30, 1),
  ('other',          '其他',         'activity', 40, 1);
