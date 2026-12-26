/*!
 * 拾音 · 语音转写台 —— 转写之后的两件「文字活」（enrich.js，仅服务端）
 *
 *   1. 翻译：把转写稿翻成用户选的目标语言
 *   2. 关键词：从转写稿里抽出最重要的那些词
 *
 * 两件都走对话模型（为什么不是专用接口，见 lib/chat.js 的文件头）。
 *
 * ── 三条不写成「能跑」就不管的规矩 ────────────────────────────────
 *
 * A. **原文是哪种语言，译文就是要哪种语言，这两件事不要互相污染。**
 *    转写稿是口语，里面有口误、重复、错别字（whisper 对口语的处理本来就是这样）。
 *    翻译提示词里要说清楚「按最合理的理解翻，不要加注释」，否则模型会在译文里
 *    夹一句「（原文疑似有误）」—— 那种东西进了译文就没法用了。
 *
 * B. **模型输出的 JSON 一定要宽松解析。**
 *    这台网关不让用 response_format（见 chat.js 第 1 条），所以只能靠提示词约束。
 *    提示词约束的典型翻车有三种，全都见过：
 *      · 包了一层 ```json ``` 代码围栏
 *      · 前面先说一句「好的，这是关键词：」再给 JSON
 *      · 用单引号、或者最后一个元素后面多个逗号
 *    只做 `JSON.parse` 的话，这三种全会变成「提取失败」，
 *    而模型其实已经把答案给出来了 —— 那是白白浪费一次成功的调用。
 *
 * C. **失败要分得清「这次没成」和「这个功能不可用」。**
 *    每个能力（translate / keywords）各自带 ok 和 message：
 *    翻译挂了不该让关键词一起失败，反之亦然。
 */
'use strict';

const Chat = require('./chat.js');
const Languages = require('./languages.js');

const LIMITS = {
  /** 关键词最多留几个 */
  keywords: 14,
  /** 一次请求最多喂给模型的正文（再长就截断并说明） */
  textChars: 12000,
  /** 翻译分段时每段的字数上限 */
  chunkChars: 2000,
  /** 译文 + 关键词的原文字数上限（和留档正文上限一致） */
  maxChars: 20000,
};

/** 关键词的权重范围：1..10，越高越重要 */
function clampWeight(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 5;
  // 有的模型给 0..1 的小数，有的给百分制，一律收进 1..10
  if (n > 0 && n <= 1) return Math.max(1, Math.min(10, Math.round(n * 10)));
  return Math.max(1, Math.min(10, Math.round(n)));
}

/**
 * 宽松解析模型吐出来的 JSON。
 *
 * @param {string} raw 模型输出的原文
 * @returns {{value: any, how: ''|'direct'|'fenced'|'sliced'}} how 说明是怎么认出来的（排查用）
 */
function parseJsonLoose(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return { value: null, how: '' };

  const direct = tryParse(text);
  if (direct !== undefined) return { value: direct, how: 'direct' };

  // ```json {...} ``` —— 围栏先扒掉
  const fenced = text.replace(/```(?:json|javascript|js)?\s*([\s\S]*?)```/i, '$1').trim();
  if (fenced && fenced !== text) {
    const parsed = tryParse(fenced);
    if (parsed !== undefined) return { value: parsed, how: 'fenced' };
  }

  // 前后有多余的话：从第一个 { 或 [ 起，按括号配平抠出一段
  for (const source of [fenced, text]) {
    const slice = sliceBalanced(source);
    if (!slice) continue;
    const parsed = tryParse(slice);
    if (parsed !== undefined) return { value: parsed, how: 'sliced' };
  }

  return { value: null, how: '' };
}

function tryParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    // 再给一次机会：去掉对象 / 数组尾部多余的逗号（模型很爱这么干）
    try {
      return JSON.parse(String(text).replace(/,\s*([}\]])/g, '$1'));
    } catch {
      return undefined;
    }
  }
}

/** 从一堆文字里，按括号配平抠出第一段完整的 {...} 或 [...] */
function sliceBalanced(text) {
  const s = String(text || '');
  const startObj = s.indexOf('{');
  const startArr = s.indexOf('[');
  let start = -1;
  if (startObj >= 0 && startArr >= 0) start = Math.min(startObj, startArr);
  else start = Math.max(startObj, startArr);
  if (start < 0) return '';
  const open = s[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inString = false;
  let quote = '';
  for (let i = start; i < s.length; i += 1) {
    const ch = s[i];
    if (inString) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) inString = false;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = true;
      quote = ch;
      continue;
    }
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return s.slice(start, i + 1);
    }
  }
  return '';
}

