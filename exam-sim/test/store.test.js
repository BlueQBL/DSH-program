'use strict';

/**
 * 数据层测试（test/store.test.js）
 * 数据目录放在工作区里（data-storetest），跑完删掉，不碰仓库里的 data/。
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const h = require('./harness.js');
const Store = require('../lib/store.js');
const Parse = require('../lib/parse.js');

const { eq, not, section, done } = h;

const ROOT = path.join(__dirname, '..', 'data-storetest');

const sampleText = `一、单选题
1. 加法 1+1=? （ ）
A. 1
B. 2
C. 3
D. 4
答案：B

2. 减法 3-1=? （ ）
A. 1
B. 3
C. 2
D. 4
答案：C

二、判断题
3. 1+1=2 （ ）
答案：正确`;

async function main() {
  const banks = Store.createBankStore({ dir: path.join(ROOT, 'banks') });
  const progressStore = Store.createProgressStore({ dir: path.join(ROOT, 'progress') });
  const parsed = Parse.parseText(sampleText);

  section('题库：增删改查');
  const bank = await banks.create({ name: '算术题库', desc: '演示' });
  eq(bank.id.startsWith('bk_'), true, '题库 id 以 bk_ 开头');
  eq(bank.questions.length, 0, '新题库没有题目');
  eq((await banks.list()).length, 1, '列表里能看到新题库');

  const added = await banks.addQuestions(bank.id, parsed.questions, { mode: 'append' });
  eq(added.added, 3, '导入 3 道题');
  eq(added.total, 3, '题目总数 3');
  eq(added.bank.questions.map((q) => q.id), ['q1', 'q2', 'q3'], '题目 id 自动编号');

  const reloaded = await banks.get(bank.id);
  eq(reloaded.questions[0].stem.includes('1+1'), true, '题目落到磁盘后能读回来');
  eq(reloaded.questions[0].answer, ['B'], '答案也一起存下来了');

  const again = await banks.addQuestions(bank.id, parsed.questions, { mode: 'append' });
  eq(again.total, 6, '追加导入后共 6 题');
  eq(again.bank.questions.map((q) => q.id).slice(3), ['q4', 'q5', 'q6'], '追加时 id 继续往后编，不会撞号');

  const replaced = await banks.addQuestions(bank.id, parsed.questions.slice(0, 1), { mode: 'replace' });
  eq(replaced.total, 1, '覆盖导入后只剩 1 题');
  const rid = replaced.bank.questions[0].id;
  eq(rid, 'q7', '覆盖导入的题拿到新号（旧号不复用，免得旧错题记录指错题）');

  await banks.updateMeta(bank.id, { name: '算术题库（改名）' });
  eq((await banks.get(bank.id)).name, '算术题库（改名）', '改名生效');
  const list = await banks.list();
  eq(list[0].name, '算术题库（改名）', '列表里的名字也同步了');
  eq(list[0].count, 1, '列表里带着题目数量');
  eq(list[0].byType.single, 1, '列表里带着题型分布');

  await banks.updateQuestion(bank.id, rid, { stem: '改过的题干', analyze: '补一条解析' });
  const patched = await banks.get(bank.id);
  eq(patched.questions[0].stem, '改过的题干', '单题修改生效');
  eq(patched.questions[0].analyze, '补一条解析', '解析也改上了');

  await banks.updateQuestion(bank.id, rid, {
    type: 'single',
    stem: '整题重填（ ）',
    options: [{ key: 'A', text: '甲' }, { key: 'B', text: '乙' }],
    answer: 'A',
    analyze: '重填的解析',
  });
  const rebuiltQuestion = (await banks.get(bank.id)).questions[0];
  eq(rebuiltQuestion.stem, '整题重填（ ）', '整题重填走了解析器');
  eq(rebuiltQuestion.answer, ['A'], '答案重新归一化成字母数组');
  eq(rebuiltQuestion.id, rid, '重填后 id 不变（错题本还指得上）');

  let badMessage = '';
  try {
    await banks.updateQuestion(bank.id, rid, {
      type: 'single',
      stem: '答案写错的题',
      options: [{ key: 'A', text: '甲' }, { key: 'B', text: '乙' }],
      answer: 'Z',
    });
  } catch (err) {
    badMessage = err.message;
  }
  eq(badMessage.length > 0, true, '答案认不出来时抛错，不写坏数据');

  eq(await banks.removeQuestion(bank.id, rid), { removed: 1, total: 0 }, '删题返回删除数量');
  eq((await banks.get(bank.id)).questions.length, 0, '删完就没题了');
  eq(await banks.removeQuestion(bank.id, 'q404'), null, '删不存在的题返回 null');

  section('题库：坏数据与非法 id');
  await fsp.writeFile(path.join(ROOT, 'banks', 'broken.json'), '{ 这不是 JSON', 'utf8');
  const rebuilt = await banks.rebuildIndex();
  eq(rebuilt.some((item) => item.id === 'broken.json'), false, '坏掉的题库文件不会让整张列表崩掉');
  eq(await banks.get('../../etc/passwd'), null, '路径穿越拿不到东西');
  eq(await banks.get('nope'), null, '不存在的题库返回 null');

  section('题库：并发读不会把索引写坏');
  const parallel = await Promise.all([banks.list(), banks.list(), banks.list(), banks.list()]);
  eq(parallel.every((item) => Array.isArray(item)), true, '并发调用 list() 都拿到了数组');
  const indexRaw = JSON.parse(await fsp.readFile(path.join(ROOT, 'banks', 'index.json'), 'utf8'));
  eq(Array.isArray(indexRaw), true, 'index.json 仍然是合法 JSON');

  section('进度与错题本');
  const empty = await progressStore.get(bank.id);
  eq(empty.wrong, {}, '新进度没有错题');
  eq(empty.sequential.index, 0, '顺序练习从 0 开始');

  await progressStore.recordAnswer(bank.id, { qid: 'q2', correct: false, type: 'single', keys: ['A'] });
  let state = await progressStore.get(bank.id);
  eq(state.stats.answered, 1, '作答次数 +1');
  eq(state.stats.correct, 0, '答错不计入正确');
  eq(state.wrong.q2.times, 1, '错题入本，次数 1');
  eq(state.wrong.q2.lastChoice, ['A'], '记下错选的选项');

  await progressStore.recordAnswer(bank.id, { qid: 'q2', correct: false, type: 'single', keys: ['A'] });
  state = await progressStore.get(bank.id);
  eq(state.wrong.q2.times, 2, '再错一次，次数累加到 2');
  eq(state.stats.answered, 2, '作答次数 2');
  eq(state.stats.byType.single.answered, 2, '按题型统计作答数');

  await progressStore.recordAnswer(bank.id, { qid: 'q2', correct: true, type: 'single' });
  state = await progressStore.get(bank.id);
  eq(state.stats.correct, 1, '答对计入正确');
  eq(state.wrong.q2.times, 2, '答对不会自动把错题删掉（错题本要留痕）');

  await progressStore.update(bank.id, (p) => {
    p.favorites = ['q1'];
    p.notes = { q1: '这题要注意单位' };
    p.sequential = { index: 7, groupSize: 50 };
  });
  state = await progressStore.get(bank.id);
  eq(state.favorites, ['q1'], '收藏落盘');
  eq(state.notes.q1, '这题要注意单位', '笔记落盘');
  eq(state.sequential.index, 7, '顺序练习进度落盘');

  const clamped = await progressStore.update(bank.id, (p) => {
    p.attempts = Array.from({ length: 60 }, (_, i) => ({ id: `a${i}` }));
  });
  eq(clamped.attempts.length, Store.MAX_ATTEMPTS, `考试记录最多保留 ${Store.MAX_ATTEMPTS} 条`);

  section('原子写与重建索引');
  const files = await fsp.readdir(path.join(ROOT, 'banks'));
  eq(files.some((name) => name.endsWith('.tmp')), false, '写盘用的是 tmp+rename，不留临时文件');

  await fsp.rm(path.join(ROOT, 'banks', 'index.json'), { force: true });
  const fresh = Store.createBankStore({ dir: path.join(ROOT, 'banks') });
  const rebuiltList = await fresh.list();
  eq(rebuiltList.length >= 1, true, '索引丢了能从题库文件重建');
  eq(rebuiltList[0].count !== undefined, true, '重建出来的索引同样带题量');

  section('并发写：快速连点两题不会丢一次作答');
  const busy = await banks.create({ name: '并发题库' });
  await banks.addQuestions(busy.id, parsed.questions, { mode: 'append' });

  await Promise.all(
    Array.from({ length: 12 }, () =>
      progressStore.update(busy.id, (state) => {
        state.stats.answered += 1;
      }),
    ),
  );
  const afterBurst = await progressStore.get(busy.id);
  eq(afterBurst.stats.answered, 12, '12 次并发写入，一次都没丢');
  const busyFiles = await fsp.readdir(path.join(ROOT, 'progress'));
  eq(busyFiles.some((name) => name.endsWith('.tmp')), false, '并发写完之后没有残留的 .tmp 文件');

  const metaResults = await Promise.all([
    banks.updateMeta(busy.id, { name: '并发改名 A' }),
    banks.updateMeta(busy.id, { name: '并发改名 B' }),
    banks.updateMeta(busy.id, { name: '并发改名 C' }),
  ]);
  eq(metaResults.filter(Boolean).length, 3, '三次并发改名都成功（不互相报错）');
  eq((await banks.get(busy.id)).name.startsWith('并发改名'), true, '最终名字是其中之一');
  await banks.remove(busy.id);

  section('删除题库');
  eq(await banks.remove(bank.id), true, '删除题库返回 true');
  eq(await banks.get(bank.id), null, '删除后读不到');
  eq((await banks.list()).some((item) => item.id === bank.id), false, '列表里也没了');
  await progressStore.remove(bank.id);
  not(fs.existsSync(path.join(ROOT, 'progress', `${bank.id}.json`)), '进度文件一起清掉');

  done('store');
}

main()
  .catch((err) => {
    console.error('测试崩了：', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => {});
  });
