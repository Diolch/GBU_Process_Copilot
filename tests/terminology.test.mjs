// 术语纪律检查
// 2026-12-11 口径：业务动作统一称「记录」，时长单位统一称「劳动时」。
// 2026-12-14 追加：动作说「记入」不说「入账」；台账改称「统计」。
// 界面与模块代码不得出现「入账／到账／台账／学时」（「劳动学时」也含「学时」，一并拦住）。
// 这条测试把纪律变成可执行断言：新增页面若用了禁词，测试直接失败。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const BANNED = ['入账', '到账', '台账', '学时'];
const SCAN_DIRS = ['public', 'modules'];
const EXTS = new Set(['.html', '.js', '.mjs', '.css', '.json']);

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (EXTS.has(path.extname(entry.name))) out.push(full);
  }
  return out;
}

test('界面与模块代码不出现禁用术语', () => {
  const offenders = [];
  for (const rel of SCAN_DIRS) {
    for (const file of walk(path.join(root, rel))) {
      const text = fs.readFileSync(file, 'utf8');
      if (text.includes('terminology-allow')) continue;
      for (const word of BANNED) {
        if (text.includes(word)) {
          offenders.push(`${path.relative(root, file)} → ${word}`);
        }
      }
    }
  }
  assert.equal(offenders.length, 0, `发现禁用术语：\n${offenders.join('\n')}`);
});

test('禁用词清单本身保持有效（防止有人删空）', () => {
  assert.ok(BANNED.length >= 2);
  assert.ok(BANNED.includes('入账'));
  assert.ok(BANNED.includes('台账'));
});
