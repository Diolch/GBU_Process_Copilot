// 数据库入口：打开、PRAGMA、迁移、事务、审计。
// 稳定性要点：
//  - WAL：崩溃后可回放，读写不互相阻塞
//  - busy_timeout：并发写排队而非立即失败
//  - foreign_keys：引用完整性由数据库保证，不靠应用代码自觉
//  - 迁移按版本号顺序执行，且整份 SQL 在一个事务里，失败不留半截结构
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

export class AppError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/** 抛业务错误。status 用于 HTTP，code 用于前端分支与日志。 */
export function fail(message, status = 400, code = 'BAD_REQUEST') {
  throw new AppError(code, message, status);
}

/** 断言式校验，不满足即抛业务错误。 */
export function ensure(cond, message, status = 400, code = 'BAD_REQUEST') {
  if (!cond) throw new AppError(code, message, status);
}

export const nowIso = () => new Date().toISOString();

export function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });

  let db;
  try {
    db = new DatabaseSync(file);
    // 打开后立刻做完整性检查：传输/拷贝中损坏的库（尤其 demo 库随代码打包上传到
    // 沙箱后被破坏）会在这里暴露。磁盘库损坏时删除重建，而不是让服务起不来。
    if (file !== ':memory:') {
      const check = db.prepare('PRAGMA quick_check').get();
      const ok = check && Object.values(check)[0] === 'ok';
      if (!ok) {
        db.close();
        fs.rmSync(file, { force: true });
        for (const suffix of ['-wal', '-shm', '-journal']) {
          fs.rmSync(file + suffix, { force: true });
        }
        console.warn(`[db] 检测到损坏的数据库文件，已重建：${file}`);
        db = new DatabaseSync(file);
      }
    }
  } catch (err) {
    // 打开即失败（同样常见于传输损坏）：磁盘库直接删掉重建，内存库则原样抛出。
    if (file !== ':memory:') {
      try { db?.close(); } catch { /* 可能未打开 */ }
      fs.rmSync(file, { force: true });
      for (const suffix of ['-wal', '-shm', '-journal']) {
        fs.rmSync(file + suffix, { force: true });
      }
      console.warn(`[db] 打开数据库失败（${err.message}），已重建：${file}`);
      db = new DatabaseSync(file);
    } else {
      throw err;
    }
  }

  db.exec('PRAGMA journal_mode=WAL');
  db.exec('PRAGMA foreign_keys=ON');
  db.exec('PRAGMA busy_timeout=5000');
  db.exec('PRAGMA synchronous=NORMAL');
  db.exec('CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)');

  migrate(db);

  const api = {
    raw: db,
    all: (sql, ...params) => db.prepare(sql).all(...params),
    one: (sql, ...params) => db.prepare(sql).get(...params),
    run: (sql, ...params) => db.prepare(sql).run(...params),

    /** 事务：BEGIN IMMEDIATE 立即取写锁，避免升级锁时的死锁。 */
    tx(fn) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const out = fn();
        db.exec('COMMIT');
        return out;
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch { /* 回滚失败不应掩盖原始错误 */ }
        throw err;
      }
    },

    /** 审计：只增不改。actor 为空表示系统动作。 */
    audit({ actorId = null, action, targetType = null, targetId = null, detail = null, ip = null }) {
      db.prepare(
        'INSERT INTO audit_log(actor_id, action, target_type, target_id, detail, ip, at) VALUES(?,?,?,?,?,?,?)'
      ).run(
        actorId, action, targetType,
        targetId === null ? null : String(targetId),
        detail === null ? null : JSON.stringify(detail),
        ip, nowIso()
      );
    },

    /** 规则读取：未配置或未确认时返回 null，绝不返回默认值冒充已确认。 */
    rule(key) {
      const row = db.prepare('SELECT value, status FROM rules WHERE key = ?').get(key);
      if (!row) return null;
      if (row.status === 'unconfirmed' && row.value === null) return null;
      try { return JSON.parse(row.value); } catch { return row.value; }
    },

    schemaVersion() {
      const row = db.prepare("SELECT value FROM meta WHERE key='schema_version'").get();
      return row ? Number(row.value) : 0;
    },

    /** 保守健康检查：只读，不写任何业务数据。 */
    health() {
      const v = api.one('PRAGMA quick_check');
      const check = v && Object.values(v)[0];
      return { ok: check === 'ok', check, schemaVersion: api.schemaVersion() };
    },

    close: () => db.close()
  };

  return api;
}

function migrate(db) {
  const row = db.prepare("SELECT value FROM meta WHERE key='schema_version'").get();
  let current = row ? Number(row.value) : 0;
  const dir = path.join(here, 'migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d{3}_.+\.sql$/.test(f)).sort();

  for (const file of files) {
    const version = Number(file.slice(0, 3));
    if (version <= current) continue;
    const sql = fs.readFileSync(path.join(dir, file), 'utf8');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(sql);
      db.prepare(
        "INSERT INTO meta(key, value) VALUES('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
      ).run(String(version));
      db.exec('COMMIT');
      current = version;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* 保留原始错误 */ }
      throw new Error(`迁移 ${file} 失败：${err.message}`);
    }
  }
}
