// xlsx 生成
//
// 没有 Excel 可用来打开验证，所以这里改成验证「文件结构是否自洽」：
// ZIP 能解、CRC 对、必需的部件都在、关系引用一一对应、内容转义正确。
// 这四项覆盖了「文件打不开」的绝大多数原因。真实打开效果仍需人工确认一次。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../core/db.mjs';
import { ensureRules } from '../modules/rules-default.mjs';
import { buildXlsx, readZip, crc32, colName } from '../core/xlsx.mjs';
import { buildWorkbook } from '../modules/export.mjs';

const AT = '2026-12-11T00:00:00.000Z';

const simple = () => buildXlsx({
  sheets: [{
    name: '汇总',
    headers: ['姓名', '学号', '合计'],
    rows: [['张三', '20240001', 3.5], ['李四', '20240002', 2]],
    columns: [{ width: 12 }, { width: 14 }, { width: 10 }]
  }]
});

test('打出来的包能解开，每个条目 CRC 都对', () => {
  const z = readZip(simple());
  assert.ok(z.size >= 6, `条目数 ${z.size}`);
  for (const [name, e] of z) {
    assert.ok(e.crcOk, `${name} 的 CRC 不对`);
  }
});

test('必需的部件齐全，且每个工作表都在 Content_Types 里声明', () => {
  const z = readZip(buildXlsx({
    sheets: [
      { name: '汇总', headers: ['a'], rows: [] },
      { name: '明细', headers: ['b'], rows: [] }
    ]
  }));
  for (const need of ['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', 'xl/styles.xml']) {
    assert.ok(z.has(need), `缺 ${need}`);
  }
  const types = z.get('[Content_Types].xml').data.toString('utf8');
  assert.ok(types.includes('/xl/worksheets/sheet1.xml'));
  assert.ok(types.includes('/xl/worksheets/sheet2.xml'));
});

test('workbook 里的 r:id 与 rels 一一对应（对不上 Excel 就说文件损坏）', () => {
  const z = readZip(buildXlsx({
    sheets: [{ name: '一', headers: ['a'], rows: [] }, { name: '二', headers: ['b'], rows: [] }]
  }));
  const wb = z.get('xl/workbook.xml').data.toString('utf8');
  const rels = z.get('xl/_rels/workbook.xml.rels').data.toString('utf8');

  const ids = [...wb.matchAll(/r:id="(rId\d+)"/g)].map((m) => m[1]);
  assert.deepEqual(ids, ['rId1', 'rId2']);
  for (const id of ids) assert.ok(rels.includes(`Id="${id}"`), `rels 里没有 ${id}`);
  assert.ok(rels.includes('Target="worksheets/sheet1.xml"'));
  assert.ok(rels.includes('Target="styles.xml"'));
});

test('数字写成数值、文字写成内联字符串（Excel 里能直接求和）', () => {
  const xml = readZip(simple()).get('xl/worksheets/sheet1.xml').data.toString('utf8');
  assert.ok(xml.includes('<v>3.5</v>'), '3.5 应该是数值');
  assert.ok(xml.includes('t="inlineStr"'));
  assert.ok(xml.includes('<t xml:space="preserve">张三</t>'));
});

test('特殊字符转义；XML 不接受的控制字符被剔除', () => {
  const xml = readZip(buildXlsx({
    sheets: [{ name: 'S', headers: ['说明'], rows: [['A&B <x> "q"\u0007']] }]
  })).get('xl/worksheets/sheet1.xml').data.toString('utf8');

  assert.ok(xml.includes('A&amp;B &lt;x&gt; &quot;q&quot;'), '转义不对');
  assert.ok(!xml.includes('\u0007'), '控制字符没剔除，文件会打不开');
});

test('表格名的非法字符被清掉、超长被截断（否则 Excel 判损坏）', () => {
  const z = readZip(buildXlsx({
    sheets: [{ name: '汇总[2026]:*?/\\' + 'x'.repeat(40), headers: ['a'], rows: [] }]
  }));
  const wb = z.get('xl/workbook.xml').data.toString('utf8');
  const name = /<sheet name="([^"]+)"/.exec(wb)[1];
  assert.ok(!/[\[\]:*?/\\]/.test(name), `名字里还有非法字符：${name}`);
  assert.ok(name.length <= 31, `名字太长：${name.length}`);
});

