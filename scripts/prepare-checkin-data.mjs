// 准备扫码签到测试数据（内存不碰、只写 demo 库）
//
// 用法：node scripts/prepare-checkin-data.mjs [--cleanup]
//   （不带参数）创建测试活动 + 录取名单，打印账号与操作指引
//   （--cleanup）删除本脚本创建的测试活动及相关报名、考勤、审计，恢复现场
//
// 设计：新建一场「签到窗口正在进行」的活动，负责人陈知远(id=4)，
// 录取 3 名学生（worker + participant），覆盖签到/签退/未录取等场景。
// 不动现有活动 id=1，测完可 --cleanup 一键清理。

import { openDb } from '../core/db.mjs';
import { nowIso } from '../core/db.mjs';

const db = openDb('./data/demo.db');

// 测试活动用固定标题前缀，便于 --cleanup 精确识别
const MARK = '【扫码签到测试】';
const TITLE = `${MARK}现场签到演示`;

function cleanup() {
  const act = db.one("SELECT id FROM activities WHERE title = ?", TITLE);
  if (!act) {
    console.log('没有找到测试活动，无需清理。');
    return;
  }
  const id = act.id;
  db.run('DELETE FROM attendance_events WHERE activity_id = ?', id);
  db.run('DELETE FROM enrollments WHERE activity_id = ?', id);
  db.run("DELETE FROM audit_log WHERE action LIKE 'checkin.%' AND target_id = ?", id);
  db.run("DELETE FROM activities WHERE id = ?", id);
  // 清理可能残留的 application 关联（如果有）
  db.run("DELETE FROM applications WHERE title = ?", TITLE);
  console.log(`已清理测试活动 id=${id} 及其报名、考勤、审计记录。`);
}

function prepare() {
  // 幂等：已存在先清掉旧的
  const existing = db.one("SELECT id FROM activities WHERE title = ?", TITLE);
  if (existing) {
    console.log(`检测到已有测试活动 id=${existing.id}，先清理再重建。`);
    cleanup();
  }

  const now = Date.now();
  const startMs = now - 30 * 60 * 1000;   // 30 分钟前开始 → 签到窗口已开
  const endMs = now + 3 * 60 * 60 * 1000; // 3 小时后结束 → 签到签退都开放
  const startAt = new Date(startMs).toISOString();
  const endAt = new Date(endMs).toISOString();

  // 1. 建 application（活动需要 application_id 外键）
  const app = db.run(
    `INSERT INTO applications(owner_id, title, current_stage, version, created_at, updated_at)
     VALUES(4, ?, 'published', 1, ?, ?)`,
    TITLE, nowIso(), nowIso()
  );
  const applicationId = Number(app.lastInsertRowid);

  // 2. 建活动
  const act = db.run(
    `INSERT INTO activities(application_id, owner_id, title, content, place, place_key,
                            start_at, end_at, status, version, participant_capacity)
     VALUES(?, 4, ?, ?, 'B205', 'b205-test', ?, ?, 'published', 1, 20)`,
    applicationId, TITLE, '扫码签到功能现场演示活动',
    startAt, endAt
  );
  const activityId = Number(act.lastInsertRowid);

  // 3. 录取名单：3 名学生
  //    id=5 林秋白（worker，当前是 rejected，这里改为 admitted）
  //    id=7 许照（worker，新增 admitted）
  //    id=8 邓意（participant，新增 admitted）
  const nowIsoStr = nowIso();
  const enrolled = [
    { studentId: 5, kind: 'worker' },
    { studentId: 7, kind: 'worker' },
    { studentId: 8, kind: 'participant' }
  ];
  for (const e of enrolled) {
    // 先删可能存在的旧报名，再插新的，保证 admitted 干净
    db.run('DELETE FROM enrollments WHERE activity_id = ? AND student_id = ?', activityId, e.studentId);
    db.run(
      `INSERT INTO enrollments(activity_id, student_id, kind, eligibility, status,
                               submitted_at, effective_at, version)
       VALUES(?, ?, ?, 'pending', 'admitted', ?, ?, 1)`,
      activityId, e.studentId, e.kind, nowIsoStr, nowIsoStr
    );
  }

  console.log('✓ 测试活动已创建：');
  console.log(`  活动 ID：${activityId}`);
  console.log(`  标题：${TITLE}`);
  console.log(`  负责人：陈知远（学号 20240004，id=4）`);
  console.log(`  时间：${startAt} → ${endAt}（现在处于签到窗口内）`);
  console.log(`  录取名单：`);
  console.log(`    - 林秋白 20240005（工作人员 worker）`);
  console.log(`    - 许照   20240007（工作人员 worker）`);
  console.log(`    - 邓意   20240008（参与者 participant）`);
  console.log('');
  console.log('════════ 扫码签到测试指引 ════════');
  console.log('1. 用「陈知远 20240004」登录，进入「我的负责 → 现场签到演示 → 现场签到」，');
  console.log('   页面会显示动态二维码（每 60 秒换一次）。');
  console.log('2. 用「林秋白 20240005 / 许照 20240007 / 邓意 20240008」登录，');
  console.log('   扫码（或从「现场签到」入口）执行签到，再签退。');
  console.log('3. 边界验证：');
  console.log('   - 重复签到 → 应被拒「你已经签过到了」');
  console.log('   - 未录取学生（如顾行舟 20240010）→ 应被拒「不在录取名单」');
  console.log('   - 错误/过期二维码 → 应被拒「签到码已过期」');
  console.log('════════════════════════════════');
  console.log('');
  console.log('测试完成后执行：node scripts/prepare-checkin-data.mjs --cleanup 清理。');
}

if (process.argv.includes('--cleanup')) {
  cleanup();
} else {
  prepare();
}
db.close();
