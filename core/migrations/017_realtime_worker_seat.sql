-- 017：即时抢票的第二个实际工作岗位
-- 旧 second_post_id 仍表示历史报名的第二志愿，不能用于容量统计。
ALTER TABLE enrollments ADD COLUMN second_admitted_post_id INTEGER REFERENCES posts(id);
CREATE INDEX ix_enr_second_admitted_post ON enrollments(activity_id, second_admitted_post_id, status);
