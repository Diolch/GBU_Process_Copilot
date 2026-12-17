// 活动申请方案附件：库外随机存储，数据库只保存元数据。
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { ensure, nowIso } from '../core/db.mjs';

export const MAX_BYTES = 5 * 1024 * 1024;
const TYPES = {
  'application/pdf': '.pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx'
};
const TARGET = 'application_version_plan';

function decode(value) {
  const raw = String(value ?? '');
  const m = /^data:[^;]+;base64,(.*)$/s.exec(raw);
  try { return Buffer.from(m ? m[1] : raw, 'base64'); } catch { return Buffer.alloc(0); }
}
function safeName(name) {
  return String(name ?? '').replace(/[\\/\0\r\n]/g, '_').trim().slice(0, 160) || '活动申请方案';
}
function validate(input) {
  if (!input) return null;
  const mime = String(input.mime ?? '').toLowerCase();
  ensure(TYPES[mime], '方案附件仅支持 DOCX 或 PDF', 400, 'PLAN_FILE_TYPE');
  const name = safeName(input.name);
  ensure(/\.(docx|pdf)$/i.test(name), '方案附件扩展名必须为 .docx 或 .pdf', 400, 'PLAN_FILE_NAME');
  const buffer = decode(input.base64);
  ensure(buffer.length > 0, '方案附件不能为空', 400, 'PLAN_FILE_EMPTY');
  ensure(buffer.length <= MAX_BYTES, '方案附件不能超过 5MB', 413, 'PLAN_FILE_TOO_LARGE');
  return { mime, name, buffer, ext: TYPES[mime], sha256: createHash('sha256').update(buffer).digest('hex') };
}

export function validatePlanFile(input) { return validate(input); }

export function savePlanFile(db, root, { applicationId, versionId, userId, file }) {
  const p = validate(file);
  if (!p) return null;
  const dir = path.join(root, 'applications', String(applicationId), 'versions', String(versionId));
  fs.mkdirSync(dir, { recursive: true });
  const stored = `${randomBytes(16).toString('hex')}${p.ext}`;
  const abs = path.join(dir, stored);
  fs.writeFileSync(abs, p.buffer, { flag: 'wx' });
  try {
    const r = db.run(
      `INSERT INTO attachments(owner_id, target_type, target_id, file_name, mime, size, sha256, storage_path, created_at)
       VALUES(?,?,?,?,?,?,?,?,?)`,
      userId, TARGET, versionId, p.name, p.mime, p.buffer.length, p.sha256,
      path.relative(root, abs), nowIso()
    );
    return { id: Number(r.lastInsertRowid), fileName: p.name, mime: p.mime, size: p.buffer.length };
  } catch (err) {
    try { fs.unlinkSync(abs); } catch { /* best effort */ }
    throw err;
  }
}

export function planFileForVersion(db, root, versionId) {
  const row = db.one('SELECT * FROM attachments WHERE target_type = ? AND target_id = ? ORDER BY id DESC LIMIT 1', TARGET, versionId);
  if (!row) return null;
  const abs = path.resolve(root, row.storage_path);
  const rootAbs = path.resolve(root) + path.sep;
  if (!abs.startsWith(rootAbs)) return null;
  return { row, abs };
}

export function planTargetType() { return TARGET; }
