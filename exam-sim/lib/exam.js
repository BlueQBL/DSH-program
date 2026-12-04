/*!
 * 组卷与练习会话（lib/exam.js）
 *
 * 两件事放在一起，因为它们其实是同一件事的两面 —— 从题库里「挑出一组题」：
 *   练习会话：按顺序 / 随机 / 章节 / 题型 / 错题 / 收藏 / 精选 挑，不设时间，边做边看解析
 *   模拟考试：按试卷配置（每题型抽多少题、多少分、限时多久）组一张卷子，交卷后统一判分
 */
'use strict';

const Parse = require('./parse.js');
const Grade = require('./grade.js');

/** 练习入口（顺序按 UI 里的展示顺序排） */
const MODES = [
  { key: 'sequential', label: '顺序练习', hint: '按题库顺序从头刷到尾' },
  { key: 'random', label: '随机练习', hint: '打乱顺序，检验真实掌握度' },
  { key: 'chapter', label: '章节练习', hint: '按章节专项突破' },
  { key: 'type', label: '题型练习', hint: '按题型专项突破' },
  { key: 'wrong', label: '错题重练', hint: '只做错过的题' },
  { key: 'hard', label: '易错题', hint: '错过两次以上的硬骨头' },
  { key: 'favorite', label: '我的收藏', hint: '手动收藏的题' },
  { key: 'refined', label: '精选题', hint: '按章节均衡抽取约 35% 的题' },
];

const DEFAULT_CONFIG = {
  name: '模拟考试',
  // 键的顺序就是卷面里题型的先后：单选 → 多选 → 不定项 → 判断 → 填空 → 简答 → 论述
  counts: { single: 40, multiple: 30, indef: 0, judge: 30, fill: 0, short: 0, essay: 0 },
  scores: { single: 1, multiple: 1, indef: 1, judge: 1, fill: 2, short: 5, essay: 5 },
  durationMin: 60,
  passScore: 90,
  showAnswer: 'after', // after = 交卷后显示答案；never = 只给分数
  multiScoreMode: 'all', // all = 全部选对才得分；half = 漏选得一半；partial = 按正确选项数均分
  shuffleOptions: false,
  shuffleQuestions: true, // 题目乱序（默认打乱；关掉就按题库顺序出）
  priority: 'none', // none = 纯随机；wrong = 错题优先；new = 未做题优先
};

function toInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : fallback;
}

function clamp(value, min, max, fallback) {
  const n = toInt(value, fallback);
  return Math.min(max, Math.max(min, n));
}

