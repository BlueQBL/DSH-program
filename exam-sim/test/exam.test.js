'use strict';

/**
 * 组卷与判卷测试（test/exam.test.js）
 * 用固定随机数（random 恒等于 0.4）让「抽题」的结果可复现，否则测试自己都不知道会抽到哪几题。
 */

const h = require('./harness.js');
const Exam = require('../lib/exam.js');
const Parse = require('../lib/parse.js');

const { eq, ok, not, has, section, done } = h;

/** 造一批题：每章若干，题型齐全 */
function makeBank() {
  const questions = [];
  const push = (type, chapter, i, answer) => {
    questions.push({
      id: `q${questions.length + 1}`,
      type,
      stem: `${chapter} 第 ${i} 题`,
      chapter,
      options: type === 'fill' || type === 'short'
        ? undefined
        : type === 'judge'
          ? [{ key: 'A', text: '正确' }, { key: 'B', text: '错误' }]
          : [{ key: 'A', text: '甲' }, { key: 'B', text: '乙' }, { key: 'C', text: '丙' }, { key: 'D', text: '丁' }],
      answer,
    });
  };
  for (const chapter of ['第一章', '第二章']) {
    for (let i = 1; i <= 10; i += 1) push('single', chapter, i, ['A']);
    for (let i = 1; i <= 5; i += 1) push('multiple', chapter, i, ['A', 'B']);
    for (let i = 1; i <= 4; i += 1) push('judge', chapter, i, ['A']);
    for (let i = 1; i <= 2; i += 1) push('fill', chapter, i, ['答案']);
    push('short', chapter, 1, ['要点']);
  }
  return { id: 'bk_test', name: '测试题库', questions };
}

const bank = makeBank();
const summary = Parse.summarize(bank.questions);

section('试卷配置归一化');
const suggested = Exam.suggestConfig(summary);
eq(suggested.counts.single, 20, '建议配置里单选抽题数不超过实际题量（20 题）');
eq(suggested.counts.multiple, 10, '多选按实际题量给（10 题）');
eq(suggested.counts.judge, 8, '判断按实际题量给（8 题）');
eq(suggested.counts.fill, 0, '填空题默认不进卷');

const clamped = Exam.normalizeConfig({ counts: { single: 999, multiple: 3 }, scores: { single: 2 }, durationMin: 0, passScore: 9999, multiScoreMode: 'nonsense' }, summary);
eq(clamped.counts.single, 500, '抽题数被硬上限 500 压住（不按题库题量截断）');
eq(clamped.counts.multiple, 3, '合法抽题数保持原样');
eq(clamped.scores.single, 2, '分值按传入值');
eq(clamped.durationMin, 1, '考试时间下限 1 分钟');
eq(clamped.passScore <= clamped.totalScore, true, '及格分不超过卷面总分');
eq(clamped.multiScoreMode, 'all', '非法给分方式回落到默认');

const overAsk = Exam.normalizeConfig({ counts: { single: 100 } }, summary);
const overPaper = Exam.buildPaper(bank, overAsk, {}, { random: () => 0.5 });
eq(overAsk.counts.single, 100, '用户要 100 道就记 100 道（不悄悄改小）');
eq(overPaper.shortage.single.want, 100, 'shortage 如实报告想抽 100');
eq(overPaper.shortage.single.got, 20, 'shortage 如实报告只抽到 20');
eq(overPaper.items.length, 20, '卷子按实际题量出');

section('组卷');
const config = Exam.normalizeConfig({ counts: { single: 10, multiple: 4, judge: 4, fill: 0, short: 0 }, scores: { single: 1, multiple: 2, judge: 1 } }, summary);
const paper = Exam.buildPaper(bank, config, { wrong: {} }, { random: () => 0.4 });
eq(paper.items.length, 18, '卷子共 18 题');
eq(paper.maxScore, 10 * 1 + 4 * 2 + 4 * 1, '卷面总分 = 各题型 题数×分值');
eq(paper.shortage.single.want, 10, 'shortage 记录想抽多少');
eq(paper.shortage.single.got, 10, 'shortage 记录实际抽到多少');
eq(Object.keys(paper.shortage).sort(), ['judge', 'multiple', 'single'], '只记录要抽题的题型');
eq(new Set(paper.items.map((i) => i.qid)).size, 18, '同一张卷子不会重复出题');

