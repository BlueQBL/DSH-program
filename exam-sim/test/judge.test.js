'use strict';

/**
 * 两份判分实现的一致性测试（test/judge.test.js）
 *
 * 练习页要「点一下立刻出对错」，所以判分逻辑在浏览器里有一份（js/judge.js）；
 * 交卷判分必须可信，所以服务端也有一份（lib/grade.js）。
 * 两份代码只要有一天走偏，用户就会遇到「练习说对了、考试说错了」——
 * 这个测试就是钉住这件事：同一批用例，两份实现必须给出完全一样的结论。
 */

const h = require('./harness.js');
const Grade = require('../lib/grade.js');
const Judge = require('../js/judge.js');

const { eq, section, done } = h;

const questions = [
  { type: 'single', answer: ['B'], options: [{ key: 'A', text: '甲' }, { key: 'B', text: '乙' }, { key: 'C', text: '丙' }] },
  { type: 'multiple', answer: ['A', 'C'], options: [{ key: 'A', text: '1' }, { key: 'B', text: '2' }, { key: 'C', text: '3' }, { key: 'D', text: '4' }] },
  { type: 'indef', answer: ['B', 'D'], options: [{ key: 'A', text: '1' }, { key: 'B', text: '2' }, { key: 'C', text: '3' }, { key: 'D', text: '4' }] },
  { type: 'judge', answer: ['B'], options: [{ key: 'A', text: '正确' }, { key: 'B', text: '错误' }] },
  { type: 'fill', answer: ['控制器', '存储器'], blanks: 2 },
  { type: 'fill', answer: ['北京/北京市'] },
  { type: 'short', answer: ['先说结论，再说原因'] },
  { type: 'essay', answer: [] },
];

const responses = [
  {},
  { keys: [] },
  { keys: ['A'] },
  { keys: ['B'] },
  { keys: ['C'] },
  { keys: ['A', 'C'] },
  { keys: ['C', 'A'] },
  { keys: ['A', 'B'] },
  { keys: ['A', 'B', 'C'] },
  { keys: ['D'] },
  { keys: ['B', 'D'] },
  { text: '控制器；存储器' },
  { text: '控制器' },
  { blanks: ['控制器', '存储器'] },
  { blanks: ['控制器', '硬盘'] },
  { blanks: ['北京市'] },
  { blanks: [''] },
  { text: '先说结论' },
  { text: '   ' },
];

const optionSets = [
  {},
  { score: 1 },
  { score: 2, multiScoreMode: 'half' },
  { score: 4, multiScoreMode: 'partial' },
  { score: 5, multiScoreMode: 'all' },
  { score: 3, fillPartial: false },
];

section('两份判分实现：状态与得分逐一对齐');
let compared = 0;
let mismatched = 0;

for (let qi = 0; qi < questions.length; qi += 1) {
  for (let ri = 0; ri < responses.length; ri += 1) {
    for (let oi = 0; oi < optionSets.length; oi += 1) {
      const question = questions[qi];
      const response = responses[ri];
      const options = optionSets[oi];
      const server = Grade.judgeOne(question, response, options);
      const browser = Judge.judgeOne(question, response, options);
      compared += 1;
      const same =
        server.status === browser.status &&
        server.correct === browser.correct &&
        server.score === browser.score &&
        server.max === browser.max;
      if (!same) {
        mismatched += 1;
        if (mismatched <= 5) {
          console.log(`    不一致：题 ${question.type} / 作答 ${JSON.stringify(response)} / ${JSON.stringify(options)}`);
          console.log(`      服务端 ${JSON.stringify(server)}`);
          console.log(`      浏览器 ${JSON.stringify(browser)}`);
        }
      }
    }
  }
}

eq(mismatched, 0, `${compared} 组用例两份实现结论完全一致`);

section('工具函数逐个对齐');
const texts = ['ＡＢＣ', ' 北京 ', 'a b c', 'TCP/IP', '原子性（ACID）', '', null, '；；', 'Sha-256'];
eq(texts.map((t) => Grade.normalizeText(t)), texts.map((t) => Judge.normalizeText(t)), 'normalizeText 一致');
eq(['A,B', 'abc', '（A）（C）', ''].map((t) => Grade.normalizeKeys(t)), ['A,B', 'abc', '（A）（C）', ''].map((t) => Judge.normalizeKeys(t)), 'normalizeKeys 一致');
eq(
  ['北京/北京市', 'TCP/IP', '存储器'].map((want) => [Grade.matchFill(want, '北京市'), Grade.matchFill(want, 'tcpip'), Grade.matchFill(want, '存储器与控制器')]),
  ['北京/北京市', 'TCP/IP', '存储器'].map((want) => [Judge.matchFill(want, '北京市'), Judge.matchFill(want, 'tcpip'), Judge.matchFill(want, '存储器与控制器')]),
  'matchFill 一致',
);

done('judge');