function shuffle(list, random) {
  const out = list.slice();
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function groupByType(questions) {
  const map = new Map();
  for (const q of questions) {
    if (!map.has(q.type)) map.set(q.type, []);
    map.get(q.type).push(q);
  }
  return map;
}

/** 题型的固定先后：单选 → 多选 → 不定项 → 判断 → 填空 → 简答 → 论述 */
const TYPE_ORDER = Parse.TYPE_LIST.map((item) => item.key);

function typeRank(type) {
  const at = TYPE_ORDER.indexOf(type);
  return at < 0 ? TYPE_ORDER.length : at;
}

/** 按题型分组，组内保持传进来的顺序（错题重练的「错得多在前」靠这个保住） */
function orderByType(list) {
  const buckets = groupByType(list);
  return [...buckets.keys()]
    .sort((a, b) => typeRank(a) - typeRank(b))
    .flatMap((type) => buckets.get(type));
}

/**
 * 题型内乱序。
 * **只打乱每个题型内部的顺序，题型之间的先后不动** —— 刷题时最烦的是
 * 单选、判断、填空来回横跳，脑子得一直换挡。所以乱序永远是「一、单选题 里面的顺序打乱」，
 * 而不是把整库倒进搅拌机。
 */
function shuffleWithinType(list, random) {
  const buckets = groupByType(list);
  return [...buckets.keys()]
    .sort((a, b) => typeRank(a) - typeRank(b))
    .flatMap((type) => shuffle(buckets.get(type), random));
}

/** 按题库实际题量给一套「开箱即用」的试卷配置 */
function suggestConfig(summary) {
  const byType = (summary && summary.byType) || {};
  const counts = {
    single: Math.min(40, byType.single || 0),
    multiple: Math.min(30, byType.multiple || 0),
    indef: 0,
    judge: Math.min(30, byType.judge || 0),
    fill: 0,
    short: 0,
    essay: 0,
  };
  const scores = { ...DEFAULT_CONFIG.scores };
  const total = Object.keys(counts).reduce((sum, type) => sum + counts[type] * scores[type], 0);
  const totalScore = total || 100;
  return {
    ...DEFAULT_CONFIG,
    counts,
    scores,
    durationMin: Math.max(10, Math.min(180, Math.round((total || 40) * 1.2))),
    passScore: Math.round(totalScore * 0.6),
  };
}

/**
 * 把前端交上来的配置收成合法值。
 * 题数只压一个硬上限（500），**不**按题库实际数量截断 ——
 * 用户要 40 道但题库只有 20 道时，应该照实告诉他「只抽到 20」，
 * 而不是悄悄改小他的设置。缺多少由 buildPaper 的 shortage 报回来。
 */
function normalizeConfig(input, summary) {
  const raw = input && typeof input === 'object' ? input : {};
  const counts = {};
  const scores = {};
  for (const type of Object.keys(DEFAULT_CONFIG.counts)) {
    // 没写的题型就当「不进卷」（0 道），而不是悄悄塞回默认值 —— 用户以为只考单选，结果混进 8 道判断，很吓人
    counts[type] = clamp(raw.counts && raw.counts[type], 0, 500, 0);
    scores[type] = clamp(raw.scores && raw.scores[type], 0, 100, DEFAULT_CONFIG.scores[type]);
  }
  void summary;
  const totalScore = Object.keys(counts).reduce((sum, type) => sum + counts[type] * scores[type], 0);
  const totalCount = Object.keys(counts).reduce((sum, type) => sum + counts[type], 0);
  return {
    name: String(raw.name || DEFAULT_CONFIG.name).slice(0, 60),
    counts,
    scores,
    durationMin: clamp(raw.durationMin, 1, 600, DEFAULT_CONFIG.durationMin),
    passScore: clamp(raw.passScore, 0, Math.max(1, totalScore), Math.round(totalScore * 0.6)),
    showAnswer: raw.showAnswer === 'never' ? 'never' : 'after',
    multiScoreMode: ['all', 'half', 'partial'].includes(raw.multiScoreMode) ? raw.multiScoreMode : 'all',
    shuffleOptions: Boolean(raw.shuffleOptions),
    shuffleQuestions: raw.shuffleQuestions !== false, // 默认乱序；显式传 false 才按题库顺序
    priority: ['none', 'wrong', 'new'].includes(raw.priority) ? raw.priority : 'none',
    totalCount,
    totalScore,
  };
}

/** 抽题时给每题算一个「优先级」，小的先抽 */
function priorityScore(question, progress, priority) {
  const wrong = (progress && progress.wrong) || {};
  const entry = wrong[question.id];
  const times = entry ? Number(entry.times) || 0 : 0;
  if (priority === 'wrong') return times > 0 ? -times : 1;
  if (priority === 'new') return times > 0 ? 1 : 0;
  return 0;
}

/**
 * 抽题。
 * randomize=false 表示「题目乱序」关掉了：优先级相同时保持题库原顺序（Array.sort 是稳定的），
 * 于是同一份配置抽出来的卷子可复现，适合想按题库顺序过一遍的人。
 */
function pickQuestions(pool, want, { progress, priority = 'none', random = Math.random, randomize = true } = {}) {
  if (want <= 0 || !pool.length) return [];
  const scored = pool.map((q) => ({ q, weight: priorityScore(q, progress, priority) + (randomize ? random() : 0) }));
  scored.sort((a, b) => a.weight - b.weight);
  return scored.slice(0, want).map((item) => item.q);
}

function optionOrder(question, enabled, random) {
  const keys = (question.options || []).map((o) => o.key);
  if (!enabled || question.type === 'judge' || keys.length < 3) return keys;
  return shuffle(keys, random);
}

/**
 * 组一张模拟卷
 * @param {object} bank
 * @param {object} config normalizeConfig 之后的配置
 * @param {object} [progress]
 * @param {{random?: () => number}} [opts]
 */
function buildPaper(bank, config, progress, opts = {}) {
  const random = opts.random || Math.random;
  const questions = Array.isArray(bank.questions) ? bank.questions : [];
  const byType = groupByType(questions);
  const items = [];
  const shortage = {};

  for (const type of Object.keys(DEFAULT_CONFIG.counts)) {
    const want = Number(config.counts[type]) || 0;
    if (!want) continue;
    const pool = byType.get(type) || [];
    const picked = pickQuestions(pool, want, {
      progress,
      priority: config.priority,
      random,
      randomize: config.shuffleQuestions !== false,
    });
    shortage[type] = { want, got: picked.length, available: pool.length };
    for (const question of picked) {
      items.push({
        qid: question.id,
        type: question.type,
        score: Number(config.scores[type]) || 1,
        order: optionOrder(question, config.shuffleOptions, random),
      });
    }
  }

  const maxScore = items.reduce((sum, item) => sum + item.score, 0);
  return {
    id: `paper_${Date.now().toString(36)}${Math.floor(random() * 1e4).toString(36)}`,
    createdAt: new Date().toISOString(),
    config,
    items,
    shortage,
    totalCount: items.length,
    maxScore: Math.round(maxScore * 100) / 100,
  };
}

/**
 * 交卷判分
 * @param {object} paper buildPaper 的结果
 * @param {object} bank
 * @param {Record<string, {keys?: string[], text?: string, blanks?: string[]}>} responses
 */
function gradePaper(paper, bank, responses) {
  const byId = new Map((bank.questions || []).map((q) => [q.id, q]));
  const answers = responses && typeof responses === 'object' ? responses : {};
  const stats = {
    single: { total: 0, correct: 0, wrong: 0, blank: 0, manual: 0, partial: 0, earned: 0, max: 0 },
    multiple: { total: 0, correct: 0, wrong: 0, blank: 0, manual: 0, partial: 0, earned: 0, max: 0 },
    indef: { total: 0, correct: 0, wrong: 0, blank: 0, manual: 0, partial: 0, earned: 0, max: 0 },
    judge: { total: 0, correct: 0, wrong: 0, blank: 0, manual: 0, partial: 0, earned: 0, max: 0 },
    fill: { total: 0, correct: 0, wrong: 0, blank: 0, manual: 0, partial: 0, earned: 0, max: 0 },
    short: { total: 0, correct: 0, wrong: 0, blank: 0, manual: 0, partial: 0, earned: 0, max: 0 },
    essay: { total: 0, correct: 0, wrong: 0, blank: 0, manual: 0, partial: 0, earned: 0, max: 0 },
  };

  let earned = 0;
  let maxScore = 0;
  const items = [];

  for (const item of paper.items || []) {
    const question = byId.get(item.qid);
    if (!question) continue;
    const response = answers[item.qid] || {};
    const result = Grade.judgeOne(question, response, {
      score: item.score,
      multiScoreMode: paper.config.multiScoreMode,
    });
    earned += result.score;
    maxScore += result.max;

    const bucket = stats[question.type] || (stats[question.type] = { total: 0, correct: 0, wrong: 0, blank: 0, manual: 0, partial: 0, earned: 0, max: 0 });
    bucket.total += 1;
    bucket.earned += result.score;
    bucket.max += result.max;
    if (result.status === 'correct') bucket.correct += 1;
    else if (result.status === 'partial') bucket.partial += 1;
    else if (result.status === 'blank') bucket.blank += 1;
    else if (result.status === 'manual') bucket.manual += 1;
    else bucket.wrong += 1;

    items.push({
      qid: item.qid,
      type: question.type,
      score: result.score,
      max: result.max,
      status: result.status,
      correct: result.correct,
      keys: Grade.normalizeKeys(response.keys),
      answerText: Grade.answerText(question),
      responseText: Grade.responseText(question, response),
      order: item.order,
    });
  }

  earned = Math.round(earned * 100) / 100;
  maxScore = Math.round(maxScore * 100) / 100;
  const passScore = Number(paper.config.passScore) || 0;

  return {
    earned,
    maxScore,
    passScore,
    pass: earned >= passScore,
    rate: maxScore > 0 ? Math.round((earned / maxScore) * 1000) / 10 : 0,
    correctCount: items.filter((i) => i.status === 'correct').length,
    partialCount: items.filter((i) => i.status === 'partial').length,
    wrongCount: items.filter((i) => i.status === 'wrong').length,
    blankCount: items.filter((i) => i.status === 'blank').length,
    manualCount: items.filter((i) => i.status === 'manual').length,
    wrongQids: items.filter((i) => i.status === 'wrong' || i.status === 'partial').map((i) => i.qid),
    byType: stats,
    items,
  };
}

/* ── 练习会话 ───────────────────────────────────────────── */

/** 精选题：按章节分层，每层挑约 35%，错题和没做过的排前面 */
function refinedPool(questions, progress, random) {
  const target = Math.max(1, Math.round(questions.length * 0.35));
  const groups = new Map();
  for (const q of questions) {
    const key = q.chapter || '未分章节';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(q);
  }
  const wrong = (progress && progress.wrong) || {};
  const picked = [];
  for (const list of groups.values()) {
    const take = Math.max(1, Math.round(list.length * 0.35));
    const scored = list.map((q) => {
      const times = Number((wrong[q.id] || {}).times) || 0;
      return { q, weight: -times + random() };
    });
    scored.sort((a, b) => a.weight - b.weight);
    picked.push(...scored.slice(0, take).map((item) => item.q));
  }
  if (picked.length > target) return shuffle(picked, random).slice(0, target);
  if (picked.length < target) {
    const seen = new Set(picked.map((q) => q.id));
    const rest = questions.filter((q) => !seen.has(q.id));
    picked.push(...shuffle(rest, random).slice(0, target - picked.length));
  }
  return picked;
}

/**
 * 生成一组练习
 * @param {{bank: object, progress?: object, mode?: string, type?: string, chapter?: string, size?: number, shuffleOptions?: boolean, shuffleQuestions?: boolean, offset?: number, random?: () => number}} input
 */
function buildSession(input = {}) {
  const bank = input.bank || { questions: [] };
  const progress = input.progress || {};
  const random = input.random || Math.random;
  const mode = MODES.some((m) => m.key === input.mode) ? input.mode : 'sequential';
  const all = Array.isArray(bank.questions) ? bank.questions : [];
  const wrongMap = progress.wrong || {};
  const favorites = new Set(progress.favorites || []);

  let pool = all;
  let title = MODES.find((m) => m.key === mode).label;
  let startIndex = 0;

  if (mode === 'sequential') {
    pool = all;
    startIndex = Math.max(0, Math.min(all.length, Number(input.offset) || 0));
    pool = all.slice(startIndex);
  } else if (mode === 'random') {
    pool = shuffleWithinType(all, random);
    title = '随机练习';
  } else if (mode === 'chapter') {
    const chapter = String(input.chapter || '');
    pool = all.filter((q) => (q.chapter || '未分章节') === chapter);
    title = chapter ? `章节练习 · ${chapter}` : '章节练习';
  } else if (mode === 'type') {
    const type = String(input.type || '');
    pool = all.filter((q) => q.type === type);
    title = `题型练习 · ${Parse.typeLabel(type)}`;
  } else if (mode === 'wrong') {
    pool = all.filter((q) => wrongMap[q.id]).sort((a, b) => (Number(wrongMap[b.id].times) || 0) - (Number(wrongMap[a.id].times) || 0));
    title = '错题重练';
  } else if (mode === 'hard') {
    pool = all.filter((q) => Number((wrongMap[q.id] || {}).times) >= 2).sort((a, b) => (Number(wrongMap[b.id].times) || 0) - (Number(wrongMap[a.id].times) || 0));
    title = '易错题';
  } else if (mode === 'favorite') {
    pool = all.filter((q) => favorites.has(q.id));
    title = '我的收藏';
  } else if (mode === 'refined') {
    pool = refinedPool(all, progress, random);
    title = '精选题';
  }

  // 题目乱序：只在**题型内部**打乱，题型之间的先后永远固定
  let shuffled = false;
  if (input.shuffleQuestions && mode !== 'random' && mode !== 'refined') {
    pool = shuffleWithinType(pool, random);
    shuffled = true;
    if (mode === 'sequential') startIndex = 0; // 打乱之后「第几题起」就没意义了
  }

  // 除了「顺序练习且不乱序」（要尊重题库原顺序），其余模式都按题型归拢
  if (mode !== 'sequential' || shuffled) pool = orderByType(pool);

  const available = pool.length;
  // 不传 size 就是「全部题目」—— 之前默认 100，220 题的题库只能练到前 100 题
  const size = Math.max(1, Math.min(2000, Number(input.size) || available || 1));
  const picked = pool.slice(0, size);
  if (shuffled) title = `${title} · 题型内乱序`;

  // 顺序练习、随机练习支持「指定起始位置」
  if (mode === 'chapter' || mode === 'type' || mode === 'wrong' || mode === 'hard' || mode === 'favorite' || mode === 'refined') {
    startIndex = 0;
  }

  const items = picked.map((q) => ({
    qid: q.id,
    type: q.type,
    score: Number(q.score) > 0 ? Number(q.score) : 1,
    order: optionOrder(q, Boolean(input.shuffleOptions), random),
  }));

  return {
    mode,
    title,
    items,
    total: available,
    size: items.length,
    startIndex,
    groupSize: Number(input.groupSize) || size,
    at: new Date().toISOString(),
  };
}

module.exports = {
  MODES,
  DEFAULT_CONFIG,
  suggestConfig,
  normalizeConfig,
  buildPaper,
  gradePaper,
  buildSession,
  refinedPool,
  optionOrder,
  shuffle,
  orderByType,
  shuffleWithinType,
  pickQuestions,
};
