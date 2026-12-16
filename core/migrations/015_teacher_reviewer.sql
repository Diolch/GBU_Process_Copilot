-- office 为可独立调整的附加权限，所有教师保留一级审核权限。
INSERT INTO user_roles(user_id, role, granted_at)
SELECT u.id, 'reviewer', strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM users u
WHERE (u.role_type = 'teacher' OR EXISTS (
  SELECT 1 FROM user_roles t WHERE t.user_id = u.id AND t.role = 'teacher'
)) AND NOT EXISTS (
  SELECT 1 FROM user_roles r WHERE r.user_id = u.id AND r.role = 'reviewer'
);