/**
 * 这段文字是不是「词、词、词」这种列表？
 *
 * 只有这种才值得在 JSON 认不出来的时候当关键词兜底。
 * 条件是：至少有 2 个词、每个都不长、整段也不长。
 * 一句正常的话（「这段我实在看不出关键词」）分不出 2 个短词 —— 而那正是我们要拒的。
 */
function looksLikeWordList(text) {
  const s = String(text == null ? '' : text).trim();
  if (!s || s.length > 400) return false;
  const parts = s.split(/[,，、\n]/).map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2) return false;
  return parts.every((p) => p.length <= 30);
}

/**
 * 把模型给的「关键词」围成一条整齐的清单。
 *
 * 模型可能给：字符串数组、对象数组（word / keyword / term / name + weight / score）、
 * 一整个逗号分隔的字符串、甚至包了一层 {keywords:[…]}。全都收进来。
 */
function normalizeKeywords(input) {
  let raw = input;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    raw = raw.keywords || raw.items || raw.words || raw.result || raw.data || [];
  }
  if (typeof raw === 'string') raw = raw.split(/[,，、\n]/);
  if (!Array.isArray(raw)) return [];

  const seen = new Set();
  const out = [];
  for (const item of raw) {
    let word = '';
    let weight = 5;
    if (typeof item === 'string' || typeof item === 'number') {
      word = String(item);
    } else if (item && typeof item === 'object') {
      word = String(item.word || item.keyword || item.term || item.name || item.text || '');
      weight = clampWeight(item.weight != null ? item.weight : item.score != null ? item.score : item.importance);
    }
    word = word
      .replace(/^[\s"'`“”‘’「」『』《》【】\[\]（）()]+|[\s"'`“”‘’「」『』《》【】\[\]（）()]+$/g, '')
      .replace(/[。！？，、；：,.!?;:]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!word) continue;
    if (word.length > 30) word = word.slice(0, 30);
    const key = word.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ word, weight });
  }
  // 权重高的在前；同权重按出现顺序（稳定排序）
  return out
    .map((item, i) => Object.assign({}, item, { _i: i }))
    .sort((a, b) => b.weight - a.weight || a._i - b._i)
    .slice(0, LIMITS.keywords)
    .map(({ word, weight }) => ({ word, weight }));
}

/**
 * 把长文本切成适合翻译的几段。
 *
 * 为什么 >2000 字要切：一次要翻完 2 万字，模型容易把后半段压缩掉或者干脆截断
 * （finish_reason=length）。切段之后每段都短，质量稳定，失败也只损失那一小段。
 * 切点尽量落在段末 / 句末 —— 在半句话中间切开，译文的语法会被劈坏。
 */
function splitForTranslate(text, maxChars) {
  const max = Number(maxChars) > 0 ? Number(maxChars) : LIMITS.chunkChars;
  const source = String(text == null ? '' : text);
  if (!source.trim()) return [];
  if (source.length <= max) return [source];

  const out = [];
  let rest = source;
  while (rest.length > max) {
    const window = rest.slice(0, max);
    // 优先级：段末（\n\n）> 换行 > 句末标点 > 逗号 > 硬切
    const marks = ['\n\n', '\n', '。', '！', '？', '. ', '! ', '? ', '，', '；', ', ', '; '];
    let cut = -1;
    for (const mark of marks) {
      const at = window.lastIndexOf(mark);
      if (at > max * 0.4) {
        cut = at + mark.length;
        break;
      }
    }
    if (cut <= 0) cut = max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest.trim()) out.push(rest);
  return out;
}

/** 目标语言的中文名（提示词里要写给人看，写「en」不如写「英语」） */
function targetName(code) {
  const key = Languages.normalizeLanguage(code);
  if (!key) return '';
  return Languages.nameOf(key);
}

const TRANSLATE_SYSTEM = (toName) =>
  [
    `你是专业笔译。把用户给你的文本翻译成${toName}。`,
    '硬性要求：',
    '1. 只输出译文本身。不要解释、不要复述原文、不要加引号、不要用 markdown 代码块、不要写“译文：”这种前缀。',
    '2. 保留原文的换行和分段。原文是一段就输出一段。',
    '3. 原文是口语转写稿，可能有口误、重复、错别字。按最合理的理解翻，不要在译文里加注释或「疑似」「可能」这类词。',
    '4. 人名、地名、品牌名、数字、时间保持原样，不要意译。',
  ].join('\n');

