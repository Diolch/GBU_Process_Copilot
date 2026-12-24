// 云托管启动入口（Render 等平台的 Start Command 用 `npm run start:cloud`）。
//
// 为什么需要它：托管平台的磁盘一开始是空的，而平台在演示环境（DATA_ENV=demo）下
// 只有在库「完全没有用户」时才会自动写入演示账号；仓库里已经准备好的统一测试库
// `testdata/gbu-test.db` 不会自己跑到运行库位置上。这里只做三件启动前的事：
//   1. 建好数据库与附件目录；
//   2. 运行库不存在时，把 testdata/gbu-test.db 复制过去（仅演示环境；正式环境不灌演示库）；
//   3. 原样加载 server.mjs，不修改任何业务规则。
//
// 环境变量：
//   DATA_ENV  demo（默认）| prod
//   DB_FILE   运行库路径；默认 <项目>/data/<DATA_ENV>.db
//   UPLOAD_DIR 附件目录；默认与运行库同级的 uploads/
//   SEED_DB_FILE 演示种子库路径；默认 <项目>/testdata/gbu-test.db

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_ENV = process.env.DATA_ENV === 'prod' ? 'prod' : 'demo';
const DB_FILE = process.env.DB_FILE ?? path.join(root, 'data', `${DATA_ENV}.db`);
const UPLOAD_DIR = process.env.UPLOAD_DIR ?? path.join(path.dirname(DB_FILE), 'uploads');
const SEED_DB_FILE = process.env.SEED_DB_FILE ?? path.join(root, 'testdata', 'gbu-test.db');

fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

if (!fs.existsSync(DB_FILE) && DATA_ENV === 'demo' && fs.existsSync(SEED_DB_FILE)) {
  fs.copyFileSync(SEED_DB_FILE, DB_FILE);
  console.log(`[start-cloud] 运行库不存在，已用演示测试库初始化：${SEED_DB_FILE} → ${DB_FILE}`);
} else if (fs.existsSync(DB_FILE)) {
  console.log(`[start-cloud] 使用已有运行库：${DB_FILE}（DATA_ENV=${DATA_ENV}）`);
} else {
  console.log(`[start-cloud] 运行库不存在，交由 server.mjs 按环境 ${DATA_ENV} 初始化：${DB_FILE}`);
}

await import('../server.mjs');
