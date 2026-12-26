/*!
 * 拾音 · 语音转写台 —— 语言表（languages.js，服务端与页面共用）
 *
 * 为什么要固定一张表，而不是让用户随手写个字符串：
 *   · 上游的 `language` 参数要的是 ISO-639-1 代码（zh / en / ja …），写错不报错，
 *     只会让识别结果悄悄变差 —— 这种「不报错的错」最难查；
 *   · 界面上那个下拉框得有个确定的候选集，不能凭空猜；
 *   · 留档里存的是代码，回看时要能还原成名字。
 *
 * 留空 = 不传 language，交给模型自己判断（whisper 会自动检测语种）。
 */
'use strict';

/** 自动检测：不传 language 参数 */
const AUTO = { code: '', name: '自动检测', native: 'Auto', hint: '让模型自己判断说的是哪种语言' };

/**
 * whisper 认的语种代码。只放常用的一批，并且**只放 OpenAI-HK 这类聚合平台
 * 一定透传的 ISO-639-1 两字母代码** —— 花哨的自定义代码（比如 zh-CN）
 * 在有些网关会被当成未知语种，反而是个坑。
 */
const LANGUAGES = [
  { code: 'zh', name: '中文', native: '中文', hint: '普通话' },
  { code: 'en', name: '英语', native: 'English', hint: '含各种口音' },
  { code: 'ja', name: '日语', native: '日本語', hint: '' },
  { code: 'ko', name: '韩语', native: '한국어', hint: '' },
  { code: 'yue', name: '粤语', native: '粵語', hint: '部分模型才认，认不得会自动退回中文' },
  { code: 'fr', name: '法语', native: 'Français', hint: '' },
  { code: 'de', name: '德语', native: 'Deutsch', hint: '' },
  { code: 'es', name: '西班牙语', native: 'Español', hint: '' },
  { code: 'pt', name: '葡萄牙语', native: 'Português', hint: '' },
  { code: 'it', name: '意大利语', native: 'Italiano', hint: '' },
  { code: 'ru', name: '俄语', native: 'Русский', hint: '' },
  { code: 'nl', name: '荷兰语', native: 'Nederlands', hint: '' },
  { code: 'pl', name: '波兰语', native: 'Polski', hint: '' },
  { code: 'uk', name: '乌克兰语', native: 'Українська', hint: '' },
  { code: 'tr', name: '土耳其语', native: 'Türkçe', hint: '' },
  { code: 'ar', name: '阿拉伯语', native: 'العربية', hint: '' },
  { code: 'he', name: '希伯来语', native: 'עברית', hint: '' },
  { code: 'hi', name: '印地语', native: 'हिन्दी', hint: '' },
  { code: 'th', name: '泰语', native: 'ไทย', hint: '' },
  { code: 'vi', name: '越南语', native: 'Tiếng Việt', hint: '' },
  { code: 'id', name: '印尼语', native: 'Bahasa Indonesia', hint: '' },
  { code: 'ms', name: '马来语', native: 'Bahasa Melayu', hint: '' },
];

/** 浏览器的 BCP-47 标签 → 上游要的两字母代码（页面上的「自动跟随浏览器」用） */
const BROWSER_TO_CODE = {
  'zh-cn': 'zh',
  'zh-hans': 'zh',
  'zh-sg': 'zh',
  'zh-tw': 'zh',
  'zh-hk': 'yue',
  'zh-hant': 'zh',
  'yue-hk': 'yue',
};

/** 允许的代码集合（含空字符串 = 自动） */
const VALID_CODES = new Set([AUTO.code].concat(LANGUAGES.map((l) => l.code)));

function normalizeLanguage(raw) {
  const text = String(raw == null ? '' : raw).trim().toLowerCase();
  if (!text) return '';
  // 上游只认两字母代码：zh-CN / zh_CN 一律收成 zh，别让拼写差异变成识别质量问题
  const head = text.split(/[-_]/)[0];
  const mapped = BROWSER_TO_CODE[text] || '';
  if (mapped) return mapped;
  if (VALID_CODES.has(text)) return text;
  if (VALID_CODES.has(head)) return head;
  return '';
}

/** 给界面用的清单：自动检测排第一个 */
function forUi() {
  return [AUTO].concat(LANGUAGES.map((l) => ({ code: l.code, name: l.name, native: l.native, hint: l.hint })));
}

/** 代码 → 中文名（留档列表里显示「中文」「英语」，而不是 zh / en） */
function nameOf(code) {
  const raw = String(code == null ? '' : code).trim();
  if (!raw) return '自动检测';
  const key = normalizeLanguage(raw);
  // 表里没有的代码原样回：回「自动检测」会把「不认识的代码」说成「没指定语言」，
  // 那是两件事，在排查留档里那条记录到底是什么语言的时候尤其误导
  if (!key) return raw;
  const hit = LANGUAGES.find((l) => l.code === key);
  return hit ? hit.name : key;
}

/** 从浏览器的 navigator.language 猜一个默认语种 */
function fromBrowser(tag) {
  const text = String(tag == null ? '' : tag).trim().toLowerCase();
  if (!text) return '';
  return BROWSER_TO_CODE[text] || normalizeLanguage(text);
}

module.exports = { AUTO, LANGUAGES, VALID_CODES, normalizeLanguage, forUi, nameOf, fromBrowser };
