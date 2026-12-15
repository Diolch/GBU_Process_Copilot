-- 002：活动场地归一化键
--
-- 问题：同场地时间不重叠的校验，靠字符串精确匹配做不到。
-- 「图书馆 前广场」与「图书馆前广场」是人眼同一处，SQL 里是两个值，校验会漏过。
-- 解法：另存一列归一化后的 place_key，比较走 place_key，展示仍用原始 place。
--
-- 局限（写在代码里，也写进文档）：本归一化只处理空白、全角半角、括号形式，
-- 无法识别「一教101」与「第一教学楼101」这类同义不同写的说法。
-- 发布界面因此要求填写时从已用场地里选择，而不是自由手打。

ALTER TABLE activities ADD COLUMN place_key TEXT;

CREATE INDEX ix_act_place_key ON activities(place_key, start_at, end_at);

UPDATE activities SET place_key = place WHERE place_key IS NULL;
