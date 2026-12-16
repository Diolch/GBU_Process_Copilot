// 极简 xlsx 生成
//
// 为什么自己写：项目只依赖 node 内置模块，xlsx 的现成库要么带原生依赖、
// 要么体积远超本项目全部代码。而 xlsx 的容器格式本身并不复杂：
// 一个 ZIP，里面放几段固定结构的 XML。这里就做这件事，够用即止。
//
// 有意不支持的东西：公式、图表、合并单元格、样式套用、日期类型。
// 导出的内容是给人看的表格，不是让人在里面接着算的模型。
// 数字仍以数字写入（Excel 里能直接求和），文字一律用 inlineStr 避免共享字符串表。

import zlib from 'node:zlib';

// ── CRC32（ZIP 每个条目都要） ───────────────────────────────────────────
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c;
  }
  return t;
})();

export function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ── ZIP ────────────────────────────────────────────────────────────────
/**
 * 打一个 ZIP。只做「全部 deflate」这一种最简单的情形：
 * 分卷、加密、ZIP64 都不支持——导出的表格不会有 4GB。
 */
export function zipFiles(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data), 'utf8');
    const crc = crc32(data);
    const comp = zlib.deflateRawSync(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);   // 本地文件头标记
    local.writeUInt16LE(20, 4);           // 需要解压版本 2.0
    local.writeUInt16LE(0x0800, 6);       // 标志：文件名按 UTF-8
    local.writeUInt16LE(8, 8);            // 压缩方法：deflate
    local.writeUInt16LE(0, 10);           // 修改时间（置 0：不谎报时间）
    local.writeUInt16LE(0x21, 12);        // 修改日期 = 1980-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);           // 扩展字段长度
    locals.push(local, nameBuf, comp);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); // 中央目录标记
    central.writeUInt16LE(20, 4);         // 生成版本
    central.writeUInt16LE(20, 6);         // 需要解压版本
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);         // 扩展字段
    central.writeUInt16LE(0, 32);         // 注释
    central.writeUInt16LE(0, 34);         // 磁盘号
    central.writeUInt16LE(0, 36);         // 内部属性
    central.writeUInt32LE(0, 38);         // 外部属性
    central.writeUInt32LE(offset, 42);    // 本地头偏移
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + comp.length;
  }

  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);       // 目录结束标记
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, centralBuf, end]);
}

// ── XML 片段 ───────────────────────────────────────────────────────────
const escXml = (v) => String(v ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  // XML 1.0 不接受这些控制字符，写进去整个文件都会打不开
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');

/** 0 → A，25 → Z，26 → AA */
export function colName(index) {
  let n = index + 1;
  let s = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

/** styleIdx：0 默认，1 加粗（styles.xml 里定义的顺序）。 */
function cellXml(ref, value, styleIdx = 0) {
  if (value === null || value === undefined || value === '') return '';
  const s = styleIdx ? ` s="${styleIdx}"` : '';
  if (typeof value === 'number' && Number.isFinite(value)) {
    return `<c r="${ref}"${s}><v>${value}</v></c>`;
  }
  return `<c r="${ref}"${s} t="inlineStr"><is><t xml:space="preserve">${escXml(value)}</t></is></c>`;
}

function sheetXml(sheet) {
  const cols = sheet.columns ?? [];
  const colXml = cols.length
    ? `<cols>${cols.map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${c.width ?? 14}" customWidth="1"/>`).join('')}</cols>`
    : '';
  const headerRow = `<row r="1">${sheet.headers.map((h, i) => cellXml(`${colName(i)}1`, h, 1)).join('')}</row>`;
  const bodyRows = sheet.rows.map((row, ri) => {
    const r = ri + 2;
    return `<row r="${r}">${row.map((v, ci) => cellXml(`${colName(ci)}${r}`, v)).join('')}</row>`;
  }).join('');
  const lastCol = colName(Math.max(sheet.headers.length - 1, 0));
  const lastRow = sheet.rows.length + 1;

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
${colXml}
<sheetData>${headerRow}${bodyRows}</sheetData>
<autoFilter ref="A1:${lastCol}${lastRow}"/>
</worksheet>`;
}

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>
<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>
<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;

/**
 * 生成一个 xlsx 文件。
 * sheets: [{ name, headers: [], rows: [[]], columns: [{ width }] }]
 * 表格名要短、不能含 []:*?/\ 且不超过 31 字——这几个限制 Excel 会直接判文件损坏。
 */
