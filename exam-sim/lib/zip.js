/*!
 * 最小 ZIP 读取器（lib/zip.js）
 *
 * 为什么自己写：xlsx 和 docx 本质都是 zip，Node 自带 zlib 能解 deflate，
 * 少一个依赖就少一个「装不上」的理由。只实现读取，写盘不需要。
 *
 * 支持的压缩方式：0（stored）、8（deflate）。zip64 和加密包不支持 —— 遇到就报人话错误。
 */
'use strict';

const zlib = require('node:zlib');

const SIG_EOCD = 0x06054b50;
const SIG_CD = 0x02014b50;
const SIG_LFH = 0x04034b50;

/** 从文件尾部找「目录结束记录」（EOCD 后面可能跟最多 65535 字节注释，所以要回扫） */
function findEocd(buf) {
  if (buf.length < 22) return -1;
  const floor = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= floor; i -= 1) {
    if (buf.readUInt32LE(i) === SIG_EOCD) return i;
  }
  return -1;
}

/**
 * 读中央目录，拿到每个条目的名字、压缩方式、大小、本地头偏移。
 * 大小一律以中央目录为准 —— 写了「数据描述符」的包（flag bit 3）本地头里是 0。
 */
function readEntries(buf) {
  const eocd = findEocd(buf);
  if (eocd < 0) throw new Error('这不是一个有效的 zip 文件（没有找到目录结尾）');

  const total = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (cdOffset === 0xffffffff || total === 0xffff) {
    throw new Error('不支持 zip64 格式的文件（一般不会出现在题库里）');
  }

  const entries = [];
  let p = cdOffset;
  for (let n = 0; n < total; n += 1) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== SIG_CD) break;
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const rawSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const lfhOffset = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen).replace(/\\/g, '/');
    entries.push({ name, method, flags, compSize, rawSize, lfhOffset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** 取出单个条目的解压后内容 */
function extract(buf, entry) {
  const lfh = entry.lfhOffset;
  if (lfh + 30 > buf.length || buf.readUInt32LE(lfh) !== SIG_LFH) {
    throw new Error(`zip 条目头损坏：${entry.name}`);
  }
  if (entry.flags & 0x1) throw new Error(`文件被加密了，读不了：${entry.name}`);
  const nameLen = buf.readUInt16LE(lfh + 26);
  const extraLen = buf.readUInt16LE(lfh + 28);
  const start = lfh + 30 + nameLen + extraLen;
  const body = buf.subarray(start, start + entry.compSize);

  if (entry.method === 0) return Buffer.from(body);
  if (entry.method === 8) {
    try {
      return zlib.inflateRawSync(body, { finishFlush: zlib.constants.Z_SYNC_FLUSH });
    } catch (err) {
      throw new Error(`解压失败（${entry.name}）：${err.message}`);
    }
  }
  throw new Error(`不支持的压缩方式 ${entry.method}：${entry.name}`);
}

/**
 * @param {Buffer} buf zip 文件内容
 * @returns {{names: string[], has: (n: string) => boolean, text: (n: string) => (string|null), buffer: (n: Buffer) => (Buffer|null)}}
 */
function readZip(buf) {
  const entries = readEntries(buf);
  const index = new Map(entries.map((e) => [e.name, e]));
  const cache = new Map();

  const buffer = (name) => {
    const key = String(name).replace(/^\//, '');
    if (cache.has(key)) return cache.get(key);
    const entry = index.get(key);
    if (!entry) {
      cache.set(key, null);
      return null;
    }
    const out = extract(buf, entry);
    cache.set(key, out);
    return out;
  };

  return {
    names: entries.map((e) => e.name),
    has: (name) => index.has(String(name).replace(/^\//, '')),
    buffer,
    text: (name) => {
      const raw = buffer(name);
      return raw ? raw.toString('utf8') : null;
    },
  };
}

module.exports = { readZip, readEntries, extract, findEocd };