const KEYWORDS_SYSTEM = [
  '你是文本分析助手。从用户给你的转写稿里提取关键词。',
  '只输出一个 JSON 对象，不要 markdown 代码块，不要任何解释文字。形状如下：',
  '{"keywords":[{"word":"关键词","weight":8}]}',
  '要求：',
  '1. 6 到 12 个关键词，按重要程度排序。',
  '2. weight 是 1 到 10 的整数，表示这个词对理解全文有多重要。',
  '3. keyword 一律用原文里出现过的词，尽量短（中文 2-6 个字，英文 1-3 个词）。',
  '4. 不要整句、不要标点、不要「的」「了」「然后」这类停用词。',
].join('\n');

/**
 * 翻译一段文字。
 *
 * @param {object} options text, to, 以及 chat 相关（apiKey, baseUrl, candidates, log, signal, model）
 * @returns {Promise<{ok:boolean, text:string, to:string, toName:string, model:string, chars:number, chunks:number, note:string, message:string, ms:number}>}
 */
async function translate(options) {
  const o = options || {};
  const startedAt = Date.now();
  const source = String(o.text == null ? '' : o.text);
  const to = Languages.normalizeLanguage(o.to);
  const toName = targetName(to);

  const base = { ok: false, text: '', to, toName, model: '', chars: 0, chunks: 0, note: '', message: '', ms: 0 };
  if (!source.trim()) return Object.assign(base, { message: '没有可翻译的正文' });
  if (!to) return Object.assign(base, { message: '没选目标语言' });

  // 原稿本来就是这种语言：不花这个钱，但要说清楚为什么没翻
  const from = Languages.normalizeLanguage(o.from || o.detected);
  if (from && from === to) {
    return Object.assign(base, {
      ok: true,
      text: source,
      chars: source.length,
      same: true,
      note: `原稿本来就是${toName}，没有重复翻译`,
      ms: Date.now() - startedAt,
    });
  }

  const clipped = source.length > LIMITS.maxChars ? source.slice(0, LIMITS.maxChars) : source;
  const chunks = splitForTranslate(clipped);
  const done = [];
  const failed = [];
  let model = '';
  let usageTokens = 0;

  for (let i = 0; i < chunks.length; i += 1) {
    try {
      const out = await Chat.chatWithFallback(
        Object.assign({}, o, {
          messages: [
            { role: 'system', content: TRANSLATE_SYSTEM(toName) },
            { role: 'user', content: chunks[i] },
          ],
          temperature: 0.2,
          maxTokens: 4096,
        })
      );
      if (out.model) model = out.model;
      if (out.usage) usageTokens += Number(out.usage.total_tokens) || 0;
      done.push(out.text);
      if (out.finishReason === 'length') failed.push(`第 ${i + 1} 段被长度上限截断`);
    } catch (err) {
      const message = String((err && err.message) || err);
      failed.push(`第 ${i + 1} 段没翻成：${message}`);
      if (typeof o.log === 'function') o.log(`翻译第 ${i + 1}/${chunks.length} 段失败：${message}`);
    }
  }

  if (!done.length) {
    return Object.assign(base, {
      message: failed.length ? failed[0] : '翻译没给出结果',
      model,
      chunks: chunks.length,
      ms: Date.now() - startedAt,
    });
  }

  const text = done.join(chunks.length > 1 ? '\n\n' : '');
  const notes = [];
  if (clipped.length < source.length) notes.push(`原文超过 ${LIMITS.maxChars} 字，只翻了前 ${LIMITS.maxChars} 字`);
  if (failed.length) notes.push(`${failed.length} 段没翻成（${failed[0]}）`);
  return Object.assign(base, {
    ok: true,
    text,
    model,
    chars: text.length,
    chunks: chunks.length,
    usage: usageTokens || null,
    note: notes.join('；'),
    message: '',
    ms: Date.now() - startedAt,
  });
}

/**
 * 提取关键词。
 *
 * @param {object} options text 以及 chat 相关
 * @returns {Promise<{ok:boolean, items:Array<{word:string,weight:number}>, model:string, note:string, message:string, ms:number}>}
 */
