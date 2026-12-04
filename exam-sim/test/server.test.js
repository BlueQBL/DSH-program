'use strict';

/**
 * 接口测试（test/server.test.js）
 *
 * 真的起一个 HTTP 服务（端口 0 让系统分配），真的打请求 ——
 * 这一层测的是「接口能不能用」，不是「函数对不对」。
 */

const fsp = require('node:fs/promises');
const path = require('node:path');
const h = require('./harness.js');
const { makeXlsx, makeDocx } = require('./fixtures.js');

const { eq, ok, not, has, section, done } = h;

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data-servertest');

async function main() {
  await fsp.rm(DATA_DIR, { recursive: true, force: true }).catch(() => {});
  process.env.EXAM_DATA_DIR = DATA_DIR;
  // eslint-disable-next-line global-require
  const { createServer } = require('../server.js');

  const server = await createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  /** 一个"浏览器"：自己带 Cookie 罐，互不串味 */
  const createClient = () => {
    const jar = new Map();
    const client = async (pathName, { method = 'GET', body, raw = false } = {}) => {
      const headers = {};
      if (jar.size) headers.cookie = [...jar].map(([key, value]) => `${key}=${value}`).join('; ');
      const init = { method, headers };
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
      const res = await fetch(base + pathName, init);
      const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
      for (const line of setCookies) {
        const [pair] = line.split(';');
        const eq2 = pair.indexOf('=');
        const key = pair.slice(0, eq2).trim();
        const value = pair.slice(eq2 + 1).trim();
        if (!value || /max-age=0/i.test(line)) jar.delete(key);
        else jar.set(key, value);
      }
      if (raw) return { status: res.status, text: await res.text(), headers: res.headers };
      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = { raw: text };
      }
      return { status: res.status, data };
    };
    client.jar = jar;
    return client;
  };

  const call = createClient(); // 默认这个"浏览器"从不上登录 = 游客

  try {
    section('静态资源');
    const home = await call('/', { raw: true });
    eq(home.status, 200, '首页 200');
    has(home.text, '朱卷', '首页返回的是应用页面');
    has(home.text, '/js/app.js', '首页引用了 app.js');
    eq((await call('/css/styles.css', { raw: true })).status, 200, '样式表可访问');
    eq((await call('/favicon.svg', { raw: true })).status, 200, '图标可访问');
    eq((await call('/js/view-practice.js', { raw: true })).status, 200, '视图脚本可访问');
    const traversal = await call('/../package.json', { raw: true });
    not(traversal.text.includes('"name": "exam-sim"'), '挡住路径穿越');
    const unknown = await call('/lib/parse.js', { raw: true });
    eq(unknown.status, 404, '服务端代码目录不对外提供');
    not(unknown.text.includes('require('), '不会把服务端代码当静态文件吐出去');

    section('接口：元信息与题库列表');
    const meta = await call('/api/meta');
    eq(meta.status, 200, '/api/meta 200');
    eq(meta.data.modes.length, 8, '练习模式 8 种');
    eq(meta.data.types.length >= 5, true, '题型表给全了');

    const emptyList = await call('/api/banks');
    eq(emptyList.data.banks.length, 0, '一开始没有题库');
    eq((await call('/api/nope')).status, 404, '不存在的接口 404');
    eq((await call('/api/banks/bk_missing')).status, 404, '不存在的题库 404');

    section('接口：并发请求不打架（索引写入竞态回归）');
    const waves = await Promise.all([call('/api/meta'), call('/api/banks'), call('/api/banks'), call('/api/meta'), call('/api/banks')]);
    eq(waves.filter((res) => res.status === 200).length, 5, '5 个并发请求都是 200');

    section('接口：上传解析（文本 / xlsx / docx）');
    const textParse = await call('/api/parse', {
      method: 'POST',
      body: { text: '一、单选题\n1. 地球是圆的（ ）\nA. 对\nB. 错\n答案：A\n\n2. 1+1=2（ ）\nA. 对\nB. 错\n答案：A', name: '粘贴的小题库' },
    });
    eq(textParse.status, 200, '文本解析 200');
    eq(textParse.data.stats.total, 2, '文本解析出 2 题');
    ok(textParse.data.token, '给了入库用的 token');
    eq(textParse.data.preview.length, 2, '预览条目');
    ok(textParse.data.suggestedName.length > 0, '推断了题库名');

    const xlsxRows = [
      ['题型', '题目', '选项A', '选项B', '答案', '解析'],
      ['单选题', '水的化学式', 'H2O', 'CO2', 'A', '常识'],
    ];
    const xlsxParse = await call('/api/parse', {
      method: 'POST',
      body: { filename: '化学题库.xlsx', dataBase64: makeXlsx(xlsxRows).toString('base64') },
    });
    eq(xlsxParse.status, 200, 'xlsx 解析 200');
    eq(xlsxParse.data.format, 'xlsx', '认出是 xlsx');
    eq(xlsxParse.data.stats.total, 1, 'xlsx 解析出 1 题');
    eq(xlsxParse.data.suggestedName, '化学题库', '题库名取文件名');

    const docxParse = await call('/api/parse', {
      method: 'POST',
      body: { filename: '规章题库.docx', dataBase64: makeDocx(['1. 必须打卡（ ）', 'A. 正确', 'B. 错误', '答案：A']).toString('base64') },
    });
    eq(docxParse.data.format, 'docx', '认出是 docx');
    eq(docxParse.data.stats.total, 1, 'docx 解析出 1 题');

    const legacy = await call('/api/parse', {
      method: 'POST',
      body: { filename: '老题库.doc', dataBase64: Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1]).toString('base64') },
    });
    eq(legacy.status, 400, '老 .doc 返回 400');
    has(legacy.data.error, '另存为', '错误提示告诉用户怎么救');

    const nothing = await call('/api/parse', { method: 'POST', body: {} });
    eq(nothing.status, 400, '空请求 400');

    section('接口：入库与题库管理');
    const imported = await call('/api/banks/import', { method: 'POST', body: { token: textParse.data.token, name: '地球与算术' } });
    eq(imported.status, 200, '入库 200');
    eq(imported.data.created, true, '新建了题库');
    eq(imported.data.added, 2, '入库 2 题');
    const bankId = imported.data.bankId;
    ok(bankId.startsWith('bk_'), '题库 id 正常');

    const reuse = await call('/api/banks/import', { method: 'POST', body: { token: textParse.data.token, name: '再来一次' } });
    eq(reuse.status, 410, '同一个 token 用过就失效（410）');

    const detail = await call(`/api/banks/${bankId}`);
    eq(detail.data.bank.count, 2, '题库详情里题量对');
    eq(detail.data.progress.wrongTotal, 0, '新题库没有错题');
    ok(detail.data.examConfig, '给了建议的试卷配置');

    const renamed = await call(`/api/banks/${bankId}`, { method: 'PATCH', body: { name: '地球与算术（改名）' } });
    eq(renamed.data.meta.name, '地球与算术（改名）', '改名生效');

    section('接口：题目增删改查');
    const addedQuestion = await call(`/api/banks/${bankId}/questions`, {
      method: 'POST',
      body: { type: 'single', stem: '手动加的一道题（ ）', options: [{ key: 'A', text: '甲' }, { key: 'B', text: '乙' }], answer: 'B', analyze: '手写的' },
    });
    eq(addedQuestion.status, 200, '手动加题 200');
    eq(addedQuestion.data.total, 3, '题库变成 3 题');

    const page = await call(`/api/banks/${bankId}/questions?limit=2`);
    eq(page.data.items.length, 2, '分页每页 2 条');
    eq(page.data.total, 3, '分页总数 3');

    const filtered = await call(`/api/banks/${bankId}/questions?q=地球`);
    eq(filtered.data.total, 1, '按关键词搜到 1 题');

    const target = page.data.items[0];
    const patched = await call(`/api/banks/${bankId}/questions/${target.id}`, {
      method: 'PATCH',
      body: { type: 'single', stem: '改过的题干（ ）', options: [{ key: 'A', text: '甲' }, { key: 'B', text: '乙' }], answer: 'A', analyze: '改过的解析' },
    });
    eq(patched.status, 200, '改题 200');
    eq(patched.data.question.stem, '改过的题干（ ）', '题干改了');
    eq(patched.data.question.answer, ['A'], '答案重新归一化');

    const badPatch = await call(`/api/banks/${bankId}/questions/${target.id}`, {
      method: 'PATCH',
      body: { type: 'single', stem: '没有正确答案的题', options: [{ key: 'A', text: '甲' }, { key: 'B', text: '乙' }], answer: 'Z' },
    });
    eq(badPatch.status, 400, '答案认不出来时 400（不写坏数据）');

    const removedQuestion = await call(`/api/banks/${bankId}/questions/${target.id}`, { method: 'DELETE' });
    eq(removedQuestion.status, 200, '删题 200');
    eq(removedQuestion.data.total, 2, '删完剩 2 题');

    section('接口：练习与错题本');
    const practice = await call(`/api/banks/${bankId}/practice`, { method: 'POST', body: { mode: 'sequential', size: 10 } });
    eq(practice.status, 200, '练习会话 200');
    eq(practice.data.questions.length, 2, '取到 2 题');
    ok(Array.isArray(practice.data.questions[0].order), '每题都带选项顺序');

    const practiceAll = await call(`/api/banks/${bankId}/practice`, { method: 'POST', body: { mode: 'sequential' } });
    eq(practiceAll.data.questions.length, 2, '不传 size 时给的是题库全部题目（以前默认只给 100 题）');
    eq(practiceAll.data.size, 2, 'size 就是实际发出的题量');
    eq(practiceAll.data.total, 2, 'total 是这个池子的题量');

    const shuffledPractice = await call(`/api/banks/${bankId}/practice`, { method: 'POST', body: { mode: 'sequential', shuffleQuestions: true } });
    has(shuffledPractice.data.title, '乱序', '打开题目乱序时标题会注明');

    const shuffleOffPaper = await call(`/api/banks/${bankId}/exam/build`, {
      method: 'POST',
      body: { config: { counts: { single: 2 }, shuffleQuestions: false } },
    });
    eq(shuffleOffPaper.data.questions.map((q) => q.id), [practice.data.questions[0].id, practiceAll.data.questions[1].id], '关掉题目乱序时按题库顺序出题');

    const firstQuestion = practice.data.questions[0];
    const wrongAnswer = firstQuestion.answer[0] === 'A' ? 'B' : 'A';
    const answered = await call(`/api/banks/${bankId}/answer`, {
      method: 'POST',
      body: { qid: firstQuestion.id, correct: false, keys: [wrongAnswer], type: firstQuestion.type, index: 1 },
    });
    eq(answered.status, 200, '记录作答 200');
    eq(answered.data.progress.wrongTotal, 1, '错题进本');
    eq(answered.data.progress.answered, 1, '作答数 1');
    eq(answered.data.progress.rate, 0, '正确率 0');

    const wrongBook = await call(`/api/banks/${bankId}/wrong`);
    eq(wrongBook.data.total, 1, '错题本 1 条');
    eq(wrongBook.data.items[0].times, 1, '错 1 次');
    ok(wrongBook.data.items[0].answer, '错题本带着正确答案');

    const fav = await call(`/api/banks/${bankId}/favorite`, { method: 'POST', body: { qid: firstQuestion.id, on: true } });
    eq(fav.data.favorites, [firstQuestion.id], '收藏生效');
    const unfav = await call(`/api/banks/${bankId}/favorite`, { method: 'POST', body: { qid: firstQuestion.id, on: false } });
    eq(unfav.data.favorites, [], '取消收藏生效');

    const note = await call(`/api/banks/${bankId}/note`, { method: 'POST', body: { qid: firstQuestion.id, text: '记一笔' } });
    eq(note.data.progress.noteTotal, 1, '笔记计数 +1');

    const dropped = await call(`/api/banks/${bankId}/wrong/${firstQuestion.id}`, { method: 'DELETE' });
    eq(dropped.data.progress.wrongTotal, 0, '单条错题移除');

    await call(`/api/banks/${bankId}/answer`, { method: 'POST', body: { qid: firstQuestion.id, correct: false, keys: ['A'], type: 'single' } });
    const cleared = await call(`/api/banks/${bankId}/wrong`, { method: 'DELETE' });
    eq(cleared.data.progress.wrongTotal, 0, '清空错题');

    section('接口：模拟考试');
    const built = await call(`/api/banks/${bankId}/exam/build`, {
      method: 'POST',
      body: { config: { counts: { single: 5 }, scores: { single: 2 }, durationMin: 15, passScore: 4 } },
    });
    eq(built.status, 200, '组卷 200');
    eq(built.data.paper.items.length, 2, '题库只有 2 题就出 2 题');
    eq(built.data.paper.maxScore, 4, '满分 = 2 题 × 2 分');
    eq(built.data.shortage.single.got, 2, 'shortage 记录实际抽到 2');
    eq(built.data.shortage.single.want, 5, 'shortage 记录想抽 5');

    const responses = {};
    for (const question of built.data.questions) responses[question.id] = { keys: [question.answer[0]] };
    const submitted = await call(`/api/banks/${bankId}/exam/submit`, {
      method: 'POST',
      body: { paper: built.data.paper, responses, durationSec: 128 },
    });
    eq(submitted.status, 200, '交卷 200');
    eq(submitted.data.result.earned, 4, '全对得满分');
    eq(submitted.data.result.pass, true, '及格');
    eq(submitted.data.progress.attempts.length, 1, '考试记录留下来');

    const history = await call(`/api/banks/${bankId}/exam/history`);
    eq(history.data.attempts.length, 1, '历史成绩 1 条');
    eq(history.data.attempts[0].durationSec, 128, '用时记录正确');

    const badSubmit = await call(`/api/banks/${bankId}/exam/submit`, { method: 'POST', body: { paper: { items: null } } });
    eq(badSubmit.status, 400, '试卷数据不完整时 400');

    const emptyExam = await call(`/api/banks/${bankId}/exam/build`, { method: 'POST', body: { config: { counts: {} } } });
    eq(emptyExam.status, 400, '一道题都没抽到时 400 并提示');

    section('账号：注册、登录、退出');
    const clientA = createClient();
    const clientB = createClient();

    const regA = await clientA('/api/auth/register', { method: 'POST', body: { name: '甲同学', password: 'password-a1' } });
    eq(regA.status, 200, '注册甲成功');
    eq(regA.data.actor.name, '甲同学', '返回了名字');
    not(JSON.stringify(regA.data).includes('password-a1'), '响应里没有明文密码');
    ok(clientA.jar.size > 0, '下发了会话 Cookie');

    const meA = await clientA('/api/auth/me');
    eq(meA.data.actor.name, '甲同学', '/api/auth/me 认得出甲');
    eq(meA.data.scope.mode, 'user', '甲是登录模式');
    ok(meA.data.counts.public >= 1, '甲能看到已有的无主题库');

    const guestMe = await call('/api/auth/me');
    eq(guestMe.data.actor, null, '游客没有身份');
    eq(guestMe.data.scope.mode, 'guest', '游客模式的标注');

    const regDup = await clientB('/api/auth/register', { method: 'POST', body: { name: '甲同学', password: 'password-b1' } });
    eq(regDup.status, 400, '同名注册被拒');

    const regB = await clientB('/api/auth/register', { method: 'POST', body: { name: '乙同学', password: 'password-b1' } });
    eq(regB.status, 200, '注册乙成功');

    section('权限：登录只看自己的，游客看全部');
    const bankA = await clientA('/api/banks', { method: 'POST', body: { name: '甲的题库' } });
    eq(bankA.data.meta.owner, meA.data.actor.id, '甲建的题库归甲');
    const idA = bankA.data.bank.id;

    const bankB = await clientB('/api/banks', { method: 'POST', body: { name: '乙的题库' } });
    const idB = bankB.data.bank.id;
    eq(bankB.data.meta.owner, regB.data.actor.id, '乙建的题库归乙');

    const guestList = await call('/api/banks');
    ok(guestList.data.banks.some((bank) => bank.id === idA), '游客能看到甲的题库');
    ok(guestList.data.banks.some((bank) => bank.id === idB), '游客能看到乙的题库');
    ok(guestList.data.banks.some((bank) => bank.id === bankId), '游客能看到无主的老题库');

    const listA = await clientA('/api/banks');
    ok(listA.data.banks.some((bank) => bank.id === idA), '甲能看到自己的');
    not(listA.data.banks.some((bank) => bank.id === idB), '甲看不到乙的');
    ok(listA.data.banks.every((bank) => bank.owner === '' || bank.owner === meA.data.actor.id), '甲的列表里只有自己的和无主的');

    eq((await clientA(`/api/banks/${idB}`)).status, 404, '甲直接打开乙的题库 → 404（不泄露存在性）');
    eq((await clientA(`/api/banks/${idB}`, { method: 'DELETE' })).status, 404, '甲删不掉乙的题库');
    eq((await clientA(`/api/banks/${idB}/practice`, { method: 'POST', body: { mode: 'sequential' } })).status, 404, '甲也不能练乙的题库');

    eq((await call(`/api/banks/${idB}`)).status, 200, '游客能打开乙的题库来看/练');
    eq((await call(`/api/banks/${idB}`, { method: 'DELETE' })).status, 403, '但游客不能删别人的题库');
    eq((await call(`/api/banks/${idB}/questions`, { method: 'POST', body: { type: 'single', stem: '偷偷加一题（ ）', options: [{ key: 'A', text: '甲' }, { key: 'B', text: '乙' }], answer: 'A' } })).status, 403, '游客也不能往别人的题库里加题');

    const patchPublic = await clientA(`/api/banks/${bankId}`, { method: 'PATCH', body: { name: '甲改过的公共库' } });
    eq(patchPublic.status, 200, '登录用户能改无主题库（装登录之前的用法不受影响）');
    const patchOther = await call(`/api/banks/${idB}`, { method: 'PATCH', body: { name: '游客改名' } });
    eq(patchOther.status, 403, '游客改不了别人的题库');

    section('认领：把无主题库收到自己名下');
    const claimed = await clientA('/api/banks/claim', { method: 'POST', body: {} });
    eq(claimed.data.claimed, 1, '甲认领了 1 个无主题库');
    eq((await clientA(`/api/banks/${bankId}`)).data.bank.owner, meA.data.actor.id, '认领之后归属甲');
    not((await clientB('/api/banks')).data.banks.some((bank) => bank.id === bankId), '认领之后乙看不到它');
    ok((await call('/api/banks')).data.banks.some((bank) => bank.id === bankId), '游客仍然能看到（需求：不登录能看全部）');
    eq((await clientB('/api/banks/claim', { method: 'POST', body: { ids: [idB] } })).data.claimed, 0, '自己的题库不会被重复认领');
    eq((await call('/api/banks/claim', { method: 'POST', body: {} })).status, 401, '游客不能认领');

    section('进度：按人分开存，互不串味');
    const guestDetail = await call(`/api/banks/${bankId}`);
    const question = guestDetail.data.bank ? null : null; // 占位
    void question;
    const guestQuestions = await call(`/api/banks/${bankId}/questions?limit=1`);
    const firstQid = guestQuestions.data.items[0].id;
    const guestAnswer = await call(`/api/banks/${bankId}/answer`, { method: 'POST', body: { qid: firstQid, correct: false, keys: ['A'], type: 'single' } });
    ok(guestAnswer.data.progress.wrongTotal >= 1, '游客答错记在游客自己的进度里');
    const aDetail = await clientA(`/api/banks/${bankId}`);
    eq(aDetail.data.progress.wrongTotal, 0, '甲的错题本还是空的（和游客的进度互不影响）');
    eq(aDetail.data.canWrite, true, '甲对认领来的题库有写权限');
    eq((await call(`/api/banks/${idB}`)).data.canWrite, false, '游客对别人的题库是只读');

    section('登录：密码错、限速、正登录、退出');
    const probe = createClient();
    eq((await probe('/api/auth/login', { method: 'POST', body: { name: '甲同学', password: 'wrong-password' } })).status, 401, '密码错 → 401');
    eq((await probe('/api/auth/login', { method: 'POST', body: { name: '根本没这人', password: 'whatever12' } })).status, 401, '没这个账号也是 401（不区分原因）');

    const victim = await probe('/api/auth/register', { method: 'POST', body: { name: '丙同学', password: 'password-c1' } });
    eq(victim.status, 200, '注册丙');
    let lastStatus = 0;
    for (let i = 0; i < 8; i += 1) {
      const attempt = await probe('/api/auth/login', { method: 'POST', body: { name: '丙同学', password: `bad-${i}` } });
      lastStatus = attempt.status;
    }
    eq(lastStatus, 401, '前 8 次都是密码错');
    const blocked = await probe('/api/auth/login', { method: 'POST', body: { name: '丙同学', password: 'password-c1' } });
    eq(blocked.status, 429, '第 9 次被限速挡下（哪怕密码是对的）');
    has(blocked.data.error, '频繁', '提示说清是试太频繁了');
    const otherName = await probe('/api/auth/login', { method: 'POST', body: { name: '乙同学', password: 'password-b1' } });
    eq(otherName.status, 200, '限速只针对这个名字，别人照常能登');

    const clientC = createClient();
    const regD = await clientC('/api/auth/register', { method: 'POST', body: { name: '丁同学', password: 'password-d1' } });
    eq(regD.status, 200, '注册丁');
    eq((await clientC('/api/auth/me')).data.actor.name, '丁同学', '注册完直接就是登录状态（不用再登一次）');
    await clientC('/api/auth/logout', { method: 'POST' });
    const loginD = await clientC('/api/auth/login', { method: 'POST', body: { name: '丁同学', password: 'password-d1' } });
    eq(loginD.status, 200, '退出之后用正确密码能重新登进来');
    eq((await clientC('/api/auth/me')).data.actor.name, '丁同学', '重新登录后身份正确');

    const logout = await clientA('/api/auth/logout', { method: 'POST' });
    eq(logout.status, 200, '退出登录 200');
    eq((await clientA('/api/auth/me')).data.actor, null, '退出后就不再是登录状态');
    ok((await clientA('/api/banks')).data.banks.some((bank) => bank.id === idB), '退出后变回游客：又能看到全部题库');
    eq((await clientA(`/api/banks/${idB}`)).status, 200, '退出后能打开别人的题库（游客身份）');

    section('接口：删除题库（只有主人能删）');
    eq((await call(`/api/banks/${bankId}`, { method: 'DELETE' })).status, 403, '游客删不掉别人认领走的题库');
    const ownerClient = createClient();
    eq((await ownerClient('/api/auth/login', { method: 'POST', body: { name: '甲同学', password: 'password-a1' } })).status, 200, '题库主人重新登录');
    const deleted = await ownerClient(`/api/banks/${bankId}`, { method: 'DELETE' });
    eq(deleted.data.removed, true, '主人能删自己的题库');
    eq((await ownerClient(`/api/banks/${bankId}`)).status, 404, '删完就 404');
    not((await call('/api/banks')).data.banks.some((bank) => bank.id === bankId), '游客的列表里也没了');
    const leftoverProgress = (await fsp.readdir(path.join(DATA_DIR, 'progress'))).filter((name) => name.startsWith(bankId));
    eq(leftoverProgress.length, 0, '按人分开的进度文件也一起清掉了（不留孤儿）');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fsp.rm(DATA_DIR, { recursive: true, force: true }).catch(() => {});
  }

  done('server');
}

main().catch((err) => {
  console.error('测试崩了：', err);
  process.exitCode = 1;
});
