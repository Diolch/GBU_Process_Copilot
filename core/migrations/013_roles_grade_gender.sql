-- 013：账号三类型 + 年级/性别字段
--
-- 背景（2026-12-16）：
--   1. 账号收敛为三种：管理员（admin）、老师（teacher）、学生（student）。
--      用 users.role_type 显式标注「账号类型」，与 user_roles 里的细粒度角色解耦。
--   2. 老师导入默认授予 reviewer（一级审核）；仅导入第三列标注「学工」时额外授予 office。
--      office 也可由管理员在「审核员账号」中授予或撤销，撤销仍保留 reviewer。
--      角色授予由导入/账号管理逻辑保证，此迁移仅回填账号类型，不授予角色。
--   3. 名册导入增加「年级」「性别」两列，故 users 表新增 grade、gender。
--   4. 老师工号为九位数字（区别于学生八位学号），仍存 student_no 字段，
--      靠 role_type 区分语义；登录时两者都按 student_no 匹配。

ALTER TABLE users ADD COLUMN role_type TEXT NOT NULL DEFAULT 'student';
ALTER TABLE users ADD COLUMN grade TEXT;
ALTER TABLE users ADD COLUMN gender TEXT;

CREATE INDEX ix_users_grade ON users(grade);
CREATE INDEX ix_users_role_type ON users(role_type);

-- 回填：老账号的 role_type 默认成了 student，这里按 user_roles 补正确类型。
-- admin 角色 → admin；office/reviewer/teacher 角色 → teacher；其余保持 student。
UPDATE users SET role_type = 'admin'
 WHERE id IN (SELECT user_id FROM user_roles WHERE role = 'admin')
   AND role_type = 'student';
UPDATE users SET role_type = 'teacher'
 WHERE id IN (SELECT user_id FROM user_roles WHERE role IN ('reviewer','office','teacher'))
   AND role_type = 'student';