const tight = Exam.normalizeConfig({ counts: { single: 20, multiple: 10, judge: 8 } }, summary);
const tightPaper = Exam.buildPaper(bank, tight, {}, { random: () => 0.1 });
eq(tightPaper.items.length, 38, '题库给多少就能抽多少（38 题）');
eq(tightPaper.shortage.single.got, 20, '题库刚好够时全部抽到');

section('组卷：错题优先 / 未做优先');
const withWrong = { wrong: { q1: { times: 3 }, q2: { times: 1 } } };
const wrongFirst = Exam.buildPaper(bank, Exam.normalizeConfig({ counts: { single: 2 }, priority: 'wrong', shuffleOptions: false }, summary), withWrong, { random: () => 0.9 });
eq(wrongFirst.items.map((i) => i.qid).sort(), ['q1', 'q2'], '「错题优先」时只抽错过的题');

section('判卷');
const responses = {};
for (const item of paper.items) {
  const question = bank.questions.find((q) => q.id === item.qid);
  responses[item.qid] = question.type === 'multiple' ? { keys: ['A', 'B'] } : { keys: ['A'] };
}
const allRight = Exam.gradePaper(paper, bank, responses);
eq(allRight.earned, paper.maxScore, '全对拿满分');
eq(allRight.pass, true, '满分必然及格');
eq(allRight.rate, 100, '正确率 100%');
eq(allRight.wrongQids.length, 0, '没有错题');

const empty = Exam.gradePaper(paper, bank, {});
eq(empty.earned, 0, '白卷 0 分');
eq(empty.blankCount, 18, '白卷 18 题未作答');
eq(empty.pass, false, '白卷不及格');

const halfWrong = { ...responses };
const wrongQid = paper.items[0].qid;
halfWrong[wrongQid] = { keys: ['D'] };
const mixed = Exam.gradePaper(paper, bank, halfWrong);
eq(mixed.wrongCount, 1, '一道错题被算出来');
eq(mixed.wrongQids, [wrongQid], '错题 id 记录在案');
eq(mixed.byType.single.wrong, 1, '按题型统计错题');
eq(mixed.byType.single.total, 10, '按题型统计总题数');
eq(mixed.pass, true, '只错一题仍然及格');

const strictPaper = Exam.buildPaper(bank, Exam.normalizeConfig({ counts: { single: 2 }, scores: { single: 5 }, passScore: 9 }, summary), {}, { random: () => 0.3 });
const strictResult = Exam.gradePaper(strictPaper, bank, { [strictPaper.items[0].qid]: { keys: ['A'] } });
eq(strictResult.earned, 5, '答对一题得 5 分');
eq(strictResult.pass, false, '5 分 < 及格 9 分 → 不及格');

section('多选题在试卷里按配置给分');
const multiOnly = Exam.buildPaper(bank, Exam.normalizeConfig({ counts: { multiple: 2 }, scores: { multiple: 4 }, multiScoreMode: 'half' }, summary), {}, { random: () => 0.2 });
const partial = Exam.gradePaper(multiOnly, bank, { [multiOnly.items[0].qid]: { keys: ['A'] } });
eq(partial.earned, 2, '漏选给一半：4 分 → 2 分');
eq(partial.partialCount, 1, '记为 partial');
eq(partial.wrongQids.length, 1, 'partial 也算错题（要进错题本）');

section('练习会话：各种模式');
const sequential = Exam.buildSession({ bank, progress: {}, mode: 'sequential', size: 5, random: () => 0.5 });
eq(sequential.items.length, 5, '顺序练习取前 5 题');
eq(sequential.items[0].qid, 'q1', '顺序练习从第一题开始');
eq(sequential.total, 44, '顺序练习总数 = 题库题量');

const offset = Exam.buildSession({ bank, progress: {}, mode: 'sequential', size: 3, offset: 10, random: () => 0.5 });
eq(offset.items[0].qid, 'q11', '从第 11 题接着练');
eq(offset.startIndex, 10, 'startIndex 回传给前端做进度条');

const chapter = Exam.buildSession({ bank, progress: {}, mode: 'chapter', chapter: '第二章', size: 100, random: () => 0.5 });
eq(chapter.items.length, 22, '第二章共 22 题（10+5+4+2+1）');
ok(chapter.title.includes('第二章'), '标题带上章节名');

const byType = Exam.buildSession({ bank, progress: {}, mode: 'type', type: 'judge', size: 100, random: () => 0.5 });
eq(byType.items.length, 8, '判断题专项 8 题');
eq(new Set(byType.items.map((i) => i.type)).size, 1, '题型练习不会混进别的题型');

