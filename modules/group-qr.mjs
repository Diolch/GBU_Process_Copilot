// 活动群聊二维码附件：独立于申请版本，允许发布后由负责人更新。
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { ensure, nowIso } from '../core/db.mjs';

export const MAX_QR_BYTES = 3 * 1024 * 1024;
const TYPES = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp'
};
const TARGET = 'activity_group_qr';

function decode(value) {
  const raw = String(value ?? '');
  const m = /^data:[^;]+;base64,(.*)$/s.exec(raw);
  try { return Buffer.from(m ? m[1] : raw, 'base64'); } catch { return Buffer.alloc(0); }
}
function safeName(name) {
  return String(name ?? '').replace(/[\\/\0\r\n]/g, '_').trim().slice(0, 160) || '群聊二维码';
}
export function validateQrFile(input) {
  if (!input) return null;
  const mime = String(input.mime ?? '').toLowerCase();
  ensure(TYPES[mime], '群聊二维码仅支持 PNG、JPG 或 WEBP 图片', 400, 'QR_FILE_TYPE');
  const buffer = decode(input.base64);
  ensure(buffer.length > 0, '群聊二维码不能为空', 400, 'QR_FILE_EMPTY');
  ensure(buffer.length <= MAX_QR_BYTES, '群聊二维码不能超过 3MB', 413, 'QR_FILE_TOO_LARGE');
  const name = safeName(input.name);
  return { mime, name, buffer, ext: TYPES[mime], sha256: createHash('sha256').update(buffer).digest('hex') };
}
export function saveQrFile(db, root, { activityId, targetId = activityId, userId, file }) {
  const p = validateQrFile(file);
  if (!p) return null;
  const dir = path.join(root, 'activities', String(activityId), 'group-qr');
  fs.mkdirSync(dir, { recursive: true });
  const abs = path.join(dir, `${randomBytes(16).toString('hex')}${p.ext}`);
  fs.writeFileSync(abs, p.buffer, { flag: 'wx' });
  try {
    const r = db.run(`INSERT INTO attachments(owner_id,target_type,target_id,file_name,mime,size,sha256,storage_path,created_at)
      VALUES(?,?,?,?,?,?,?,?,?)`, userId, TARGET, targetId, p.name, p.mime, p.buffer.length, p.sha256,
      path.relative(root, abs), nowIso());
    return { id: Number(r.lastInsertRowid), fileName: p.name, mime: p.mime, size: p.buffer.length };
  } catch (err) {
    try { fs.unlinkSync(abs); } catch { /* best effort */ }
    throw err;
  }
}
export function qrFile(db, root, attachmentId) {
  const row = db.one('SELECT * FROM attachments WHERE id = ? AND target_type = ?', attachmentId, TARGET);
  if (!row) return null;
  const abs = path.resolve(root, row.storage_path);
  const rootAbs = path.resolve(root) + path.sep;
  if (!abs.startsWith(rootAbs)) return null;
  return { row, abs };
}
export function qrTargetType() { return TARGET; }
