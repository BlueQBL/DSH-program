/*!
 * 判分（js/judge.js）—— 浏览器端
 *
 * 和 lib/grade.js 是同一套规则的浏览器版：练习时点一下就要出对错，不能等一次网络往返。
 * 两份代码必须有且只有一份是权威的，所以：
 *   · 这文件用 UMD 写法，Node 里也能 require；
 *   · test/judge.test.js 拿同一批用例同时喂给两份实现，结果必须一模一样。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Judge = factory();
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  const LETTERS = 'ABCDEFGH';
  const OBJECTIVE = { single: 1, multiple: 1, indef: 1, judge: 1, fill: 1 };
  const CHOICE = { single: 1, multiple: 1, indef: 1, judge: 1 };

  function isObjective(type) {
    return Boolean(OBJECTIVE[type]);
  }

  function isChoice(type) {
    return Boolean(CHOICE[type]);
  }

  function normalizeText(text) {
    return String(text == null ? '' : text)
      .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
      .replace(/\s+/g, '')
      .toLowerCase()
      .replace(/[。，、；：！？'"“”‘’（）()【】[\]《》<>·.,;:!?\-_/\\|]/g, '');
  }

  function matchFill(expected, given) {
    const want = String(expected == null ? '' : expected).trim();
    const got = normalizeText(given);
    if (!got) return false;
    const alternates = want.split(/\s*(?:\/|或者|或|\|)\s*/).filter(Boolean);
    for (const alt of alternates) {
      const norm = normalizeText(alt);
      if (!norm) continue;
      if (norm === got) return true;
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

  function judgeOne(question, response, opts) {
    const options = opts || {};
    const max = Number(options.score) > 0 ? Number(options.score) : Number(question && question.score) > 0 ? Number(question.score) : 1;
    const resp = response || {};
    const type = question && question.type;

    if (!isObjective(type)) {
      const touched = Boolean(
        (resp.text && String(resp.text).trim()) ||
          (Array.isArray(resp.keys) && resp.keys.length) ||
          (Array.isArray(resp.blanks) && resp.blanks.some((b) => String(b || '').trim())),
      );
      return { status: 'manual', correct: null, score: 0, max, touched };
    }

    if (isChoice(type)) {
      const answer = normalizeKeys(question.answer);
      const keys = normalizeKeys(resp.keys);
      if (!keys.length) return { status: 'blank', correct: false, score: 0, max };
      if (sameSet(keys, answer)) return { status: 'correct', correct: true, score: max, max };

      if (type === 'multiple' || type === 'indef') {
        const mode = options.multiScoreMode || 'all';
        if (isSubset(keys, answer)) {
          if (mode === 'half') return { status: 'partial', correct: false, score: round(max * 0.5), max };
          if (mode === 'partial') return { status: 'partial', correct: false, score: round((max * keys.length) / Math.max(1, answer.length)), max };
        }
      }
      return { status: 'wrong', correct: false, score: 0, max };
    }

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
    if (hits > 0 && options.fillPartial !== false) {
      return { status: 'partial', correct: false, score: round((max * hits) / Math.max(1, answers.length)), max, hits, blanks: answers.length };
    }
    return { status: 'wrong', correct: false, score: 0, max, hits, blanks: answers.length };
  }

  return { normalizeText, matchFill, normalizeKeys, sameSet, isSubset, judgeOne, isObjective, isChoice };
});