export function buildXlsx({ sheets }) {
  const list = (sheets ?? []).filter((s) => s && Array.isArray(s.headers));
  if (list.length === 0) throw new Error('没有要写入的表格');

  const safeName = (n, i) => {
    const s = String(n ?? '').replace(/[\[\]:*?/\\]/g, '').trim().slice(0, 31);
    return s || `Sheet${i + 1}`;
  };

  const sheetEntries = list.map((s, i) => ({
    name: `xl/worksheets/sheet${i + 1}.xml`,
    data: sheetXml(s)
  }));

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
${list.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}
</Types>`;

  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

  const workbook = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets>${list.map((s, i) => `<sheet name="${escXml(safeName(s.name, i))}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets>
</workbook>`;

  const workbookRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
${list.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}
<Relationship Id="rId${list.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  return zipFiles([
    { name: '[Content_Types].xml', data: contentTypes },
    { name: '_rels/.rels', data: rootRels },
    { name: 'xl/workbook.xml', data: workbook },
    { name: 'xl/_rels/workbook.xml.rels', data: workbookRels },
    { name: 'xl/styles.xml', data: STYLES },
    ...sheetEntries
  ]);
}

/** 读回 ZIP 里的条目（测试用；也让「打出来的包能不能解开」变成可验证的事）。 */
export function readZip(buf) {
  const out = new Map();
  let i = 0;
  while (i + 30 <= buf.length && buf.readUInt32LE(i) === 0x04034b50) {
    const method = buf.readUInt16LE(i + 8);
    const crc = buf.readUInt32LE(i + 14);
    const compSize = buf.readUInt32LE(i + 18);
    const nameLen = buf.readUInt16LE(i + 26);
    const extraLen = buf.readUInt16LE(i + 28);
    const name = buf.slice(i + 30, i + 30 + nameLen).toString('utf8');
    const start = i + 30 + nameLen + extraLen;
    const comp = buf.slice(start, start + compSize);
    const data = method === 8 ? zlib.inflateRawSync(comp) : comp;
    out.set(name, { data, crc, crcOk: crc32(data) === crc });
    i = start + compSize;
  }
  return out;
}

// ── xlsx 读取（名册/劳动时导入用） ───────────────────────────────────────
// 只读「第一张表」的纯文本单元格，够导入名册用。不还原公式、样式、日期类型。

/** 极简 XML 文本节点提取：把 <t>…</t> 与 <v>…</v> 里的内容按出现顺序抽出来。 */
function xmlTexts(xml, tag) {
  const out = [];
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'g');
  let m;
  while ((m = re.exec(xml)) !== null) {
    out.push(m[1]
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&apos;/g, "'"));
  }
  return out;
}

/** 解析 sharedStrings.xml → 字符串数组。 */
function parseSharedStrings(xml) {
  if (!xml) return [];
  return xmlTexts(xml, 't');
}

/**
 * 解析一个 sheet 的 XML，返回二维数组（行 → 单元格字符串）。
 * 只认两种单元格：t="inlineStr"（直接内联文本）与共享字符串引用（t="s"）。
 * 数字/日期单元格按 <v> 原文返回（名册里学号可能被 Excel 存成数字）。
 */
function parseSheetXml(xml, shared) {
  if (!xml) return [];
  const rows = [];
  const rowRe = /<row[^>]*>([\s\S]*?)<\/row>/g;
  let rowMatch;
  while ((rowMatch = rowRe.exec(xml)) !== null) {
    const cells = [];
    const cellRe = /<c\b([^>]*)>([\s\S]*?)<\/c>|<c\b([^>]*)\/>/g;
    let cellMatch;
    const rowBody = rowMatch[1];
    while ((cellMatch = cellRe.exec(rowBody)) !== null) {
      const attrs = cellMatch[1] || cellMatch[3] || '';
      const inner = cellMatch[2] || '';
      const tMatch = /t="([^"]*)"/.exec(attrs);
      const type = tMatch ? tMatch[1] : null;
      let val = '';
      if (type === 'inlineStr') {
        const tm = /<t[^>]*>([\s\S]*?)<\/t>/.exec(inner);
        val = tm ? tm[1] : '';
      } else if (type === 's') {
        const vm = /<v>([\s\S]*?)<\/v>/.exec(inner);
        const idx = vm ? Number(vm[1]) : -1;
        val = idx >= 0 && idx < shared.length ? shared[idx] : '';
      } else {
        const vm = /<v>([\s\S]*?)<\/v>/.exec(inner);
        val = vm ? vm[1] : '';
      }
      val = val
        .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"').replace(/&apos;/g, "'");
      cells.push(val);
    }
    rows.push(cells);
  }
  return rows;
}

/**
 * 读一个 xlsx 文件为「第一张表」的二维字符串数组。
 * 找不到第一张表返回 []。抛错表示文件根本不像 xlsx（交给调用方当 CSV 兜底）。
 */
export function readXlsxFirstSheet(buf) {
  const zip = readZip(Buffer.isBuffer(buf) ? buf : Buffer.from(buf));
  const sharedXml = zip.get('xl/sharedStrings.xml')?.data.toString('utf8') ?? '';
  const shared = parseSharedStrings(sharedXml);
  // 按工作表编号找第一张：优先 sheet1.xml，兼容少数只写单一 sheet 的生成器
  let sheetXml = zip.get('xl/worksheets/sheet1.xml')?.data.toString('utf8');
  if (!sheetXml) {
    const any = [...zip.keys()].find((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k));
    if (any) sheetXml = zip.get(any)?.data.toString('utf8');
  }
  if (!sheetXml) return [];
  return parseSheetXml(sheetXml, shared).filter((row) => row.some((c) => c !== ''));
}
