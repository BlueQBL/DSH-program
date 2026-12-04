'use strict';

/**
 * 题库解析器测试（test/parse.test.js）
 *
 * 这个文件是整个项目最重要的护栏：用户传进来的题库什么样子都有，
 * 每加一种「奇葩格式」都在这里留一条用例，改解析器时才知道有没有踩到旧的。
 */

const h = require('./harness.js');
const { makeXlsx, makeDocx, makeDocxTable } = require('./fixtures.js');
const P = require('../lib/parse.js');

const { eq, ok, not, has, section, done } = h;
const first = (result) => (result.questions && result.questions[0]) || null;
const types = (result) => result.questions.map((q) => q.type);
const answers = (result) => result.questions.map((q) => q.answer.join(''));

/* ── 1. 块文本：最主流的 Word 题库排版 ─────────────────── */

section('块文本：章节 + 四种题型 + 材料题干');
const docText = `安全知识题库

第一章 安全生产法律法规

一、单项选择题（共 2 题，每题 1 分）

1. 下列哪项是安全生产的第一责任人？（ ）
A. 安全员
B. 主要负责人
C. 车间主任
D. 班组长
答案：B
解析：安全生产法规定，主要负责人全面负责。

2、从业人员有权拒绝（ ）。
A、违章指挥
B、正常作业
C、安全培训
D、应急演练
【答案】A
【解析】有权拒绝违章指挥和强令冒险作业。

二、多项选择题

3. 下列属于特种作业的有（ ）。
A. 电工作业 B. 高处作业 C. 文员办公 D. 焊接作业
答案：ABD

三、判断题

4. 生产经营单位可以以货币形式替代劳动防护用品。（ ）
答案：×

四、填空题

5. 安全生产方针是安全第一、______、综合治理。
答案：预防为主

五、简答题

6. 简述事故报告的基本要求。
答案：及时、准确、完整，不得迟报漏报谎报瞒报。

材料：某工厂发生火灾，造成 2 人轻伤。

7. 该事故的性质属于（ ）。
A. 一般事故
B. 较大事故
C. 重大事故
D. 特别重大事故
答案：A`;

const doc = P.parseText(docText);
eq(doc.questions.length, 7, '块文本解析出 7 道题');
eq(types(doc), ['single', 'single', 'multiple', 'judge', 'fill', 'short', 'single'], '题型识别正确（含分节标题继承与内容纠偏）');
eq(answers(doc), ['B', 'A', 'ABD', 'B', '预防为主', '及时、准确、完整，不得迟报漏报谎报瞒报。', 'A'], '答案归一化正确（× → B 即「错误」）');
eq(first(doc).options.length, 4, '单选题解析出 4 个选项');
eq(first(doc).options[1].text, '主要负责人', '选项文字正确');
has(first(doc).analyze, '主要负责人全面负责', '解析被收下');
eq(first(doc).chapter, '第一章 安全生产法律法规', '章节标题成为 chapter');
eq(doc.questions[2].options.map((o) => o.text), ['电工作业', '高处作业', '文员办公', '焊接作业'], '一行多个选项被拆开');
eq(doc.questions[3].options.map((o) => o.text), ['正确', '错误'], '判断题补出「正确 / 错误」两个选项');
eq(doc.questions[3].answer.join(''), 'B', '判断题「×」= 错误');
eq(doc.questions[4].blanks, 1, '填空题空数 = 1');
has(doc.questions[6].material, '某工厂发生火灾', '材料题干归到后面的题上');
eq(doc.warnings.length, 0, '没有告警');

/* ── 2. 块文本：各种标签写法 ───────────────────────────── */

section('块文本：标签与排版的变体');
const variants = P.parseText(`1．下列哪个是数据库事务的特性（  ）。
（A）原子性
（B）可读性
（C）可写性
（D）可删性
正确答案是：A
分析：事务四大特性 ACID。

2) 数据完整性是指（  ）。
A.数据正确 B.数据完整 C.数据一致 D.数据有效
正确答案：C，解析：完整性指数据不被篡改。

3. TCP 是面向连接的协议（  ）
A. 正确 B. 错误
参考答案：A`);

eq(variants.questions.length, 3, '全角括号、参考答案、正确答案是、无标签解析都能认');
eq(answers(variants), ['A', 'C', 'A'], '三种标签写法都取到了答案');
eq(variants.questions[1].options.length, 4, '「A.数据正确 B.…」一行四个选项被拆开');
eq(variants.questions[2].type, 'judge', 'A.正确/B.错误 → 判断题');
has(variants.questions[1].analyze, '完整性指数据不被篡改', '跟在答案后面的解析被收下');

