/*!
 * 拾音 · 语音转写台 —— 留档记录的形状（record.js）
 *
 * 纯函数，不碰文件系统：怎么「规范化一条记录」「怎么排」「怎么导出」全在这里，
 * server.js 和 test/ 都用它。store.js 只管落盘。
 *
 * 一条留档长这样：
 *   {
 *     id, title,                 // 标题默认取正文第一行
 *     text,                      // 用户**当前**的正文（改过之后就是改过的）
 *     originalText,              // 第一次转写出来的原样 —— 有了它才能说「改过 3 处」
 *     edited,                    // text !== originalText
 *     language, languageName,    // 语种代码与中文名（自动检测时 language 是 ''）
 *     model,                     // 哪个模型转的（换模型之后回看才知道差别在哪）
 *     durationSec,               // 录音时长（客户端报的，wav 头里也有）
 *     audio: { file, bytes, mime, format }, // 原始录音（可以再听一遍）
 *     source,                    // mic（麦克风）/ upload（拖进来的文件）/ offline（离线演示）
 *     offline,                   // 这条是不是离线演示引擎给的假结果 —— 必须标出来
 *     starred, createdAt, updatedAt
 *   }
 *
 * 「离线演示」这条标记很重要：没配 Key 的时候离线引擎会给一段示例文字，
 * 那玩意儿要是进了留档又不标记，将来没人分得清哪条是真转的、哪条是演示的。
 */
'use strict';

const LIMITS = {
  /** 正文上限：10 分钟的口语大约是 1500~3000 字，2 万字绰绰有余 */
  textChars: 20000,
  titleChars: 60,
  /** 留档条数上限（整机），超了从最旧的开始清，星标的一律留住 */
  records: 400,
  limitMax: 200,
  /** 单条录音文件上限：和上游一样 25MB */
  audioBytes: 25 * 1024 * 1024,
};

const SOURCES = new Set(['mic', 'upload', 'offline']);

function nowIso() {
  return new Date().toISOString();
}

function clip(value, max) {
  const text = String(value == null ? '' : value);
  if (!max || text.length <= max) return text;
  return text.slice(0, max);
}

function randomSuffix() {
  return Math.random().toString(36).slice(2, 6) || 'x';
}

/** 记录 id：v_<时间戳36进制>_<4位随机>。按时间能排，也不容易撞 */
function makeId() {
  return `v_${Date.now().toString(36)}_${randomSuffix()}`;
}

function normalizeId(raw) {
  const text = String(raw == null ? '' : raw).trim();
  return /^[A-Za-z0-9_-]{4,60}$/.test(text) ? text : makeId();
}

/** 标题默认取第一行非空文本，超过 24 字截断 */
function titleFromText(text) {
  const line = String(text == null ? '' : text)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!line) return '未命名转写';
  return clip(line, 24) + (line.length > 24 ? '…' : '');
}

function normalizeAudio(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const file = clip(raw.file, 120);
  if (!file) return null;
  const bytes = Number(raw.bytes) || 0;
  return {
    file,
    bytes: bytes > 0 ? bytes : 0,
    mime: clip(raw.mime, 60) || 'audio/webm',
    format: clip(raw.format, 16) || 'webm',
  };
}

function normalizeRecord(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const text = clip(input.text, LIMITS.textChars);
  const originalRaw = typeof input.originalText === 'string' ? clip(input.originalText, LIMITS.textChars) : text;
  const source = SOURCES.has(input.source) ? input.source : 'mic';
  const createdAt = typeof input.createdAt === 'string' && input.createdAt ? input.createdAt : nowIso();
  return {
    id: normalizeId(input.id),
    title: clip(String(input.title || '').trim(), LIMITS.titleChars) || titleFromText(text),
    text,
    originalText: originalRaw,
    edited: text !== originalRaw,
    language: clip(input.language, 12),
    languageName: clip(input.languageName, 24),
    model: clip(input.model, 80),
    durationSec: Math.max(0, Math.min(3600, Number(input.durationSec) || 0)),
    audio: normalizeAudio(input.audio),
    source,
    offline: Boolean(input.offline),
    starred: Boolean(input.starred),
    createdAt,
    updatedAt: typeof input.updatedAt === 'string' && input.updatedAt ? input.updatedAt : createdAt,
  };
}

/** 列表里显示用的摘要：不带正文全文，避免一次传太多 */
function summarize(record) {
  const excerpt = clip(String(record.text || '').replace(/\s+/g, ' '), 90);
  const chars = String(record.text || '').length;
  return {
    id: record.id,
    title: record.title,
    excerpt,
    chars,
    edited: record.edited,
    language: record.language,
    languageName: record.languageName,
    model: record.model,
    durationSec: record.durationSec,
    audio: record.audio ? { bytes: record.audio.bytes, format: record.audio.format } : null,
    source: record.source,
    offline: record.offline,
    starred: record.starred,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function sortByUpdated(records) {
  return (records || []).slice().sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

/** 筛选：关键词（标题 + 正文）、语种、星标 */
function matches(record, options) {
  const o = options || {};
  if (o.starred && !record.starred) return false;
  if (o.language && record.language !== o.language) return false;
  const q = String(o.q || '').trim().toLowerCase();
  if (!q) return true;
  const haystack = `${record.title}\n${record.text}\n${record.originalText}`.toLowerCase();
  return q.split(/\s+/).every((word) => haystack.includes(word));
}

/** 导出：md / txt / json 三种，都是给人看的或给机器读的，不掺花活 */
function exportBundle(records, format) {
  const rows = sortByUpdated(records || []);
  const when = new Date().toISOString().slice(0, 10);
  if (format === 'json') {
    return { mime: 'application/json; charset=utf-8', ext: 'json', body: JSON.stringify(rows, null, 2) };
  }
  if (format === 'txt') {
    const body = rows
      .map((r) => {
        const head = `${r.title}\n${r.createdAt}${r.languageName ? ` · ${r.languageName}` : ''}${r.offline ? ' · 离线演示' : ''}`;
        return `${head}\n${'-'.repeat(30)}\n${r.text}\n`;
      })
      .join('\n');
    return { mime: 'text/plain; charset=utf-8', ext: 'txt', body: body || '（还没有转写记录）\n' };
  }
  const body = rows
    .map((r) => {
      const meta = [r.createdAt, r.languageName || '自动检测', r.offline ? '离线演示' : r.model].filter(Boolean).join(' · ');
      return `## ${r.title}\n\n_${meta}_\n\n${r.text}\n`;
    })
    .join('\n---\n\n');
  return { mime: 'text/markdown; charset=utf-8', ext: 'md', body: `# 拾音 · 语音转写留档（${when}）\n\n${body}` || '（还没有转写记录）\n' };
}

module.exports = {
  LIMITS,
  SOURCES,
  nowIso,
  clip,
  makeId,
  randomSuffix,
  normalizeId,
  titleFromText,
  normalizeRecord,
  summarize,
  sortByUpdated,
  matches,
  exportBundle,
};
