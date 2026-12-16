// SQLite online backup only. Uploads are not included. Never use openDb here:
// backup must not migrate, seed, repair or recreate the source database.
import { DatabaseSync, backup } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log('Usage: node scripts/backup.mjs [source.db] [new-output.db]\nSource defaults to DB_FILE, or data/demo.db. Creates a new database snapshot; uploads are not included.');
  process.exit(0);
}
let db;
let ownedOutput = false;
let output;
try {
  if (args.length > 2) throw new Error('Expected at most source and destination paths');
  const source = path.resolve(args[0] || process.env.DB_FILE || path.join(root, 'data/demo.db'));
  if (!fs.statSync(source).isFile()) throw new Error('Source database is not a file');
  output = path.resolve(args[1] || path.join(root, 'data/backups', `backup-${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}.db`));
  if (source === output) throw new Error('Source and destination must differ');
  fs.mkdirSync(path.dirname(output), {recursive:true});
  // Protect snapshots (including password hashes) from accidental version control.
  if (path.dirname(output) === path.join(root, 'data/backups')) {
    const ignore = path.join(root, 'data/backups/.gitignore');
    if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '*\n', {flag:'wx'});
  }
  const fd = fs.openSync(output, 'wx'); fs.closeSync(fd); ownedOutput = true;
  db = new DatabaseSync(source, {readOnly:true});
  await backup(db, output);
  db.close(); db = null;
  const snapshot = new DatabaseSync(output, {readOnly:true});
  try {
    const rows = snapshot.prepare('PRAGMA integrity_check').all();
    if (rows.length !== 1 || Object.values(rows[0])[0] !== 'ok') throw new Error('Backup integrity check failed');
  } finally { snapshot.close(); }
  console.log(`Database backup verified: ${output}`);
  console.log('Database only; back up UPLOAD_DIR separately during a coordinated maintenance window. Contains sensitive data; do not commit or share.');
} catch (error) {
  try { db?.close(); } catch {}
  if (ownedOutput) { try { fs.unlinkSync(output); } catch {} }
  console.error(`Backup failed: ${error.message}`);
  process.exitCode = 1;
}