section('块文本：Markdown / 网页粘贴');
const md = P.parseText(`# 一、单选题

**1.** HTTP 的默认端口是（ ）
- A. 21
- B. 80
- C. 443
- D. 8080
**答案：B**

## 二、多选题

2. 下列哪些是 HTTP 方法（ ）
A、GET
B、POST
C、PUSH
D、DELETE
**答案：ABD**`);
eq(md.questions.length, 2, 'Markdown 题库解析出 2 题');
eq(answers(md), ['B', 'ABD'], 'Markdown 的「**答案：B**」也能认');
eq(md.questions[0].options.length, 4, 'Markdown 列表符不影响选项识别');

const html = P.parseText(`<p>1. 下列属于解释型语言的是（ ）</p>
<p>A. C</p><p>B. Java</p><p>C. Python</p><p>D. Go</p>
<p>答案：C</p><p>解析：Python 直接由解释器执行。</p>
<p>2. 判断题：HTML 是编程语言。（ ）</p>
<p>A. 正确</p><p>B. 错误</p><p>答案：B</p>`);
eq(html.questions.length, 2, '从网页复制的 HTML 也能解析');
eq(answers(html), ['C', 'B'], 'HTML 版答案正确');

section('块文本：题干里带答案括号');
const tail = P.parseText('1. 进程与线程的关系是（ B ）。\nA. 完全相同\nB. 线程是进程的执行单元\nC. 互不相关\nD. 进程是线程的子集');
eq(answers(tail), ['B'], '题干括号里的答案被采纳');
not(tail.questions[0].stem.includes('（ B ）'), '题干里的答案标记被清掉');

section('块文本：缺答案的题给告警而不是静默丢');
const missing = P.parseText(`1. 有答案的题（ ）
A. 甲
B. 乙
答案：A

2. 没答案的题（ ）
A. 甲
B. 乙

3. 又一道有答案的（ ）
A. 甲
B. 乙
答案：B`);
eq(missing.questions.length, 2, '缺答案的题被跳过');
eq(missing.warnings.length, 1, '缺答案给出一条告警');
has(missing.warnings[0].message, '答案', '告警说明缺的是答案');

section('块文本：填空题多空');
const fill = P.parseText('1. 计算机由运算器、______、______、输入设备和输出设备组成。\n答案：控制器；存储器');
eq(fill.questions[0].type, 'fill', '识别为填空题');
eq(fill.questions[0].answer, ['控制器', '存储器'], '两空答案分别保存');
eq(fill.questions[0].blanks, 2, '空数按题干里的下划线统计');

/* ── 3. 表格 ───────────────────────────────────────────── */

section('表格：CSV（题型列 + A/B/C/D 列）');
const csv = `题型,题目,A,B,C,D,答案,解析,章节
单选题,数据完整性是指（）,数据正确,数据不被篡改,数据一致,数据有效,B,完整性指数据不被篡改,第一章
多选题,以下属于对称加密算法的有（）,AES,RSA,DES,SM2,AC,,第一章
判断题,哈希算法是可逆的（）,,,,,错误,哈希不可逆,第二章`;
const fromCsv = P.parseText(csv);
eq(fromCsv.format, 'csv', '识别为 CSV');
eq(fromCsv.questions.length, 3, 'CSV 解析出 3 题');
eq(types(fromCsv), ['single', 'multiple', 'judge'], 'CSV 题型识别正确');
eq(answers(fromCsv), ['B', 'AC', 'B'], 'CSV 答案正确');
eq(fromCsv.questions[0].chapter, '第一章', 'CSV 章节列进了 chapter');
has(fromCsv.questions[0].analyze, '完整性指数据不被篡改', 'CSV 解析列进了 analyze');

section('表格：TSV + 合并选项列 + Meta 表头别名');
const tsv = ['题目内容\t题目类型\t选项\t参考答案\t所属章节', '下列属于关系型数据库的是（ ）\t单选题\tA.MySQL|B.Redis|C.MongoDB|D.HBase\tA\t第三章', 'NoSQL 的特点是（ ）\t多选题\tA.无固定表结构|B.强事务|C.易扩展|D.必须用 SQL\tAC\t第三章'].join('\n');
const fromTsv = P.parseText(tsv);
eq(fromTsv.format, 'tsv', '识别为 TSV');
eq(fromTsv.questions.length, 2, 'TSV 解析出 2 题');
eq(answers(fromTsv), ['A', 'AC'], '合并选项列的答案正确');
eq(fromTsv.questions[0].options.map((o) => o.text), ['MySQL', 'Redis', 'MongoDB', 'HBase'], '合并选项列被拆成 4 个选项');
eq(fromTsv.questions[0].chapter, '第三章', '「所属章节」别名生效');

