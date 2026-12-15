// 佐证图片的落盘与读取
//
// 三条硬规则：
//   1. 只收 JPG/PNG，单张 ≤3MB，每份申报 ≤3 张——限制在服务端，不靠前端拦。
//   2. 文件名随机生成，目录按申报单号分。原始文件名只入库展示，不参与路径，
//      否则「../../app.js」这种名字就成了写文件的口子。
//   3. 读取一律过权限：能看这份申报的人才能看图，静态目录不暴露。

import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { ensure, nowIso } from '../core/db.mjs';

export const MAX_IMAGES = 3;
export const MAX_BYTES = 3 * 1024 * 1024;

const MIME_EXT = { 'image/jpeg': '.jpg', 'image/png': '.png' };

/** 申报单的图片目录。root 由调用方给（data/uploads），测试里换成临时目录。 */
export function reportDir(root, reportId) {
  return path.join(root, 'reports', String(reportId));
}

function decodeBase64(s) {
  const raw = String(s ?? '');
  const m = /^data:[^;]+;base64,(.*)$/s.exec(raw);
  return Buffer.from(m ? m[1] : raw, 'base64');
}

/**
 * 保存一组图片。调用方必须已经把申报单写进库并拿到编号。
 * 返回写好的行；任何一张不合格都会在写盘前抛错，不留半份文件。
 */
export function saveEvidence(db, root, { reportId, userId, images }) {
  const list = Array.isArray(images) ? images : [];
  ensure(list.length > 0, '异常申报必须附图片佐证', 400, 'EVIDENCE_REQUIRED');
  ensure(list.length <= MAX_IMAGES, `一次最多 ${MAX_IMAGES} 张图片`, 400, 'TOO_MANY_IMAGES');

  const prepared = list.map((img, idx) => {
    const mime = String(img?.mime ?? '').toLowerCase();
    ensure(MIME_EXT[mime], `第 ${idx + 1} 张不是 JPG 或 PNG`, 400, 'BAD_MIME');
    const buf = decodeBase64(img?.base64);
    ensure(buf.length > 0, `第 ${idx + 1} 张图片是空的`, 400, 'EMPTY_IMAGE');
    ensure(buf.length <= MAX_BYTES, `第 ${idx + 1} 张超过 3MB（${(buf.length / 1048576).toFixed(1)}MB）`, 400, 'IMAGE_TOO_LARGE');
    return {
      buffer: buf,
      mime,
      ext: MIME_EXT[mime],
      name: String(img?.name ?? '').slice(0, 120) || null,
      sha256: createHash('sha256').update(buf).digest('hex')
    };
  });

  const dir = reportDir(root, reportId);
  fs.mkdirSync(dir, { recursive: true });

  const written = [];
  try {
    for (const p of prepared) {
      const stored = `${randomBytes(12).toString('hex')}${p.ext}`;
      fs.writeFileSync(path.join(dir, stored), p.buffer);
      written.push({ ...p, stored });
    }
  } catch (err) {
    for (const w of written) { try { fs.unlinkSync(path.join(dir, w.stored)); } catch { /* 尽力清理 */ } }
    throw err;
  }

  const at = nowIso();
  const rows = [];
  try {
    for (const w of written) {
      const r = db.run(
        `INSERT INTO report_evidence(report_id, file_name, stored_name, mime, bytes, sha256, uploaded_by, created_at)
         VALUES(?,?,?,?,?,?,?,?)`,
        reportId, w.name, w.stored, w.mime, w.buffer.length, w.sha256, userId, at
      );
      rows.push({ evidenceId: Number(r.lastInsertRowid), mime: w.mime, bytes: w.buffer.length, sha256: w.sha256 });
    }
  } catch (err) {
    // 入库失败就把刚写的文件删掉，避免留下没有记录的孤儿文件
    for (const w of written) { try { fs.unlinkSync(path.join(dir, w.stored)); } catch { /* 尽力清理 */ } }
    throw err;
  }
  return rows;
}

/** 一份申报的图片元数据；默认只给还没删的。 */
export function listEvidence(db, reportId, { includeDeleted = false } = {}) {
  const rows = db.all(
    `SELECT * FROM report_evidence WHERE report_id = ? ${includeDeleted ? '' : 'AND deleted_at IS NULL'}
      ORDER BY id`,
    reportId
  );
  return rows.map((r) => ({
    evidenceId: r.id,
    fileName: r.file_name,
    mime: r.mime,
    bytes: r.bytes,
    sha256: r.sha256,
    createdAt: r.created_at,
    deletedAt: r.deleted_at
  }));
}

/** 取某张图的绝对路径与元数据。已删除的返回 null，由调用方回 404。 */
export function evidenceFile(db, root, evidenceId) {
  const row = db.one('SELECT * FROM report_evidence WHERE id = ?', evidenceId);
  if (!row || row.deleted_at) return null;
  const abs = path.join(reportDir(root, row.report_id), row.stored_name);
  return { row, abs, mime: row.mime };
}

/**
 * 到期删图：只处理「审核通过且已过保留期」的申报。
 * 惰性执行——每次读取申报或启动时调一次，不用定时器（进程随时可能被重启）。
 */
export function sweepEvidence(db, root, at = nowIso()) {
  const due = db.all(
    `SELECT * FROM abnormal_reports
      WHERE status IN ('accepted','recorded') AND delete_after IS NOT NULL AND delete_after <= ?`,
    at
  );
  let removed = 0;
  for (const rep of due) {
    const rows = db.all('SELECT * FROM report_evidence WHERE report_id = ? AND deleted_at IS NULL', rep.id);
    for (const row of rows) {
      try { fs.unlinkSync(path.join(reportDir(root, rep.id), row.stored_name)); } catch { /* 文件已不在也算删掉 */ }
      db.run('UPDATE report_evidence SET deleted_at = ? WHERE id = ?', at, row.id);
      removed += 1;
    }
    if (rows.length) db.run('UPDATE abnormal_reports SET delete_after = NULL WHERE id = ?', rep.id);
  }
  return removed;
}
