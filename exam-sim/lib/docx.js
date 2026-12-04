/*!
 * 极简 docx 文本读取器（lib/docx.js）
 *
 * Word 题库是「一块文本墙」，没有表格结构可言，所以这里只做一件事：
 * 把 word/document.xml 还原成「一行一段」的纯文本，表格行还原成制表符分隔的一行。
 * 后面的块文本解析器（lib/parse.js）就按行来认题型、认选项、认答案。
 *
 * 入口：readDocxLines(buffer) → string[]
 */
'use strict';

const { readZip } = require('./zip.js');
const { decodeEntities } = require('./xml.js');

const TOKEN = new RegExp(
  [
    '<w:t(?:\\s[^>]*)?>([\\s\\S]*?)</w:t>', // 文本段
    '<w:tab\\s*/>', // 制表符
    '<w:br\\s*/>', // 换行
    '<w:cr\\s*/>', // 回车
    '</w:p>', // 段落结束
    '<w:tr\\b[^>]*>', // 表格行开始
    '</w:tr>', // 表格行结束
    '</w:tc>', // 单元格结束
    '<w:tbl\\b[^>]*>', // 表格开始
    '</w:tbl>', // 表格结束
  ].join('|'),
  'g',
);

/**
 * @param {Buffer} buffer docx 文件内容
 * @returns {string[]} 每行一段文本；表格行是单元格用 \t 连接的一行
 */
function readDocxLines(buffer) {
  const zip = readZip(buffer);
  let xml = zip.text('word/document.xml');
  if (!xml) throw new Error('这个文件不像 docx（缺少 word/document.xml）');

  // 文本框内容会重复出现一次，去掉以免题干重复
  xml = xml.replace(/<w:txbxContent\b[\s\S]*?<\/w:txbxContent>/g, '');
  // 域代码指令不是正文
  xml = xml.replace(/<w:instrText\b[\s\S]*?<\/w:instrText>/g, '');

  const lines = [];
  const rowCells = [];
  let buf = '';
  let inRow = false;

  const flushLine = () => {
    const text = buf.replace(/\u0000/g, '').replace(/\r/g, '');
    if (inRow) rowCells.push(text.trim());
    else lines.push(text.trim());
    buf = '';
  };

  TOKEN.lastIndex = 0;
  let m;
  while ((m = TOKEN.exec(xml)) !== null) {
    const token = m[0];
    if (m[1] !== undefined) {
      buf += decodeEntities(m[1]);
    } else if (token === '<w:tab/>') {
      buf += '\t';
    } else if (token === '<w:br/>' || token === '<w:cr/>') {
      buf += '\n';
    } else if (token === '</w:p>') {
      flushLine();
    } else if (token === '<w:tr>' || /^<w:tr\b/.test(token)) {
      inRow = true;
      rowCells.length = 0;
    } else if (token === '</w:tr>') {
      const cells = rowCells.map((c) => c.replace(/\s*\n\s*/g, ' ').trim());
      while (cells.length && cells[cells.length - 1] === '') cells.pop();
      if (cells.some((c) => c !== '')) lines.push(cells.join('\t'));
      rowCells.length = 0;
      inRow = false;
      buf = '';
    } else if (token === '</w:tc>') {
      // 单元格里的多个段落并成一段（题干里的软换行保留为空格）
      buf = buf.replace(/\s*\n\s*/g, ' ');
    }
    // <w:tbl> / </w:tbl> 不需要特殊处理
  }
  if (buf.trim()) flushLine();

  // 段落里可能夹 \n（w:br），拆成真正的多行，交给块解析器逐行判断
  const out = [];
  for (const line of lines) {
    for (const part of String(line).split('\n')) out.push(part.replace(/[\u00a0\u3000]+/g, (s) => (s.includes('\u3000') ? '\u3000' : ' ')).trimEnd());
  }
  return out;
}

module.exports = { readDocxLines };
