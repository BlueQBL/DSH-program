/*!
 * 极简 xlsx 读取器（lib/xlsx.js）
 *
 * 只读「单元格文本」这一层：不碰样式、公式、图表、合并区域。
 * 题库表格要的就是一张二维字符串表，多余的东西读进来反而是负担。
 *
 * 入口：readSheets(buffer) → [{ name, rows: string[][] }]
 */
'use strict';

const { readZip } = require('./zip.js');
const { decodeEntities, attrs } = require('./xml.js');

/** 'A' → 0, 'AB' → 27, 'A1' → 0 */
function columnIndex(ref) {
  const letters = String(ref || '').replace(/[^A-Za-z]/g, '').toUpperCase();
  if (!letters) return -1;
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** 取 <si>/<is> 里的纯文本（多段富文本要拼起来，注音 <rPh> 要丢掉） */
function runText(xml) {
  const body = String(xml || '').replace(/<rPh\b[\s\S]*?<\/rPh>/g, '');
  let out = '';
  const re = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
  let m;
  while ((m = re.exec(body)) !== null) out += decodeEntities(m[1]);
  return out;
}

/** 共享字符串表：<si> 按顺序排列，单元格 t="s" 里存的是下标 */
function parseSharedStrings(xml) {
  const list = [];
  if (!xml) return list;
  const re = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let m;
  while ((m = re.exec(xml)) !== null) list.push(runText(m[1]));
  return list;
}

/** 解析 <sheetData> 下的每一行 */
function parseSheet(xml, sharedStrings) {
  const rows = [];
  if (!xml) return rows;

  const rowRe = /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g;
  let rowMatch;
  while ((rowMatch = rowRe.exec(xml)) !== null) {
    const rowAttrs = attrs(rowMatch[1]);
    const body = rowMatch[2] || '';
    const rowIndex = rowAttrs.r ? Number(rowAttrs.r) - 1 : rows.length;
    const cells = [];

    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cellMatch;
    let cursor = 0;
    while ((cellMatch = cellRe.exec(body)) !== null) {
      const cellAttrs = attrs(cellMatch[1]);
      const inner = cellMatch[2] || '';
      let col = columnIndex(cellAttrs.r);
      if (col < 0) col = cursor;
      cursor = col + 1;

      let value = '';
      const type = cellAttrs.t || 'n';
      if (type === 's') {
        const idx = Number((/<v>([\s\S]*?)<\/v>/.exec(inner) || [])[1]);
        value = Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx] : '';
      } else if (type === 'inlineStr') {
        value = runText(inner);
      } else if (type === 'str') {
        value = decodeEntities((/<v>([\s\S]*?)<\/v>/.exec(inner) || [])[1] || '');
      } else if (type === 'b') {
        value = String((/<v>([\s\S]*?)<\/v>/.exec(inner) || [])[1]) === '1' ? 'TRUE' : 'FALSE';
      } else {
        const v = (/<v>([\s\S]*?)<\/v>/.exec(inner) || [])[1];
        value = v === undefined ? runText(inner) : decodeEntities(v);
      }
      cells[col] = String(value == null ? '' : value).replace(/\r\n?/g, '\n').trim();
    }

    // 补齐空洞，保持列对齐
    const filled = [];
    for (let i = 0; i < cells.length; i += 1) filled.push(cells[i] === undefined ? '' : cells[i]);
    if (filled.some((c) => c !== '')) rows[rowIndex] = filled;
    else if (rows[rowIndex] === undefined) rows[rowIndex] = filled;
  }

  const out = [];
  for (let i = 0; i < rows.length; i += 1) out.push(rows[i] || []);
  return out;
}

/** workbook.xml + rels 找到「工作表名 → 文件路径」，拿不到就退回按文件名排序 */
function resolveSheets(zip) {
  const map = [];
  const workbook = zip.text('xl/workbook.xml') || '';
  const rels = zip.text('xl/_rels/workbook.xml.rels') || '';
  const relMap = new Map();
  const relRe = /<Relationship\b([^>]*?)\/?>/g;
  let relMatch;
  while ((relMatch = relRe.exec(rels)) !== null) {
    const a = attrs(relMatch[1]);
    if (a.Id && a.Target) {
      let target = String(a.Target).replace(/^\//, '');
      if (!target.startsWith('xl/')) target = 'xl/' + target.replace(/^\.\//, '');
      relMap.set(a.Id, target);
    }
  }

  const sheetRe = /<sheet\b([^>]*?)\/?>/g;
  let sheetMatch;
  while ((sheetMatch = sheetRe.exec(workbook)) !== null) {
    const a = attrs(sheetMatch[1]);
    const rid = a['r:id'] || a['relationshipId'] || a.id;
    const file = rid ? relMap.get(rid) : null;
    if (file && zip.has(file)) map.push({ name: a.name || `工作表${map.length + 1}`, file });
  }

  if (map.length) return map;
  return zip.names
    .filter((n) => /^xl\/worksheets\/sheet\d*\.xml$/i.test(n))
    .sort()
    .map((file, i) => ({ name: `Sheet${i + 1}`, file }));
}

/**
 * @param {Buffer} buffer xlsx 文件内容
 * @returns {{name: string, rows: string[][]}[]}
 */
function readSheets(buffer) {
  const zip = readZip(buffer);
  if (!zip.has('xl/workbook.xml') && !zip.names.some((n) => /^xl\/worksheets\//.test(n))) {
    throw new Error('这个文件不像 xlsx（缺少 xl/workbook.xml）');
  }
  const shared = parseSharedStrings(zip.text('xl/sharedStrings.xml'));
  return resolveSheets(zip).map((sheet) => ({
    name: sheet.name,
    rows: parseSheet(zip.text(sheet.file), shared),
  }));
}

module.exports = { readSheets, columnIndex, parseSheet, parseSharedStrings };