const wrongSession = Exam.buildSession({ bank, progress: { wrong: { q3: { times: 2 }, q7: { times: 5 } } }, mode: 'wrong', size: 100, random: () => 0.5 });
eq(wrongSession.items.length, 2, '错题重练只有 2 题');
eq(wrongSession.items[0].qid, 'q7', '错得多的排前面');

const hardSession = Exam.buildSession({ bank, progress: { wrong: { q3: { times: 2 }, q7: { times: 1 } } }, mode: 'hard', size: 100, random: () => 0.5 });
eq(hardSession.items.map((i) => i.qid), ['q3'], '易错题只要错 2 次以上的');

const favSession = Exam.buildSession({ bank, progress: { favorites: ['q5', 'q9'] }, mode: 'favorite', size: 100, random: () => 0.5 });
eq(favSession.items.map((i) => i.qid).sort(), ['q5', 'q9'], '收藏练习只出收藏的题');

const emptyWrong = Exam.buildSession({ bank, progress: {}, mode: 'wrong', size: 100, random: () => 0.5 });
eq(emptyWrong.items.length, 0, '没有错题时错题练习是空的（前端要提示去练习）');

const refined = Exam.buildSession({ bank, progress: {}, mode: 'refined', size: 100, random: () => 0.5 });
eq(refined.items.length, Math.round(44 * 0.35), '精选题约 35% 题量');
eq(new Set(refined.items.map((i) => i.qid)).size, refined.items.length, '精选题不重复');

const randomMode = Exam.buildSession({ bank, progress: {}, mode: 'random', size: 6, random: () => 0.5 });
eq(randomMode.items.length, 6, '随机练习取 6 题');

section('选项乱序：题目顺序变了，答案不变');
const shuffled = Exam.buildSession({ bank, progress: {}, mode: 'sequential', size: 3, shuffleOptions: true, random: () => 0.37 });
const firstItem = shuffled.items[0];
eq(firstItem.order.slice().sort(), ['A', 'B', 'C', 'D'], '乱序后仍是这 4 个选项');
const judgeItem = shuffled.items.find((i) => i.type === 'judge');
if (judgeItem) eq(judgeItem.order, ['A', 'B'], '判断题不乱序（正确/错误 位置不该变）');
else ok(true, '（前 3 题里没有判断题，跳过）');

section('默认练全部题目（不再默认 100 题）');
const allSession = Exam.buildSession({ bank, progress: {}, mode: 'sequential', random: () => 0.5 });
eq(allSession.items.length, 44, '不传 size 时整库 44 题全排进来');
eq(allSession.total, 44, 'total 也是 44');
eq(allSession.items[0].qid, 'q1', '按题库顺序时第一题就是 q1');

const bigBank = { id: 'bk_big', name: '大题量', questions: Array.from({ length: 260 }, (_, i) => ({ id: `b${i + 1}`, type: 'single', stem: `第 ${i + 1} 题`, options: [{ key: 'A', text: '甲' }, { key: 'B', text: '乙' }], answer: ['A'] })) };
const bigSession = Exam.buildSession({ bank: bigBank, progress: {}, mode: 'sequential', random: () => 0.5 });
eq(bigSession.items.length, 260, '260 题的题库一次就是 260 题（以前被截成 100）');

const sizedSession = Exam.buildSession({ bank: bigBank, progress: {}, mode: 'sequential', size: 50, random: () => 0.5 });
eq(sizedSession.items.length, 50, '显式传 size 时还是按 size 分组');

section('题目乱序：题型内打乱，题型之间不混');
/** 造一个「题型交错」的题库：单选/多选/判断 各 4 道轮流排（真实题库里 Word 导出经常是这种乱序） */
const interleaved = { id: 'bk_mix', name: '交错题库', questions: [] };
for (let i = 1; i <= 4; i += 1) {
  interleaved.questions.push({ id: `s${i}`, type: 'single', stem: `单选 ${i}`, options: [{ key: 'A', text: '甲' }, { key: 'B', text: '乙' }], answer: ['A'] });
  interleaved.questions.push({ id: `m${i}`, type: 'multiple', stem: `多选 ${i}`, options: [{ key: 'A', text: '甲' }, { key: 'B', text: '乙' }], answer: ['A', 'B'] });
  interleaved.questions.push({ id: `j${i}`, type: 'judge', stem: `判断 ${i}`, options: [{ key: 'A', text: '正确' }, { key: 'B', text: '错误' }], answer: ['A'] });
}