test('只有表头也能生成（范围筛完没人时会出现）', () => {
  const xml = readZip(buildXlsx({ sheets: [{ name: '空', headers: ['姓名'], rows: [] }] }))
    .get('xl/worksheets/sheet1.xml').data.toString('utf8');
  assert.ok(xml.includes('<row r="1">'));
  assert.ok(!xml.includes('<row r="2">'));
});

test('列号命名：Z 之后是 AA', () => {
  assert.equal(colName(0), 'A');
  assert.equal(colName(25), 'Z');
  assert.equal(colName(26), 'AA');
  assert.equal(colName(27), 'AB');
});

test('crc32 与已知值一致（"123456789" → 0xCBF43926）', () => {
  assert.equal(crc32(Buffer.from('123456789', 'utf8')), 0xCBF43926);
});

// ── 与实际数据接起来 ────────────────────────────────────────────────────

function setup() {
  const db = openDb(':memory:');
  ensureRules(db, AT);
  db.run("INSERT INTO users(id, student_no, name, class_name, password_hash, created_at) VALUES(1,'20240001','管理员','党政办','x',?)", AT);
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(1,'admin',?)", AT);
  db.run("INSERT INTO users(id, student_no, name, class_name, password_hash, created_at) VALUES(4,'20240004','学工老师','学工办','x',?)", AT);
  db.run("INSERT INTO user_roles(user_id, role, granted_at) VALUES(4,'office',?)", AT);
  db.run("INSERT INTO users(id, student_no, name, class_name, password_hash, created_at) VALUES(2,'20240002','张三','数学 1 班','x',?)", AT);
  db.run("INSERT INTO users(id, student_no, name, class_name, password_hash, created_at) VALUES(3,'20240003','李四','物理 1 班','x',?)", AT);
  db.run("INSERT INTO applications(id, owner_id, title, current_stage, version, created_at, updated_at) VALUES(100,1,'绿化','published',1,?,?)", AT, AT);
  db.run(`INSERT INTO activities(id, application_id, owner_id, title, place, place_key, start_at, end_at, status, version)
          VALUES(200,100,1,'绿化','B205','b205',?,?, 'published',1)`, AT, AT);

  let seq = 0;
  const rec = (studentId, minutes, year) => {
    seq += 1;
    const p = db.run(
      `INSERT INTO participations(source, activity_id, student_id, occurred_on, suggested_minutes, final_minutes, status, ext_ref)
       VALUES('activity', 200, ?, '2026-12-06', ?, ?, 'recorded', ?)`,
      studentId, minutes, minutes, `k${seq}`
    );
    db.run(
      `INSERT INTO ledger(student_id, source, participation_id, minutes, year, ref_key, recorded_by, recorded_at)
       VALUES(?, 'activity', ?, ?, ?, ?, 1, ?)`,
      studentId, Number(p.lastInsertRowid), minutes, year, `part:${Number(p.lastInsertRowid)}`, AT
    );
  };
  rec(2, 120, '2026-2027');
  rec(2, 90, '2026-2027');
  rec(3, 60, '2025-2026');
  return { db, admin: { id: 1 }, office: { id: 4 } };
}

test('工作簿有两张表：汇总一人一行，明细一条记录一行', () => {
  const { db, admin } = setup();
  const wb = buildWorkbook(db, admin, {});
  assert.equal(wb.summaryCount, 2, '两个人');
  assert.equal(wb.detailCount, 3, '三条记录');

  const z = readZip(wb.buffer);
  const summaryXml = z.get('xl/worksheets/sheet1.xml').data.toString('utf8');
  const detailXml = z.get('xl/worksheets/sheet2.xml').data.toString('utf8');
  assert.ok(summaryXml.includes('记录条数'));
  assert.ok(detailXml.includes('劳动日期'));
  assert.ok(summaryXml.includes('<v>3.5</v>'), '张三合计 3.5 小时应是数值');
});

test('xlsx 同样受范围过滤：只导该学年', () => {
  const { db, admin } = setup();
  const wb = buildWorkbook(db, admin, { year: '2025-2026' });
  assert.equal(wb.summaryCount, 1);
  assert.equal(wb.detailCount, 1);
});

test('学工可以导出 xlsx，普通教师不可导出', () => {
  const { db, office } = setup();
  assert.equal(buildWorkbook(db, office, {}).summaryCount, 2);
  assert.throws(() => buildWorkbook(db, { id: 2 }, {}), /管理员或学工/);
});
