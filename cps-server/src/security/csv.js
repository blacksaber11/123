'use strict';

/**
 * CSV 导出，防公式注入：以 = + @ 制表符 回车 开头，或 - 后接非数字的单元格前置单引号。
 */
function safeCell(value) {
  if (value === undefined || value === null) return '';
  let s = String(value);
  if (/^[=+@\t\r]/.test(s) || /^-[^0-9]/.test(s)) s = "'" + s;
  if (/^[\t\r]/.test(s)) s = "'" + s;
  return s;
}
function csvEscape(value) {
  const s = safeCell(value);
  if (/[",\n\r]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}
function toCsv(headers, rows) {
  const lines = [];
  lines.push(headers.map(csvEscape).join(','));
  for (const row of rows) {
    if (Array.isArray(row)) lines.push(row.map(csvEscape).join(','));
    else lines.push(headers.map(h => csvEscape(row[h])).join(','));
  }
  return '\ufeff' + lines.join('\r\n') + '\r\n';
}

module.exports = { safeCell, csvEscape, toCsv };
