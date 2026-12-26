'use strict';

/**
 * 语种表：语种代码收得对不对、中文名还原得出不出得来。
 * 这一层看着无聊，但「zh-CN 被原样发给上游」这种错是不报错的错 —— 只会让识别变差，
 * 所以必须钉住。
 */

const { eq, ok, not, has, group, report } = require('./harness.js');
const Languages = require('../lib/languages.js');

(async () => {
  await group('语种代码归一', async () => {
    eq(Languages.normalizeLanguage('zh'), 'zh', 'zh 原样');
    eq(Languages.normalizeLanguage('zh-CN'), 'zh', 'zh-CN 收成 zh');
    eq(Languages.normalizeLanguage('zh_CN'), 'zh', 'zh_CN 收成 zh');
    eq(Languages.normalizeLanguage('ZH-tw'), 'zh', '大写也认');
    eq(Languages.normalizeLanguage('zh-HK'), 'yue', 'zh-HK 归到粤语');
    eq(Languages.normalizeLanguage('en-US'), 'en', 'en-US 收成 en');
    eq(Languages.normalizeLanguage(''), '', '空 = 自动');
    eq(Languages.normalizeLanguage(null), '', 'null = 自动');
    eq(Languages.normalizeLanguage('klingon'), '', '不认识的语种退回自动，不硬发');
  });

  await group('中文名', async () => {
    eq(Languages.nameOf('zh'), '中文', 'zh → 中文');
    eq(Languages.nameOf('en'), '英语', 'en → 英语');
    eq(Languages.nameOf(''), '自动检测', '空 → 自动检测');
    eq(Languages.nameOf('xx'), 'xx', '不认识的代码原样回，不假装知道');
  });

  await group('给界面的清单', async () => {
    const list = Languages.forUi();
    eq(list[0].code, '', '自动检测排第一');
    eq(list[0].name, '自动检测', '自动检测的名字');
    ok(list.length > 20, '语种数量够用（>20）');
    ok(list.some((l) => l.code === 'zh' && l.name === '中文'), '有中文');
    ok(list.some((l) => l.code === 'ja' && l.name === '日语'), '有日语');
    ok(list.every((l) => typeof l.code === 'string' && typeof l.name === 'string'), '每项都有 code 与 name');
    // 代码不能重复：下拉框里重复的 value 会让用户选了 A 却显示 B
    eq(new Set(list.map((l) => l.code)).size, list.length, '代码不重复');
  });

  await group('从浏览器语言猜', async () => {
    eq(Languages.fromBrowser('zh-CN'), 'zh', 'zh-CN → zh');
    eq(Languages.fromBrowser('ja-JP'), 'ja', 'ja-JP → ja');
    eq(Languages.fromBrowser(''), '', '空字符串 → 空');
    not(Languages.fromBrowser('undefined'), '不把字符串 undefined 当语种');
  });

  await group('只有表里的代码才会被放行', async () => {
    ok(Languages.VALID_CODES.has(''), '空代码合法');
    ok(Languages.VALID_CODES.has('zh'), 'zh 合法');
    not(Languages.VALID_CODES.has('zh-CN'), 'zh-CN 不在表里（会被归一成 zh）');
    // 每个 LANGUAGES 项都应该在 VALID_CODES 里，别出现「表里有、白名单里没有」
    ok(
      Languages.LANGUAGES.every((l) => Languages.VALID_CODES.has(l.code)),
      '表里每一项都在白名单里'
    );
  });

  await group('面向用户的提示不空话', async () => {
    const yue = Languages.forUi().find((l) => l.code === 'yue');
    has(yue.hint, '部分模型', '粤语的 hint 说清了它不总被认');
  });

  report('languages');
})();
