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
  /** 留档条数上限（**每个主人**各 400，不是整机；见 store.js 的 trim） */
  records: 400,
  limitMax: 200,
  /** 单条录音文件上限：和上游一样 25MB */
  audioBytes: 25 * 1024 * 1024,
  /** 分句上限：12 分钟的口语大约 200 段，500 段够用；再多就是上游给了怪东西 */
  segments: 500,
  /** 关键词上限（enrich.js 那边还会再收一次，这里是落盘最后一道） */
  keywords: 24,
  /** 说话人上限 */
  speakers: 8,
};

/**
 * 留档的主人。
 *
 * 没有账号的时候这个字段一直不看（不登录 = 本地模式，全在 'local' 这一桶），
 * 但**字段要一直写着**：加了账号之后，老记录不能变成「谁都能看」或者「谁都看不到」。
 * 判据在 lib/auth-rules.js 里（纯函数，record.js 只 require 它，不碰 crypto）。
 */
const { LOCAL_OWNER, normalizeOwner } = require('./auth-rules.js');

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

/* ── 转写之后长出来的那几样东西 ────────────────────────────────
 *
 * 一条留档现在除了正文，还可能带着：
 *   segments      分句 + 时间戳（whisper-1 给的）→ 字幕和说话人划分的原料
 *   translation   译文（翻译功能）
 *   keywords      关键词（关键词提取）
 *   speakers      说话人推定结果（多人对话）
 *   speakerNames  用户给说话人改的名字
 *
 * 全部都要「宽进严出」：上游 / 模型给什么形状都先收下来，
 * 存进留档的时候收成确定的形状。理由很实在 —— 这些东西来自三个不同的地方
 * （上游 ASR、对话模型、我们自己算的），任何一个形状变了都不该让整条留档写不进去。
 */

function normalizeSegments(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, LIMITS.segments)
    .map((s) => ({
      start: Math.max(0, Math.round((Number(s && s.start) || 0) * 1000) / 1000),
      end: Math.max(0, Math.round((Number(s && s.end) || 0) * 1000) / 1000),
      text: clip(String((s && s.text) || '').replace(/\s+/g, ' ').trim(), 400),
    }))
    .filter((s) => s.text && s.end > s.start);
}

function normalizeTranslation(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const text = clip(raw.text, LIMITS.textChars);
  const to = clip(raw.to, 12);
  if (!text.trim() || !to) return null;
  return {
    text,
    to,
    toName: clip(raw.toName, 24) || to,
    model: clip(raw.model, 80),
    /** 译的是多少字的稿子 —— 稿子后来改长了，界面据此提醒「译文可能过期了」 */
    sourceChars: Math.max(0, Number(raw.sourceChars) || 0),
    at: typeof raw.at === 'string' && raw.at ? raw.at : nowIso(),
  };
}

function normalizeKeywords(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw.slice(0, LIMITS.keywords)) {
    const word = clip(String(typeof item === 'string' ? item : (item && (item.word || item.keyword)) || '').trim(), 40);
    if (!word || seen.has(word.toLowerCase())) continue;
    seen.add(word.toLowerCase());
    const weight = Number(item && item.weight);
    out.push({ word, weight: Number.isFinite(weight) ? Math.max(1, Math.min(10, Math.round(weight))) : 5 });
  }
  return out;
}

function normalizeSpeakers(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const list = Array.isArray(raw.speakers) ? raw.speakers : [];
  const turns = Array.isArray(raw.turns) ? raw.turns : [];
  if (!list.length) return null;
  return {
    speakers: list.slice(0, LIMITS.speakers).map((sp, i) => ({
      id: clip(sp && sp.id, 8) || `S${i + 1}`,
      label: clip((sp && sp.label) || `说话人 ${i + 1}`, 24),
      // 音高留着：用户问「凭什么说这是两个人」的时候，界面能把数字摆出来
      f0: Math.max(0, Math.round((Number(sp && sp.f0) || 0) * 10) / 10),
      seconds: Math.max(0, Math.round((Number(sp && sp.seconds) || 0) * 10) / 10),
      chars: Math.max(0, Number(sp && sp.chars) || 0),
    })),
    turns: turns
      .slice(0, LIMITS.segments)
      .map((t) => ({
        speaker: clip(t && t.speaker, 8) || 'S1',
        start: Math.max(0, Math.round((Number(t && t.start) || 0) * 1000) / 1000),
        end: Math.max(0, Math.round((Number(t && t.end) || 0) * 1000) / 1000),
        text: clip(String((t && t.text) || '').trim(), 2000),
      }))
      .filter((t) => t.text),
    confidence: ['good', 'weak', 'none'].includes(raw.confidence) ? raw.confidence : 'weak',
    note: clip(raw.note || '', 240),
    /** 这一份结论是**推定**的 —— 落盘时也标出来，将来没人会把它当成声纹结论 */
    guessed: true,
  };
}

