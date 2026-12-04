/*!
 * XML / 文本小工具（lib/xml.js）
 *
 * 只做解析 Excel / Word 时真正需要的那几件事：解实体、取属性、剥标签、猜编码。
 * 不追求通用 XML 解析器 —— OOXML 是机器生成的，标签规整，正则够用且更快。
 */
'use strict';

const NAMED = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: '　',
  middot: '·',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  ldquo: '“',
  rdquo: '”',
  lsquo: '‘',
  rsquo: '’',
  times: '×',
  divide: '÷',
  deg: '°',
  plusmn: '±',
};

/** 解 XML/HTML 实体：命名实体查表，数字实体直转，未知的保持原样 */
function decodeEntities(text) {
  return String(text == null ? '' : text).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (all, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X'
        ? Number.parseInt(body.slice(2), 16)
        : Number.parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return all;
      try {
        return String.fromCodePoint(code);
      } catch {
        return all;
      }
    }
    const key = body.toLowerCase();
    return Object.prototype.hasOwnProperty.call(NAMED, key) ? NAMED[key] : all;
  });
}

/** 从一段标签文本里取属性值：attrs('<c r="A1" t="s">') → {r:'A1', t:'s'} */
function attrs(source) {
  const out = {};
  const re = /([:\w.-]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(String(source || ''))) !== null) {
    out[m[1]] = decodeEntities(m[3] !== undefined ? m[3] : m[4]);
  }
  return out;
}

/**
 * 猜文本编码。
 * 国内题库 txt/csv 有相当比例是 GBK 存的；Node 18+ 自带 full-icu，TextDecoder 能解 gb18030。
 */
function decodeText(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (!buf.length) return '';

  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.toString('utf8', 3);
  if (buf[0] === 0xff && buf[1] === 0xfe) {
    try {
      return new TextDecoder('utf-16le').decode(buf.subarray(2));
    } catch {
      /* 落到下面 */
    }
  }
  if (buf[0] === 0xfe && buf[1] === 0xff) {
    try {
      return new TextDecoder('utf-16be').decode(buf.subarray(2));
    } catch {
      /* 落到下面 */
    }
  }

  const asUtf8 = buf.toString('utf8');
  if (!asUtf8.includes('\uFFFD')) return asUtf8;

  for (const enc of ['gb18030', 'gbk', 'big5']) {
    try {
      const text = new TextDecoder(enc, { fatal: false }).decode(buf);
      if (!text.includes('\uFFFD')) return text;
    } catch {
      /* 当前 Node 没有这个编码，试下一个 */
    }
  }
  return asUtf8;
}

/** 看起来像二进制（题库里出现就说明传错了文件） */
function looksBinary(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const head = buf.subarray(0, Math.min(2048, buf.length));
  if (!head.length) return false;
  let weird = 0;
  for (const byte of head) {
    if (byte === 0) return true;
    if (byte < 0x09) weird += 1;
    else if (byte > 0x0d && byte < 0x20) weird += 1;
  }
  return weird / head.length > 0.1;
}

/** 把 HTML 片段转成「行 + 制表符」的纯文本（复制网页题库时用得上） */
function htmlToText(html) {
  let s = String(html || '');
  s = s.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/(p|div|li|h[1-6]|section|article|tr)>/gi, '\n');
  s = s.replace(/<\/(td|th)>/gi, '\t');
  s = s.replace(/<img[^>]*?src\s*=\s*("([^"]*)"|'([^']*)')[^>]*>/gi, (all, _q, dq, sq) => {
    const src = dq || sq || '';
    return src ? `<img src="${src}">` : '';
  });
  s = s.replace(/<[^>]+>/g, '');
  return decodeEntities(s);
}

module.exports = { decodeEntities, attrs, decodeText, looksBinary, htmlToText };