const plainSeq = Exam.buildSession({ bank: interleaved, progress: {}, mode: 'sequential', random: seeded(3) });
eq(plainSeq.items.map((i) => i.type), Array(12).fill(0).map((_, i) => ['single', 'multiple', 'judge'][i % 3]), '顺序练习（不乱序）原样保留题库顺序');

const groupedTypes = [...Array(4).fill('single'), ...Array(4).fill('multiple'), ...Array(4).fill('judge')];
const shuffledSeq = Exam.buildSession({ bank: interleaved, progress: {}, mode: 'sequential', shuffleQuestions: true, random: seeded(3) });
eq(shuffledSeq.items.map((i) => i.type), groupedTypes, '乱序后题型仍然成组：单选 → 多选 → 判断');
not(JSON.stringify(shuffledSeq.items.map((i) => i.qid)) === JSON.stringify(plainSeq.items.map((i) => i.qid)), '每个题型内部确实打乱了');
eq(shuffledSeq.items.filter((i) => i.type === 'single').length, 4, '单选还是 4 道，一道都没少');

const randomSession = Exam.buildSession({ bank: interleaved, progress: {}, mode: 'random', random: seeded(9) });
eq(randomSession.items.map((i) => i.type), groupedTypes, '随机练习也是题型内乱序，不把题型搅在一起');

const wrongMix = Exam.buildSession({
  bank: interleaved,
  progress: { wrong: { s2: { times: 2 }, j1: { times: 5 }, m3: { times: 1 } } },
  mode: 'wrong',
  random: seeded(2),
});
eq(wrongMix.items.map((i) => i.type), ['single', 'multiple', 'judge'], '错题重练也按题型归拢');
eq(wrongMix.items.map((i) => i.qid), ['s2', 'm3', 'j1'], '每个题型内部保留「错得多在前」的顺序');

const chapterMix = Exam.buildSession({
  bank: { id: 'bk_ch', name: '章节', questions: interleaved.questions.map((q) => ({ ...q, chapter: '第一章' })) },
  progress: {},
  mode: 'chapter',
  chapter: '第一章',
  shuffleQuestions: true,
  random: seeded(4),
});
eq(chapterMix.items.map((i) => i.type), groupedTypes, '章节练习打开乱序也是题型内乱序');

section('题目乱序开关');
/** 固定种子的伪随机：constant 0.5 会让「权重全相等」→ 稳定排序 → 看起来没打散 */
function seeded(seed) {
  let s = seed;
  return () => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return s / 2147483648;
  };
}

const orderedIds = Exam.buildSession({ bank, progress: {}, mode: 'sequential', random: seeded(7) }).items.map((i) => i.qid);
const shuffledIds = Exam.buildSession({ bank, progress: {}, mode: 'sequential', shuffleQuestions: true, random: seeded(11) }).items.map((i) => i.qid);
eq(shuffledIds.length, orderedIds.length, '乱序之后题量不变');
not(JSON.stringify(shuffledIds) === JSON.stringify(orderedIds), '乱序之后顺序确实变了');
eq(shuffledIds.slice().sort().join(','), orderedIds.slice().sort().join(','), '乱序只是换顺序，题目一道不少不多');
has(Exam.buildSession({ bank, progress: {}, mode: 'sequential', shuffleQuestions: true, random: () => 0.5 }).title, '乱序', '标题注明乱序');

eq(Exam.normalizeConfig({}, summary).shuffleQuestions, true, '试卷配置默认题目乱序');
eq(Exam.normalizeConfig({ shuffleQuestions: false }, summary).shuffleQuestions, false, '可以显式关掉题目乱序');

const orderedPaper = Exam.buildPaper(bank, Exam.normalizeConfig({ counts: { single: 5 }, shuffleQuestions: false }, summary), {}, { random: () => 0.5 });
eq(orderedPaper.items.map((i) => i.qid), ['q1', 'q2', 'q3', 'q4', 'q5'], '关掉题目乱序时按题库顺序抽题');
const shuffledPaper = Exam.buildPaper(bank, Exam.normalizeConfig({ counts: { single: 5 } }, summary), {}, { random: seeded(23) });
not(JSON.stringify(shuffledPaper.items.map((i) => i.qid)) === JSON.stringify(['q1', 'q2', 'q3', 'q4', 'q5']), '默认（乱序）时抽题顺序是打散的');

done('exam');
