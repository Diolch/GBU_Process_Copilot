// Isolated local demo. No changes to server.mjs or existing databases.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.join(root, 'data', 'local-test-20261216');
fs.mkdirSync(dir, { recursive: true });
// Keep databases, uploads and generated credentials out of version control.
fs.writeFileSync(path.join(dir, '.gitignore'), '*\n');
process.env.PORT = '3311';
process.env.DATA_ENV = 'demo';
process.env.DB_FILE = path.join(dir, 'demo.db');
process.env.UPLOAD_DIR = path.join(dir, 'uploads');
// Use project's existing demo-password mechanism; never log the value.
const listen = http.Server.prototype.listen;
http.Server.prototype.listen = function (port, host, ...args) {
  if (host !== '0.0.0.0') throw new Error('Unexpected server listen signature');
  return listen.call(this, port, '127.0.0.1', ...args);
};
await import('../server.mjs');