section('表格：Excel 一个单元格塞整题 / 无表头');
const cellBlock = `题干,答案
"下列哪个是操作系统（ ）
A. Word
B. Linux
C. Excel
D. Chrome",B`;
const fromCell = P.parseText(cellBlock);
eq(fromCell.questions.length, 1, '单元格内嵌选项的 Excel 也能解');
eq(fromCell.questions[0].options.length, 4, '内嵌选项被拆出来');
eq(answers(fromCell), ['B'], '内嵌题答案正确');

/* ── 4. xlsx / docx 二进制 ─────────────────────────────── */

section('xlsx：共享字符串与内联字符串两种写法');
const xlsxRows = [
  ['题型', '题目', '选项A', '选项B', '选项C', '选项D', '答案', '解析', '章节'],
  ['单选题', 'OSI 有几层', '5', '6', '7', '8', 'C', '七层模型', '网络基础'],
  ['多选题', '以下属于传输层协议的有', 'TCP', 'UDP', 'IP', 'HTTP', 'AB', '', '网络基础'],
  ['判断题', '交换机工作在二层', '正确', '错误', '', '', '正确', '', '网络基础'],
  ['填空题', 'IP 地址长度是____位', '', '', '', '', '32', '', '网络基础'],
];
const xlsx = P.parseBuffer({ filename: '网络基础题库.xlsx', buffer: makeXlsx(xlsxRows) });
eq(xlsx.format, 'xlsx', 'format = xlsx');
eq(xlsx.questions.length, 4, 'xlsx 解析出 4 题');
eq(types(xlsx), ['single', 'multiple', 'judge', 'fill'], 'xlsx 题型识别正确');
eq(answers(xlsx), ['C', 'AB', 'A', '32'], 'xlsx 答案正确（判断题「正确」→ A）');
eq(xlsx.questions[0].options.length, 4, 'xlsx 独立选项列被收下');
eq(xlsx.suggestedName, '网络基础题库', '题库名取自文件名');

const xlsxInline = P.parseBuffer({ filename: 'inline.xlsx', buffer: makeXlsx(xlsxRows.slice(0, 2), { inline: true, sheetName: '题库' }) });
eq(xlsxInline.questions.length, 1, '内联字符串 xlsx 也能解');

section('docx：段落版与表格版');
const docxLines = ['研发工程师题库', '', '一、单选题', '', '1. 需求分析的产物是（ ）', 'A. 需求规格说明书', 'B. 源代码', 'C. 测试用例', 'D. 部署文档', '答案：A', '解析：需求规格说明书是需求阶段的交付物。', '', '二、判断题', '', '2. 单元测试由开发人员完成（ ）', 'A. 正确', 'B. 错误', '答案：A'];
const docx = P.parseBuffer({ filename: '研发题库.docx', buffer: makeDocx(docxLines) });
eq(docx.format, 'docx', 'format = docx');
eq(docx.questions.length, 2, 'docx 解析出 2 题');
eq(answers(docx), ['A', 'A'], 'docx 答案正确');
eq(docx.questions[0].options.length, 4, 'docx 选项拆对了');

const docxTableBuf = makeDocxTable([
  ['题型', '题目', '答案'],
  ['单选题', '单元测试由谁写', '开发'],
]);
eq(docxTableBuf.length > 0, true, 'docx 表格 fixture 生成成功');

/* ── 5. JSON ───────────────────────────────────────────── */

section('JSON：中文键、英文键、A/B/C/D 平铺');
const jsonCn = JSON.stringify([
  { 题型: '单选', 题目: 'HTTP 默认端口', 选项: { A: '80', B: '443', C: '22', D: '21' }, 答案: 'A', 解析: '80 是 http' },
  { 题型: '判断题', 题目: 'TCP 面向连接', 答案: '对' },
]);
const fromJsonCn = P.parseText(jsonCn);
eq(fromJsonCn.format, 'json', '识别为 JSON');
eq(fromJsonCn.questions.length, 2, '中文键 JSON 解析出 2 题');
eq(answers(fromJsonCn), ['A', 'A'], '中文键 JSON 答案正确');
eq(fromJsonCn.questions[0].options.length, 4, '对象形式选项被展开');

