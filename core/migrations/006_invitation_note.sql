-- 006：邀请备注
--
-- 负责人发调剂邀请时可以写一句说明（例如「原岗位已满，这个岗位缺人，愿意来吗」）。
-- 这句话会随邀请展示给学生，属于沟通内容，需要留底。

ALTER TABLE invitations ADD COLUMN note TEXT;
