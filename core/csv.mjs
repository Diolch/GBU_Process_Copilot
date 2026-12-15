// CSV 拆行
//
// 单独放在 core 的原因：名册导入与签到导入都要拆同一套 Excel 导出的文件，
// 两处各写一遍必然出现「一边认制表符、一边不认」这类差异，且很难看出来。
//
// 只做两件事：去掉 BOM/统一换行、按 CSV 规则拆一行。不做类型判断、不碰数据库。

/** 统一编码层面的差异：BOM 会让第一列表头变成 "\uFEFF姓名"，看起来像认不出表头。 */
export function normalizeCsv(text) {
  return String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

/**
 * 拆一行。逗号为主；整行有制表符且无逗号时按制表符（从 Excel 直接复制粘贴的常见结果）。
 * 引号包裹字段内允许逗号与换行转义（""），避免「班级写成 数学 1 班, 二组」被切断。
 */
export function splitCsvLine(line) {
  const cells = [];
  let cur = '';
  let quoted = false;
  const sep = line.includes('\t') && !line.includes(',') ? '\t' : ',';
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i += 1; } else { quoted = false; }
      } else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === sep) { cells.push(cur); cur = ''; }
    else cur += ch;
  }
  cells.push(cur);
  return cells.map((c) => c.trim());
}
