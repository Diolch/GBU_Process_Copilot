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

const POSTER = 'application_version_poster';
export const POSTER_MAX_BYTES = 5 * 1024 * 1024;
const posterExtensions = new Map([
  ['image/png', /\.png$/i], ['image/jpeg', /\.jpe?g$/i], ['image/webp', /\.webp$/i]
]);

export function validatePosterFile(input) {
  if (input == null) return null;
  const mime = String(input.mime ?? '').toLowerCase();
  const name = safeName(input.name);
  ensure(posterExtensions.get(mime)?.test(name), '海报仅支持 JPG、PNG 或 WEBP 图片', 400, 'POSTER_FILE_TYPE');
  const encoded = input.base64;
  ensure(typeof encoded === 'string' && encoded.length > 0, '海报不能为空', 400, 'POSTER_FILE_EMPTY');
  ensure(encoded.length <= Math.ceil(POSTER_MAX_BYTES / 3) * 4, '海报不能超过 5MB', 413, 'POSTER_FILE_TOO_LARGE');
  const buffer = Buffer.from(encoded, 'base64');
  ensure(buffer.length <= POSTER_MAX_BYTES, '海报不能超过 5MB', 413, 'POSTER_FILE_TOO_LARGE');
  const matches = mime === 'image/png'
    ? buffer.length >= 45 && buffer.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
      && buffer.readUInt32BE(8) === 13 && buffer.toString('ascii', 12, 16) === 'IHDR'
      && buffer.readUInt32BE(16) > 0 && buffer.readUInt32BE(20) > 0
      && buffer.subarray(-12).equals(Buffer.from('0000000049454e44ae426082', 'hex'))
    : mime === 'image/jpeg'
      ? buffer.length >= 16 && buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255
        && buffer[buffer.length - 2] === 255 && buffer[buffer.length - 1] === 217
      : buffer.length >= 20 && buffer.toString('ascii', 0, 4) === 'RIFF'
        && buffer.readUInt32LE(4) === buffer.length - 8 && buffer.toString('ascii', 8, 12) === 'WEBP'
        && ['VP8 ', 'VP8L', 'VP8X'].includes(buffer.toString('ascii', 12, 16));
  ensure(matches && buffer.toString('base64') === encoded, '海报内容不是有效的对应图片格式', 400, 'POSTER_FILE_CONTENT');
  return { mime, name, buffer };
}

// Called by the existing version transaction, never after a request-key replay.
// Only unlink a new file on rollback; inherited versions share immutable bytes.
export function withPoster(db, root, input, submit) {
  const poster = validatePosterFile(input);
  let stored;
  try {
    return submit(({ applicationId, versionId, userId, previousVersionId }) => {
      if (!poster) {
        if (previousVersionId != null) db.run(`INSERT INTO attachments
          (owner_id,target_type,target_id,file_name,mime,size,sha256,storage_path,created_at)
          SELECT owner_id,target_type,?,file_name,mime,size,sha256,storage_path,?
          FROM attachments WHERE target_type = ? AND target_id = ? ORDER BY id DESC LIMIT 1`,
          versionId, nowIso(), POSTER, previousVersionId);
        return;
      }
      const dir = path.join(root, 'applications', String(applicationId), 'versions', String(versionId));
      fs.mkdirSync(dir, { recursive: true });
      const abs = path.join(dir, `${randomBytes(16).toString('hex')}${path.extname(poster.name).toLowerCase()}`);
      const fd = fs.openSync(abs, 'wx');
      stored = abs;
      try { fs.writeFileSync(fd, poster.buffer); } finally { fs.closeSync(fd); }
      db.run(`INSERT INTO attachments(owner_id,target_type,target_id,file_name,mime,size,sha256,storage_path,created_at)
        VALUES(?,?,?,?,?,?,?,?,?)`, userId, POSTER, versionId, poster.name, poster.mime, poster.buffer.length,
        createHash('sha256').update(poster.buffer).digest('hex'), path.relative(root, abs), nowIso());
    });
  } catch (err) {
    if (stored) try { fs.unlinkSync(stored); } catch { /* best effort */ }
    throw err;
  }
}

export function posterVersionRow(db, versionId) {
  return versionId == null ? null : db.one('SELECT * FROM attachments WHERE target_type = ? AND target_id = ? ORDER BY id DESC LIMIT 1', POSTER, versionId);
}

export function publicPosterRow(db, activityId, at = nowIso()) {
  const pub = db.one(`SELECT p.approved_version_id FROM activities a JOIN publications p ON p.activity_id = a.id
    WHERE a.id = ? AND a.status = 'published' AND a.end_at > ? ORDER BY p.version DESC LIMIT 1`, activityId, at);
  return posterVersionRow(db, pub?.approved_version_id);
}

export function posterFilePath(root, row) {
  if (!row || !posterExtensions.has(row.mime)) return null;
  const abs = path.resolve(root, row.storage_path);
  return abs.startsWith(path.resolve(root) + path.sep) ? abs : null;
}
