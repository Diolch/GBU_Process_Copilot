-- 008：撤回后可恢复
--
-- 博士 2026-12-14：「撤回后可以恢复。」
--
-- 撤回是申请人的误操作出口，不是不可逆的终止。
-- 但恢复不能靠「猜原来在哪一关」，必须把撤回时的状态记下来——
-- 撤回可能发生在 first、office，也可能发生在已被打回的 returned_first，
-- 恢复回哪个状态决定下一步由谁处理，猜错就是审核员收不到待办。
--
-- 终止（terminated）不写这一列：终止是审核结论，不可恢复。

ALTER TABLE applications ADD COLUMN previous_stage TEXT;