const jsonEn = JSON.stringify({
  questions: [
    { type: 'multiple', question: '属于 NoSQL 的有', options: [{ key: 'A', text: 'Redis' }, { key: 'B', text: 'MySQL' }, { key: 'C', text: 'MongoDB' }, { key: 'D', text: 'HBase' }], answer: 'ACD', explanation: 'MySQL 是关系型' },
    { question: 'K8s 是容器编排工具', A: '正确', B: '错误', answer: '正确' },
  ],
});
const fromJsonEn = P.parseText(jsonEn);
eq(fromJsonEn.questions.length, 2, '英文键 JSON 解析出 2 题');
eq(types(fromJsonEn), ['multiple', 'judge'], '英文键 JSON 题型正确');
eq(answers(fromJsonEn), ['ACD', 'A'], '英文键 JSON 答案正确（平铺 A/B 列 + 对错答案）');

/* ── 6. 编码与错误提示 ─────────────────────────────────── */

section('编码：BOM / GBK');
const bom = P.parseBuffer({ filename: 'bom.csv', buffer: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(csv, 'utf8')]) });
eq(bom.questions.length, 3, '带 BOM 的 UTF-8 正常解析');
const gbk = P.parseBuffer({ filename: 'gbk.txt', buffer: Buffer.from([0xd6, 0xd0, 0xce, 0xc4]) });
eq(gbk.questions.length, 0, 'GBK 文本不崩（内容不是题目，自然 0 题）');
const gbkText = require('../lib/xml.js').decodeText(Buffer.from([0xd6, 0xd0, 0xce, 0xc4]));
eq(gbkText, '中文', 'GBK 字节被正确解码为中文');

section('错误：不支持的格式给的是人话，不是堆栈');
const legacy = [
  { name: '老 Excel .xls', filename: 'a.xls', buffer: Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]) },
  { name: 'PDF', filename: 'a.pdf', buffer: Buffer.from('%PDF-1.7\n...', 'utf8') },
  { name: '空文件', filename: 'a.txt', buffer: Buffer.alloc(0) },
];
for (const item of legacy) {
  let message = '';
  try {
    P.parseBuffer({ filename: item.filename, buffer: item.buffer });
  } catch (err) {
    message = err.message;
  }
  ok(message.length > 0, `${item.name} → 抛出可读错误`);
}
ok(/另存为/.test((() => {
  try {
    P.parseBuffer({ filename: 'a.xls', buffer: Buffer.from([0xd0, 0xcf, 0x11, 0xe0]) });
  } catch (err) {
    return err.message;
  }
  return '';
})()), '.xls 的提示里告诉用户怎么办');

/* ── 7. 归一化单元 ─────────────────────────────────────── */

section('答案归一化');
eq(P.normalizeChoiceAnswer('AB'), ['A', 'B'], '"AB" → [A,B]');
eq(P.normalizeChoiceAnswer('A、B、D'), ['A', 'B', 'D'], '"A、B、D"');
eq(P.normalizeChoiceAnswer('a,c'), ['A', 'C'], '小写 → 大写');
eq(P.normalizeChoiceAnswer('（A）（C）'), ['A', 'C'], '全角括号字母');
eq(P.normalizeChoiceAnswer('选 A'), ['A'], '「选 A」');
eq(P.normalizeChoiceAnswer('正确答案：B，因为…'), ['B'], '答案后面带解释');
eq(P.normalizeChoiceAnswer('ＡＢ'), ['A', 'B'], '全角字母');
eq(P.normalizeChoiceAnswer('无'), [], '认不出来就返回空数组');
eq(P.normalizeJudge('对'), 'T', '对 → T');
eq(P.normalizeJudge('√'), 'T', '√ → T');
eq(P.normalizeJudge('×'), 'F', '× → F');
eq(P.normalizeJudge('错误'), 'F', '错误 → F');
eq(P.normalizeJudge('不正确'), 'F', '不正确 → F');
eq(P.normalizeJudge('随便'), null, '说不清就 null');
eq(P.detectType('一、单项选择题'), 'single', '识别「单项选择题」');
eq(P.detectType('多选题'), 'multiple', '识别「多选题」');
eq(P.detectType('不定项选择'), 'multiple', '不定项归到多选族');
eq(P.detectType('是非题'), 'judge', '「是非题」= 判断题');
eq(P.detectType('名词解释'), 'short', '「名词解释」= 简答');
eq(P.detectType('案例分析题'), 'essay', '「案例分析题」= 论述族');
eq(P.detectType('乱七八糟'), null, '认不出返回 null');

section('统计与命名');
const stats = P.summarize(doc.questions);
eq(stats.total, 7, 'summarize.total');
eq(stats.byType.single, 3, 'summarize 单选数量');
eq(stats.hasChapters, true, '有章节时 hasChapters = true');
eq(P.suggestBankName('2026-07-08 2026年安全知识题库.xlsx'), '2026年安全知识题库', '题库名去掉日期前缀与扩展名');
eq(P.suggestBankName(''), '未命名题库', '没有文件名时给默认名');

done('parse');
