// 从演示库导出一份真实的 xlsx 样例，用于人工确认「Excel 能不能打开」
//
// 自动化测试只能验证结构自洽（ZIP 能解、CRC 对、关系引用一致），
// 打开效果必须有人在真的 Excel/WPS 里点一次。这个脚本就是产出那个文件。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../core/db.mjs';
import { ensureRules } from '../modules/rules-default.mjs';
import { buildWorkbook, fileNameOf } from '../modules/export.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

const src = process.env.DB_FILE ?? path.join(root, 'data', 'demo.db');
if (!fs.existsSync(src)) {
  console.error(`找不到数据库 ${src}`);
  process.exit(1);
}

const db = openDb(src);
ensureRules(db);

const admin = db.one("SELECT u.id FROM users u JOIN user_roles r ON r.user_id = u.id WHERE r.role = 'admin' LIMIT 1");
if (!admin) {
  console.error('库里没有管理员账号，无法导出');
  process.exit(1);
}

const wb = buildWorkbook(db, { id: admin.id }, {});
const out = path.join(root, 'data', fileNameOf('ledger', wb.filters, 'xlsx'));
fs.writeFileSync(out, wb.buffer);
db.close();

console.log(`已写出 ${out}`);
console.log(`  文件大小：${(wb.buffer.length / 1024).toFixed(1)} KB`);
console.log(`  汇总 ${wb.summaryCount} 行，明细 ${wb.detailCount} 行`);
