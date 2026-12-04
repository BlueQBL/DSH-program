'use strict';

/**
 * 判分测试（test/grade.test.js）
 * 判错一道题的代价比写慢一点大得多，所以这里把每种题型的边界都钉死。
 */

const h = require('./harness.js');
const Grade = require('../lib/grade.js');

const { eq, ok, not, section, done } = h;

const single = { type: 'single', answer: ['B'], options: [{ key: 'A', text: '甲' }, { key: 'B', text: '乙' }] };
const multiple = { type: 'multiple', answer: ['A', 'C'], options: [{ key: 'A', text: '1' }, { key: 'B', text: '2' }, { key: 'C', text: '3' }] };
const judge = { type: 'judge', answer: ['B'], options: [{ key: 'A', text: '正确' }, { key: 'B', text: '错误' }] };
const fill = { type: 'fill', answer: ['控制器', '存储器'], blanks: 2 };
const short = { type: 'short', answer: ['先止损，再定位，最后复盘'] };

section('单选题');
eq(Grade.judgeOne(single, { keys: ['B'] }).status, 'correct', '选对 → correct');
eq(Grade.judgeOne(single, { keys: ['B'] }).score, 1, '选对得满分');
eq(Grade.judgeOne(single, { keys: ['A'] }).status, 'wrong', '选错 → wrong');
eq(Grade.judgeOne(single, { keys: [] }).status, 'blank', '不选 → blank');
eq(Grade.judgeOne(single, {}).score, 0, '不选得 0 分');
eq(Grade.judgeOne(single, { keys: ['B'] }, { score: 5 }).score, 5, '分值可以放大');

section('多选题：三种给分方式');
eq(Grade.judgeOne(multiple, { keys: ['A', 'C'] }).status, 'correct', '全对 → correct');
eq(Grade.judgeOne(multiple, { keys: ['C', 'A'] }).status, 'correct', '顺序无关');
eq(Grade.judgeOne(multiple, { keys: ['A'] }).status, 'wrong', '漏选 + 默认「全部选对才得分」→ wrong');
eq(Grade.judgeOne(multiple, { keys: ['A'] }).score, 0, '默认漏选不得分');
eq(Grade.judgeOne(multiple, { keys: ['A'] }, { multiScoreMode: 'half' }).score, 0.5, '漏选得一半');
eq(Grade.judgeOne(multiple, { keys: ['A'] }, { multiScoreMode: 'partial', score: 4 }).score, 2, '漏选按比例：4 分 × 1/2 = 2');
eq(Grade.judgeOne(multiple, { keys: ['A', 'D'] }).status, 'wrong', '错选 → wrong（即使选项不存在）');
eq(Grade.judgeOne(multiple, { keys: ['A', 'D'] }, { multiScoreMode: 'half' }).score, 0, '有错选一律 0 分');
eq(Grade.judgeOne(multiple, { keys: ['A', 'B', 'C'] }).status, 'wrong', '多选 → wrong');

section('判断题');
eq(Grade.judgeOne(judge, { keys: ['B'] }).status, 'correct', '选「错误」且答案错误 → correct');
eq(Grade.judgeOne(judge, { keys: ['A'] }).status, 'wrong', '选「正确」→ wrong');
eq(Grade.answerText(judge), '错误', '答案展示成「错误」而不是字母 B');

section('填空题');
eq(Grade.judgeOne(fill, { blanks: ['控制器', '存储器'] }).status, 'correct', '两空全对');
eq(Grade.judgeOne(fill, { blanks: [' 控制器 ', '存储器。'] }).status, 'correct', '空格与句号不影响');
eq(Grade.judgeOne(fill, { blanks: ['控制器', '硬盘'] }).status, 'partial', '对一空 → partial');
eq(Grade.judgeOne(fill, { blanks: ['控制器', '硬盘'] }, { score: 4 }).score, 2, '对一空得一半分');
eq(Grade.judgeOne(fill, { blanks: ['控制器', '硬盘'] }, { fillPartial: false }).status, 'wrong', '关掉部分给分 → wrong');
eq(Grade.judgeOne(fill, { text: '控制器；存储器' }).status, 'correct', '整串作答按分号拆');
eq(Grade.judgeOne(fill, { blanks: ['', ''] }).status, 'blank', '空白 → blank');
eq(Grade.judgeOne({ type: 'fill', answer: ['北京/北京市'] }, { blanks: ['北京市'] }).status, 'correct', '多写法取其一');
eq(Grade.judgeOne({ type: 'fill', answer: ['SHA-256'] }, { blanks: ['sha256'] }).status, 'correct', '连字符与大小写不影响');

section('主观题：绝不自动给分');
const manual = Grade.judgeOne(short, { text: '先回滚再定位' });
eq(manual.status, 'manual', '简答题 → manual');
eq(manual.correct, null, '主观题没有「对/错」');
eq(manual.score, 0, '主观题不自动给分');
eq(Grade.judgeOne(short, {}).status, 'manual', '没作答也算待评阅');

section('归一化工具');
eq(Grade.normalizeText('ＡＢＣ　１２３。'), 'abc123', '全角、空格、标点都被归掉');
eq(Grade.normalizeKeys('a, c'), ['A', 'C'], '字符串答案 → 字母数组');
eq(Grade.normalizeKeys(['B', 'A', 'B']), ['A', 'B'], '去重并排序');
eq(Grade.matchFill('TCP/IP', 'tcpip'), true, '斜杠与大小写');
eq(Grade.matchFill('原子性', '原子性（ACID）'), false, '答案里掺了别的内容不算对');
eq(Grade.normalizeText(null), '', 'null 不炸');

ok(Grade.answerText({ type: 'fill', answer: ['甲', '乙'] }) === '甲；乙', '填空题答案展示用分号连接');
not(Grade.answerText(single).includes('undefined'), '答案展示不掉 undefined');

done('grade');