function normalizeSpeakerNames(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    const name = clip(String(value == null ? '' : value).trim(), 24);
    if (/^S\d{1,2}$/.test(String(key)) && name) out[String(key)] = name;
  }
  return out;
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
    // whisper 自动检测出来的语种（language 是用户选的，可能是「自动」= 空）。
    // 存它有两个用处：翻译时判断「原稿本来就是这种语言，不用翻」；
    // 回看留档时知道当时那条到底是什么语言。
    detectedLanguage: clip(input.detectedLanguage, 12),
    model: clip(input.model, 80),
    durationSec: Math.max(0, Math.min(3600, Number(input.durationSec) || 0)),
    audio: normalizeAudio(input.audio),
    source,
    offline: Boolean(input.offline),
    starred: Boolean(input.starred),
    // 谁写的。不登录是 'local'，登录之后是账号 id（判据见 store.js 的 scope）
    owner: normalizeOwner(input.owner),
    // ── 转写之后长出来的那几样 ──
    segments: normalizeSegments(input.segments),
    translation: normalizeTranslation(input.translation),
    keywords: normalizeKeywords(input.keywords),
    speakers: normalizeSpeakers(input.speakers),
    speakerNames: normalizeSpeakerNames(input.speakerNames),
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
    // 摘要里给「有没有」和「几个」，不给全文：抽屉里一屏要放十几条
    segments: Array.isArray(record.segments) ? record.segments.length : 0,
    translation: record.translation ? { to: record.translation.to, toName: record.translation.toName } : null,
    keywords: Array.isArray(record.keywords) ? record.keywords.slice(0, 6).map((k) => k.word) : [],
    speakerCount: record.speakers && record.speakers.speakers ? record.speakers.speakers.length : 0,
    // 这一条归谁。列表里用不上，但排查「怎么这条看不见」时第一眼就要看它
    owner: record.owner,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function sortByUpdated(records) {
  // 时间戳是毫秒精度：同一毫秒里连着存的几条会打平。
  // 打平时**绝不能**拿「进来的顺序」当判据 —— 同一个集合排两遍会翻面（不幂等），
  // 而 trim 正是拿排完的尾巴当「最旧的」删掉的：几百条连着存（认领 / 导入）的时候，
  // 删掉的会是刚存进去的那条。
  // 第二判据用 id：它是 `v_<时间戳36进制>_<4位随机>`，自带时间，稳定、幂等。
  return (records || [])
    .slice()
    .sort(
      (a, b) =>
        String(b.updatedAt).localeCompare(String(a.updatedAt)) || String(b.id || '').localeCompare(String(a.id || ''))
    );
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
        const extra = [];
        if (r.keywords && r.keywords.length) extra.push(`关键词：${r.keywords.map((k) => k.word).join('、')}`);
        if (r.translation && r.translation.text) {
          extra.push(`译文（${r.translation.toName}）：\n${r.translation.text}`);
        }
        return `${head}\n${'-'.repeat(30)}\n${r.text}\n${extra.length ? `\n${extra.join('\n')}\n` : ''}`;
      })
      .join('\n');
    return { mime: 'text/plain; charset=utf-8', ext: 'txt', body: body || '（还没有转写记录）\n' };
  }
  const body = rows
    .map((r) => {
      const meta = [r.createdAt, r.languageName || '自动检测', r.offline ? '离线演示' : r.model].filter(Boolean).join(' · ');
      const parts = [`## ${r.title}\n\n_${meta}_\n\n${r.text}\n`];
      if (r.keywords && r.keywords.length) {
        parts.push(`**关键词**：${r.keywords.map((k) => k.word).join(' · ')}\n`);
      }
      if (r.translation && r.translation.text) {
        parts.push(`### 译文（${r.translation.toName}）\n\n${r.translation.text}\n`);
      }
      if (r.speakers && r.speakers.turns && r.speakers.turns.length) {
        const names = r.speakerNames || {};
        const lines = r.speakers.turns.map((t) => `${names[t.speaker] || t.speaker}：${t.text}`);
        parts.push(`### 说话人（推定）\n\n${lines.join('\n')}\n`);
      }
      return parts.join('\n');
    })
    .join('\n---\n\n');
  return { mime: 'text/markdown; charset=utf-8', ext: 'md', body: `# 拾音 · 语音转写留档（${when}）\n\n${body}` || '（还没有转写记录）\n' };
}

module.exports = {
  LIMITS,
  SOURCES,
  LOCAL_OWNER,
  normalizeOwner,
  nowIso,
  clip,
  makeId,
  randomSuffix,
  normalizeId,
  titleFromText,
  normalizeSegments,
  normalizeTranslation,
  normalizeKeywords,
  normalizeSpeakers,
  normalizeSpeakerNames,
  normalizeRecord,
  summarize,
  sortByUpdated,
  matches,
  exportBundle,
};