async function extractKeywords(options) {
  const o = options || {};
  const startedAt = Date.now();
  const source = String(o.text == null ? '' : o.text).trim();
  const base = { ok: false, items: [], model: '', note: '', message: '', ms: 0 };
  if (!source) return Object.assign(base, { message: '没有可提取关键词的正文' });

  const clipped = source.length > LIMITS.textChars ? source.slice(0, LIMITS.textChars) : source;
  let out;
  try {
    out = await Chat.chatWithFallback(
      Object.assign({}, o, {
        messages: [
          { role: 'system', content: KEYWORDS_SYSTEM },
          { role: 'user', content: clipped },
        ],
        // 抽词是确定性活，温度给低一点；给 0.2 是因为 0 反而容易一条道走到黑
        temperature: 0.2,
        maxTokens: 800,
      })
    );
  } catch (err) {
    return Object.assign(base, { message: String((err && err.message) || err), ms: Date.now() - startedAt });
  }

  const parsed = parseJsonLoose(out.text);
  // JSON 认不出来时的最后一条路：整段就是一个「词、词、词」列表。
  // 但要卡死条件 —— 不卡的话，模型回一句「这段我实在看不出关键词」会被
  // 当成一个叫「这段我实在看不出关键词」的关键词显示出来，那比失败还糟。
  const items = normalizeKeywords(parsed.value != null ? parsed.value : looksLikeWordList(out.text) ? out.text : []);
  if (!items.length) {
    return Object.assign(base, {
      model: out.model || '',
      message: `模型回了东西，但里面认不出关键词（${out.text.slice(0, 80).replace(/\s+/g, ' ')}…）`,
      ms: Date.now() - startedAt,
    });
  }
  const notes = [];
  if (clipped.length < source.length) notes.push(`原文超过 ${LIMITS.textChars} 字，只看了前 ${LIMITS.textChars} 字`);
  if (parsed.how && parsed.how !== 'direct') notes.push(`模型输出的 JSON 有点毛（${parsed.how}），已经认出来了`);
  return Object.assign(base, {
    ok: true,
    items,
    model: out.model || '',
    note: notes.join('；'),
    usage: (out.usage && out.usage.total_tokens) || null,
    ms: Date.now() - startedAt,
  });
}

/**
 * 跑一遍用户点名要的那几件事。
 *
 * `want` 里每一项互相独立：翻译挂了不影响关键词，关键词挂了不影响翻译。
 * 这样界面上可以「译文这格报错、关键词那格照常显示」，而不是整块一起哑掉。
 *
 * @param {object} options text, want: string[], to, from, 以及 chat 相关
 * @returns {Promise<{ok:boolean, live:boolean, model:string, translate?:object, keywords?:object, note:string}>}
 */
async function run(options) {
  const o = options || {};
  const want = Array.isArray(o.want) ? o.want.filter((w) => ['translate', 'keywords'].includes(w)) : [];
  const result = { ok: true, live: o.live !== false, model: '', note: '' };
  if (!want.length) {
    return Object.assign(result, { ok: false, note: '没说要做哪件事（want 里要有 translate 或 keywords）' });
  }
  if (o.live === false) {
    const message = `离线演示引擎不调用对话模型：翻译和关键词提取都需要接入模型（${o.reason || '没有 API Key'}）`;
    if (want.includes('translate')) result.translate = { ok: false, text: '', toName: '', message, note: '' };
    if (want.includes('keywords')) result.keywords = { ok: false, items: [], message, note: '' };
    return Object.assign(result, { note: message });
  }

  const text = String(o.text == null ? '' : o.text);
  if (want.includes('translate')) {
    result.translate = await translate(
      Object.assign({}, o, { text, to: o.to, from: o.from || o.detected })
    );
    if (!result.model && result.translate.model) result.model = result.translate.model;
  }
  if (want.includes('keywords')) {
    result.keywords = await extractKeywords(Object.assign({}, o, { text }));
    if (!result.model && result.keywords.model) result.model = result.keywords.model;
  }
  return result;
}

module.exports = {
  LIMITS,
  TRANSLATE_SYSTEM,
  KEYWORDS_SYSTEM,
  clampWeight,
  looksLikeWordList,
  parseJsonLoose,
  sliceBalanced,
  normalizeKeywords,
  splitForTranslate,
  targetName,
  translate,
  extractKeywords,
  run,
};
