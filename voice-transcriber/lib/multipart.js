/*!
 * 拾音 · 语音转写台 —— multipart/form-data 解析（multipart.js，仅服务端）
 *
 * 为什么自己写这 60 行：这个项目「零依赖」，而浏览器上传录音唯一自然的方式就是
 * multipart/form-data（`fetch(url, { body: formData })`）。Node 有 undici 的
 * `Request.formData()` 能用，但它要先把整个请求重新包成一个 Request 对象，
 * 出错时的信息（哪个字段、超没超限）全糊成一句，而且行为随 Node 版本漂。
 * 自己解析能把「请求体过大」「找不到音频字段」变成给用户看的话。
 *
 * 只做必须的那部分：解析字段和文件、限制总大小和分段数量、把二进制原样留住。
 * 不做（也用不到）：嵌套 multipart、Content-Transfer-Encoding 解码、流式解析。
 */
'use strict';

/** 从 content-type 里取 boundary */
function boundaryOf(contentType) {
  const text = String(contentType || '');
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(text);
  if (!m) return '';
  return String(m[1] || m[2] || '').trim();
}

function isMultipart(contentType) {
  return /^multipart\/form-data/i.test(String(contentType || ''));
}

/** 解析 content-disposition: form-data; name="audio"; filename="a.webm" */
function dispositionOf(headerBlock) {
  const text = String(headerBlock || '');
  const nameMatch = /\bname="([^"]*)"/i.exec(text) || /\bname=([^;]+)/i.exec(text);
  const fileMatch = /\bfilename="([^"]*)"/i.exec(text) || /\bfilename=([^;]+)/i.exec(text);
  const typeMatch = /^content-type:\s*(.+)$/im.exec(text);
  return {
    name: nameMatch ? String(nameMatch[1] || nameMatch[2] || '').trim() : '',
    filename: fileMatch ? String(fileMatch[1] || fileMatch[2] || '').trim() : '',
    contentType: typeMatch ? String(typeMatch[1] || '').trim() : '',
    isFile: Boolean(fileMatch),
  };
}

/**
 * 解析 multipart 请求体。
 *
 * @param {Buffer} body 整个请求体
 * @param {string} contentType 请求头里的 content-type
 * @param {{maxBytes?: number, maxParts?: number}} [options]
 * @returns {{fields: Object<string,string>, files: Object<string,{filename:string, contentType:string, buffer:Buffer, size:number}>}}
 */
function parse(body, contentType, options) {
  const opt = options || {};
  const maxParts = Number(opt.maxParts) > 0 ? Number(opt.maxParts) : 32;
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body || []);
  const boundary = boundaryOf(contentType);
  if (!boundary) throw new Error('请求头里没有 multipart 的 boundary');
  if (opt.maxBytes && buf.length > opt.maxBytes) {
    throw new Error(`请求体过大（${Math.round(buf.length / 1024 / 1024)}MB）`);
  }

  const delimiter = Buffer.from(`--${boundary}`);
  const fields = {};
  const files = {};

  let cursor = buf.indexOf(delimiter);
  if (cursor < 0) throw new Error('请求体里找不到 multipart 分隔符');
  let parts = 0;

  while (cursor >= 0) {
    parts += 1;
    if (parts > maxParts) throw new Error('multipart 分段过多');
    const afterDelim = cursor + delimiter.length;
    // 结尾的 --boundary-- 就是结束
    if (buf[afterDelim] === 0x2d && buf[afterDelim + 1] === 0x2d) break;

    // 跳过分隔符后面的 CRLF
    let start = afterDelim;
    if (buf[start] === 0x0d && buf[start + 1] === 0x0a) start += 2;
    else if (buf[start] === 0x0a) start += 1;

    const next = buf.indexOf(delimiter, start);
    if (next < 0) break;

    let end = next;
    // 分段内容末尾那个 CRLF 属于分隔符，不算内容
    if (buf[end - 2] === 0x0d && buf[end - 1] === 0x0a) end -= 2;
    else if (buf[end - 1] === 0x0a) end -= 1;

    const chunk = buf.subarray(start, Math.max(start, end));
    const headerEnd = chunk.indexOf('\r\n\r\n');
    const headerEndAlt = headerEnd < 0 ? chunk.indexOf('\n\n') : headerEnd;
    if (headerEndAlt >= 0) {
      const headerText = chunk.subarray(0, headerEndAlt).toString('utf8');
      const valueStart = headerEndAlt + (headerEnd >= 0 ? 4 : 2);
      const value = chunk.subarray(valueStart);
      const meta = dispositionOf(headerText);
      if (meta.name) {
        if (meta.isFile) {
          files[meta.name] = {
            filename: meta.filename || `${meta.name}.bin`,
            contentType: meta.contentType || 'application/octet-stream',
            buffer: Buffer.from(value),
            size: value.length,
          };
        } else {
          fields[meta.name] = value.toString('utf8');
        }
      }
    }
    cursor = next;
  }

  return { fields, files };
}

module.exports = { parse, boundaryOf, isMultipart, dispositionOf };
