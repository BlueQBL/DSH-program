/*!
 * 判分（lib/grade.js）
 *
 * 判分规则集中在这一个文件里，因为它是「能不能信任这个软件」的核心：
 *   单选 / 判断  → 唯一答案，对就是分
 *   多选        → 三种给分方式（全对才给 / 漏选给一半 / 漏选按比例）
 *   填空        → 逐空比对，忽略空格、全半角、大小写、标点；支持「北京/北京市」这种多写法
 *   简答 / 论述 → 不自动判分，标记为「待人工评阅」，绝不给假分数
 */
'use strict';

const Parse = require('./parse.js');

const LETTERS = 'ABCDEFGH';

/** 只比内容：全角转半角、去空白、去标点、忽略大小写 */
function normalizeText(text) {
  return String(text == null ? '' : text)
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\s+/g, '')
    .toLowerCase()
    .replace(/[。，、；：！？'"“”‘’（）()【】[\]《》<>·.,;:!?\-_/\\|]/g, '');
}

/** 填空题：'北京/北京市' 里任意一个对上就算对 */
function matchFill(expected, given) {
  const want = String(expected == null ? '' : expected).trim();
  const got = normalizeText(given);
  if (!got) return false;
  const alternates = want.split(/\s*(?:\/|或者|或|\|)\s*/).filter(Boolean);
  for (const alt of alternates) {
    const norm = normalizeText(alt);
    if (!norm) continue;
    if (norm === got) return true;
    // 只容忍「多写/少写一点点」（≥60% 重合），否则「存储器」会被「存储器与控制器」判对
    const shorter = norm.length <= got.length ? norm : got;
    const longer = norm.length <= got.length ? got : norm;
    if (shorter.length >= 3 && longer.includes(shorter) && shorter.length / longer.length >= 0.6) return true;
  }
  return false;
}

function normalizeKeys(input) {
  const list = Array.isArray(input)
    ? input
    : String(input == null ? '' : input)
        .toUpperCase()
        .split(/[^A-H]+/);
  const out = [];
  for (const raw of list) {
    const key = String(raw).trim().slice(0, 1).toUpperCase();
    if (key && LETTERS.includes(key) && !out.includes(key)) out.push(key);
  }
  return out.sort();
}

function sameSet(a, b) {
  if (a.length !== b.length) return false;
  return a.every((item, i) => item === b[i]);
}

function isSubset(part, whole) {
  return part.length > 0 && part.every((item) => whole.includes(item));
}

function round(value) {
  return Math.round(value * 100) / 100;
}

/**
 * 判一道题
 * @param {object} question
 * @param {{keys?: string[], text?: string, blanks?: string[]}} response
 * @param {{score?: number, multiScoreMode?: 'all'|'half'|'partial', fillPartial?: boolean}} [opts]
 * @returns {{status: 'correct'|'wrong'|'partial'|'blank'|'manual', correct: (boolean|null), score: number, max: number}}
 */
function judgeOne(question, response, opts = {}) {
  const max = Number(opts.score) > 0 ? Number(opts.score) : Number(question && question.score) > 0 ? Number(question.score) : 1;
  const resp = response || {};
  const type = question && question.type;

  if (!Parse.isObjective(type)) {
    const touched = Boolean(
      (resp.text && String(resp.text).trim()) ||
        (Array.isArray(resp.keys) && resp.keys.length) ||
        (Array.isArray(resp.blanks) && resp.blanks.some((b) => String(b || '').trim())),
    );
    return { status: 'manual', correct: null, score: 0, max, touched };
  }

  if (Parse.isChoiceType(type)) {
    const answer = normalizeKeys(question.answer);
    const keys = normalizeKeys(resp.keys);
    if (!keys.length) return { status: 'blank', correct: false, score: 0, max };
    if (sameSet(keys, answer)) return { status: 'correct', correct: true, score: max, max };

    if (type === 'multiple' || type === 'indef') {
      const mode = opts.multiScoreMode || 'all';
      if (isSubset(keys, answer)) {
        if (mode === 'half') return { status: 'partial', correct: false, score: round(max * 0.5), max };
        if (mode === 'partial') return { status: 'partial', correct: false, score: round((max * keys.length) / Math.max(1, answer.length)), max };
      }
    }
    return { status: 'wrong', correct: false, score: 0, max };
  }

  // 填空
  const answers = Array.isArray(question.answer) ? question.answer : [String(question.answer == null ? '' : question.answer)];
  const given = Array.isArray(resp.blanks) && resp.blanks.length
    ? resp.blanks.map((b) => String(b == null ? '' : b))
    : String(resp.text == null ? '' : resp.text).split(/\s*[;；]\s*/);
  if (!given.some((b) => String(b).trim())) return { status: 'blank', correct: false, score: 0, max };

  let hits = 0;
  for (let i = 0; i < answers.length; i += 1) {
    if (matchFill(answers[i], given[i])) hits += 1;
  }
  if (hits === answers.length) return { status: 'correct', correct: true, score: max, max };
  if (hits > 0 && opts.fillPartial !== false) {
    return { status: 'partial', correct: false, score: round((max * hits) / Math.max(1, answers.length)), max, hits, blanks: answers.length };
  }
  return { status: 'wrong', correct: false, score: 0, max, hits, blanks: answers.length };
}

/** 答案的「给人看」形式：判断题给出对错文字，选择题给「A、C」 */
function answerText(question) {
  if (!question) return '';
  const type = question.type;
  const keys = Array.isArray(question.answer) ? question.answer : [];
  if (Parse.isChoiceType(type)) {
    if (type === 'judge' && question.options) {
      const hit = question.options.find((o) => o.key === keys[0]);
      return hit ? hit.text : keys.join('、');
    }
    return keys.join('、') || String(question.answerRaw || '');
  }
  if (type === 'fill') return keys.join('；');
  return keys.join('\n') || String(question.answerRaw || '');
}

/** 作答的「给人看」形式 */
function responseText(question, response) {
  const resp = response || {};
  if (Parse.isChoiceType(question && question.type)) {
    const keys = normalizeKeys(resp.keys);
    if (question.type === 'judge' && question.options) {
      const hit = question.options.find((o) => o.key === keys[0]);
      return hit ? hit.text : keys.join('、');
    }
    return keys.join('、');
  }
  if (Array.isArray(resp.blanks) && resp.blanks.length) return resp.blanks.join('；');
  return String(resp.text == null ? '' : resp.text);
}

module.exports = { normalizeText, matchFill, normalizeKeys, judgeOne, answerText, responseText, sameSet, isSubset };
