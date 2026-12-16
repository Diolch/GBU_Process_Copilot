import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const script=fileURLToPath(new URL('../scripts/backup.mjs',import.meta.url));
const run=(...args)=>spawnSync(process.execPath,[script,...args],{encoding:'utf8'});
test('online backup includes live WAL rows and produces independently readable snapshot',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'gbu-backup-'));
  const source=path.join(dir,'source.db'),output=path.join(dir,'snapshot.db');
  const db=new DatabaseSync(source);
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE sample(value TEXT); INSERT INTO sample VALUES(\'live WAL row\')');
    assert.ok(fs.existsSync(source+'-wal'));
    const result=run(source,output); assert.equal(result.status,0,result.stderr);
    const restored=new DatabaseSync(output,{readOnly:true});
    try {assert.equal(restored.prepare('SELECT value FROM sample').get().value,'live WAL row');assert.equal(Object.values(restored.prepare('PRAGMA integrity_check').get())[0],'ok');} finally {restored.close();}
    assert.equal(db.prepare('SELECT count(*) AS n FROM sample').get().n,1);
  } finally {db.close();fs.rmSync(dir,{recursive:true,force:true});}
});
test('backup refuses missing source, same path and existing output without modifying files',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'gbu-backup-'));
  try {
    const source=path.join(dir,'source.db'),output=path.join(dir,'existing.db');
    assert.notEqual(run(source,output).status,0); assert.ok(!fs.existsSync(source)); assert.ok(!fs.existsSync(output));
    const db=new DatabaseSync(source);db.exec('CREATE TABLE sample(value TEXT)');db.close();
    const original=fs.readFileSync(source);fs.writeFileSync(output,'keep me');
    assert.notEqual(run(source,output).status,0);assert.equal(fs.readFileSync(output,'utf8'),'keep me');
    assert.notEqual(run(source,source).status,0);assert.deepEqual(fs.readFileSync(source),original);
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
