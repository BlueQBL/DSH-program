'use strict';

/**
 * 前端测试（test/ui.test.js）
 *
 * 分两段：
 *   A 静态检查 —— 资源引用、视图注册、CSS 类名是否真的存在、路由是否都有人接。
 *     这一段不需要任何依赖，永远会跑。
 *   B DOM 集成 —— 如果本机装了 jsdom，就真的把页面挂起来，点一遍「练习 → 判分 → 组卷 → 交卷」。
 *     jsdom 不是项目依赖（这个项目是零依赖的），装了才跑，没装就跳过并说明怎么跑。
 *
 * 跑 DOM 段：
 *   npm i --no-save --prefix ../.domtest jsdom
 *   $env:NODE_PATH="<repo>/.domtest/node_modules"; node test/ui.test.js
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const h = require('./harness.js');

const { eq, ok, not, has, section, done } = h;
const ROOT = path.resolve(__dirname, '..');

const VIEW_FILES = [
  ['view-home.js', ['home']],
  ['view-banks.js', ['banks']],
  ['view-bank.js', ['bank']],
  ['view-upload.js', ['upload']],
  ['view-practice.js', ['practice']],
  ['view-exam.js', ['examConfig', 'examRun', 'examResult', 'history']],
  ['view-wrong.js', ['wrong']],
  ['view-manage.js', ['manage']],
  ['view-about.js', ['about']],
];

const ASSETS = ['index.html', 'favicon.svg', 'css/styles.css', 'js/api.js', 'js/judge.js', 'js/auth.js', 'js/ui.js', 'js/app.js', 'lib/auth-rules.js', 'lib/auth.js', ...VIEW_FILES.map(([file]) => `js/${file}`)];

/* ── A. 静态检查 ─────────────────────────────────────────── */

section('静态检查：文件与资源引用');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

for (const asset of ASSETS) {
  ok(fs.existsSync(path.join(ROOT, asset)), `文件存在：${asset}`);
}

const referenced = [...html.matchAll(/(?:src|href)="(\/[^"]+)"/g)].map((m) => m[1]).filter((url) => !url.startsWith('//'));
let missing = 0;
for (const url of referenced) {
  if (!fs.existsSync(path.join(ROOT, url.replace(/^\//, '')))) {
    missing += 1;
    console.log(`    引用不存在：${url}`);
  }
}
eq(missing, 0, 'index.html 引用的 js / css / icon 都存在');

const scriptOrder = [...html.matchAll(/<script src="\/js\/([^"]+)"/g)].map((m) => m[1]);
eq(scriptOrder[0], 'api.js', 'api.js 最先加载');
eq(scriptOrder[1], 'judge.js', 'judge.js 在 ui.js 之前（判分要用）');
eq(scriptOrder[scriptOrder.length - 1], 'app.js', 'app.js 最后加载（它要调用所有视图）');

section('静态检查：视图注册与路由');
for (const [file, keys] of VIEW_FILES) {
  const code = fs.readFileSync(path.join(ROOT, 'js', file), 'utf8');
  for (const key of keys) {
    ok(new RegExp(`Views\\.${key}\\s*=`).test(code), `${file} 注册了 Views.${key}`);
  }
}

const appCode = fs.readFileSync(path.join(ROOT, 'js', 'app.js'), 'utf8');
const allKeys = VIEW_FILES.flatMap(([, keys]) => keys);
for (const key of allKeys) {
  ok(appCode.includes(`Views.${key}`), `app.js 里有指向 Views.${key} 的路由`);
}
has(appCode, "first === 'recent'", '「最近题库」跳转有处理');
has(appCode, "first !== 'bank'", '题库内页路由有处理');

section('静态检查：样式类名对得上');
const css = fs.readFileSync(path.join(ROOT, 'css', 'styles.css'), 'utf8');
const cssClasses = new Set([...css.matchAll(/\.([a-z][a-z0-9-]{1,40})/g)].map((m) => m[1]));

/** 从 JS 里抽出写死的 class 字符串（模板变量部分先剔掉） */
function collectClasses(source) {
  const found = new Set();
  const re = /class:\s*(['"`])((?:(?!\1)[^\\]|\\.)*)\1/g;
  let m;
  while ((m = re.exec(source)) !== null) {
    const raw = m[2].replace(/\$\{[^}]*\}/g, ' ');
    for (const token of raw.split(/\s+/)) {
      if (/^[a-z][a-z0-9-]*[a-z0-9]$/.test(token)) found.add(token);
    }
  }
  return found;
}

const usedClasses = new Set();
for (const file of ['js/ui.js', ...VIEW_FILES.map(([f]) => `js/${f}`)]) {
  for (const token of collectClasses(fs.readFileSync(path.join(ROOT, file), 'utf8'))) usedClasses.add(token);
}
for (const m of html.matchAll(/class="([^"]+)"/g)) {
  for (const token of m[1].split(/\s+/)) if (/^[a-z][a-z0-9-]+$/.test(token)) usedClasses.add(token);
}

const undeclared = [...usedClasses].filter((token) => !cssClasses.has(token));
eq(undeclared, [], 'JS / HTML 里用到的样式类都在 styles.css 里有定义');

section('静态检查：CSS 自身是否自洽');
const openBraces = (css.match(/{/g) || []).length;
const closeBraces = (css.match(/}/g) || []).length;
eq(openBraces, closeBraces, '大括号数量配平');
ok(openBraces > 200, `样式表规模正常（${openBraces} 个规则块）`);

const badColors = [];
for (const block of css.matchAll(/\{([^{}]*)\}/g)) {
  for (const token of block[1].matchAll(/#([0-9a-zA-Z]{2,10})\b/g)) {
    const hex = token[1];
    if (!/^(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(hex)) badColors.push(`#${hex}`);
  }
}
eq(badColors, [], '声明里的颜色值都是合法的十六进制');

const defined = new Set([...css.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]));
// 带兜底值的变量（var(--pct, 0)）可以只由 JS 在行内给，这一条只查「用了却没定义也没兜底」的
const usedVars = [...css.matchAll(/var\((--[a-z0-9-]+)(\s*,)?/g)].filter((m) => !m[2]).map((m) => m[1]);
const missingVars = [...new Set(usedVars)].filter((name) => !defined.has(name));
eq(missingVars, [], 'CSS 里用到的变量都有定义（或自带兜底值）');

section('静态检查：模板没人要的遗留');
for (const file of ['js/ui.js', ...VIEW_FILES.map(([f]) => `js/${f}`), 'js/app.js']) {
  const code = fs.readFileSync(path.join(ROOT, file), 'utf8');
  not(/undefined<\/|<undefined>/.test(code), `${file} 里没有明显的坏模板`);
  not(code.includes('console.log('), `${file} 里没有残留的 console.log`);
}
not(fs.existsSync(path.join(ROOT, 'tmp-smoke.js')), '临时脚本已经清掉');

/* ── B. DOM 集成（装了 jsdom 才跑） ────────────────────── */

let JSDOM = null;
try {
  // eslint-disable-next-line global-require, import/no-unresolved
  JSDOM = require('jsdom').JSDOM;
} catch {
  JSDOM = null;
}

const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, { timeout = 4000, label = '条件' } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const value = fn();
    if (value) return value;
    await tick(50);
  }
  throw new Error(`等不到：${label}`);
}

async function runDom() {
  // 数据目录放在工作区里的普通目录：临时目录 / 隐藏目录在沙箱下可能不让 rename
  const dataDir = path.join(ROOT, 'data-uitest');
  await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  process.env.EXAM_DATA_DIR = dataDir;
  // eslint-disable-next-line global-require
  const { createServer } = require('../server.js');
  const server = await createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const pageHtml = html.replace(/<script[\s\S]*?<\/script>/g, '');
  const dom = new JSDOM(pageHtml, { url: `${baseUrl}/#/`, pretendToBeVisual: true, runScripts: 'dangerously' });
  const { window } = dom;
  // 会话走 HttpOnly Cookie，Node 的 fetch 不会自动存 —— 这里给页面配一个最小 Cookie 罐
  const cookieJar = new Map();
  window.fetch = async (input, init = {}) => {
    const url = new URL(String(input), baseUrl);
    const headers = new Headers(init.headers || {});
    if (cookieJar.size) headers.set('cookie', [...cookieJar].map(([key, value]) => `${key}=${value}`).join('; '));
    let res;
    try {
      res = await fetch(url, { ...init, headers });
    } catch (err) {
      const cause = err && err.cause ? `｜cause=${err.cause.code || err.cause.message}` : '';
      console.error(`[ui-test] 请求失败 ${String(input)}${cause}`);
      throw err;
    }
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const line of setCookies) {
      const [pair] = line.split(';');
      const at = pair.indexOf('=');
      const key = pair.slice(0, at).trim();
      const value = pair.slice(at + 1).trim();
      if (!value || /max-age=0/i.test(line)) cookieJar.delete(key);
      else cookieJar.set(key, value);
    }
    return res;
  };
  if (!window.Element.prototype.scrollIntoView) window.Element.prototype.scrollIntoView = () => {};
  window.scrollTo = () => {};

  try {
    await runScenarios(window, dom, server, baseUrl);
  } finally {
    if (typeof window.__viewCleanup === 'function') window.__viewCleanup();
    try {
      window.close();
    } catch {
      /* 忽略 */
    }
    await new Promise((resolve) => server.close(resolve));
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function runScenarios(window, dom, server, baseUrl) {
  const doc = window.document;
  const text = () => doc.body.textContent.replace(/\s+/g, ' ');
  const main = () => doc.getElementById('main');
  const assertServer = (where) => ok(server && server.listening, `本地服务还活着（${where}）`);

  /**
   * 导航并等页面真的换过来。
   * needle 可以传字符串，也可以传函数 —— 练习页一定要用函数：
   * 因为「答题卡」这几个字上一个练习页也有，只等字符串等于没等（这里踩过坑）。
   */
  const navigate = async (hash, needle, label) => {
    // 只改 hash，别再手动 dispatch 一次：jsdom 和真浏览器都会（异步）发 hashchange，
    // 补一发就是重画两次 —— 第二次落在测试已经点过之后，会把刚点出来的判分抹掉（偶发红）。
    if (window.location.hash === hash) {
      // 已经在同一页：不会自然触发事件，主动重画一次
      window.App.render();
    } else {
      window.location.hash = hash;
    }
    const ready = typeof needle === 'function' ? needle : () => text().includes(needle);
    await waitFor(ready, { label: label || (typeof needle === 'string' ? needle : '页面就绪') });
    return main();
  };

  /** 练习页就绪：题型对上了，而且答题卡已经铺出来（说明是新渲染的） */
  const practiceReady = (typeText) => () => {
    const head = doc.querySelector('.qcard-head');
    return Boolean(head) && head.textContent.includes(typeText) && doc.querySelectorAll('.sheet-cell').length > 0;
  };

  // 严格照 index.html 的加载顺序：账号规则要在 auth.js 之前，ui 要在 auth.js 之前
  const scripts = ['js/api.js', 'js/judge.js', 'lib/auth-rules.js', 'js/ui.js', 'js/auth.js', ...VIEW_FILES.map(([file]) => `js/${file}`), 'js/app.js'];
  for (const file of scripts) {
    window.eval(fs.readFileSync(path.join(ROOT, file), 'utf8'));
  }

  section('DOM：首页');
  window.document.dispatchEvent(new window.Event('DOMContentLoaded'));
  await waitFor(() => text().includes('把自己的题库'), { label: '首页渲染' });
  has(text(), '把自己的题库', '首页标题在');
  has(text(), '导入演示题库', '空状态给出「导入演示题库」的去路');

  section('DOM：导入演示题库 → 题库列表');
  const importButton = [...doc.querySelectorAll('button')].find((node) => node.textContent.includes('导入演示题库'));
  ok(importButton, '找到「导入演示题库」按钮');
  importButton.click();
  await waitFor(() => doc.body.textContent.includes('演示'), { label: '跳进题库详情' });
  await tick(400);
  has(text(), '专项练习', '题库详情页有「专项练习」');
  has(text(), '顺序练习', '题库详情页有「顺序练习」');
  ok(doc.querySelector('.practice-tile'), '专项练习格子渲染出来了');
  const bankId = window.location.hash.match(/#\/bank\/([^/?]+)/)[1];
  ok(bankId && bankId.startsWith('bk_'), '拿到题库 id');

  section('DOM：练习页作答');
  // 先偷看一下本组的正确答案，才能在页面上「故意答对 / 故意答错」
  const peek = await window.api.practice(bankId, { mode: 'sequential', size: 5 });
  const keyOf = (index) => (peek.questions[index].answer || [])[0];
  const wrongKeyOf = (index) => {
    const question = peek.questions[index];
    return (question.options || []).map((o) => o.key).find((key) => !(question.answer || []).includes(key));
  };
  const clickKey = (key) => {
    const button = [...doc.querySelectorAll('.q-options .opt')].find((node) => node.querySelector('.opt-key').textContent === key);
    ok(button, `点到选项 ${key}`);
    if (button) button.click();
    return button;
  };

  await navigate(`#/bank/${bankId}/practice?mode=sequential&size=5`, practiceReady('单选题'), '顺序练习页就绪');
  has(text(), '单选题', '练习页显示题型');
  not((doc.querySelector('.qcard-head') || {}).textContent.includes('null'), '题头不会冒出多余的 null 文本');
  ok(doc.querySelectorAll('.q-options .opt').length >= 2, '选项渲染出来了');
  eq(doc.querySelectorAll('.sheet-cell').length, 5, '答题卡按本组题量铺了 5 格');
  eq(doc.querySelectorAll('.sheet-cell.is-blank').length, 5, '一开始都是未答');

  section('DOM：答错停在本題');
  clickKey(wrongKeyOf(0));
  await waitFor(() => doc.querySelector('.verdict'), { label: '出现判分结果' });
  ok(doc.querySelector('.verdict'), '判分结果块出现了');
  has(text(), '答错了', '判成答错');
  has(text(), '正确答案', '判分结果里给了正确答案');
  ok(doc.querySelector('.analysis'), '解析块出现了');
  not((doc.querySelector('.qcard-head') || {}).textContent.includes('null'), '判分后题头也不会冒出 null');
  eq(doc.querySelectorAll('.sheet-cell.is-wrong').length, 1, '答题卡把第 1 格标成错');
  await tick(1200);
  has(text(), '1 / 5', '答错不自动跳，停在本題');
  not(doc.querySelector('.advance-hint'), '答错不出现「即将下一题」');

  section('DOM：答对自动进入下一题');
  [...doc.querySelectorAll('.q-foot button')].find((node) => node.textContent.includes('下一题')).click();
  await tick(120);
  has(text(), '2 / 5', '手动翻到第 2 题');
  clickKey(keyOf(1));
  await waitFor(() => doc.querySelector('.advance-hint'), { label: '出现「即将下一题」提示' });
  has(text(), '自动进入下一题', '提示告诉用户会自己跳');
  await waitFor(() => text().includes('3 / 5'), { label: '答对后自动进入下一题', timeout: 4000 });
  eq(doc.querySelectorAll('.sheet-cell.is-correct').length, 1, '答题卡第 2 格标成对');

  section('DOM：答对了也能停下看解析');
  clickKey(keyOf(2));
  await waitFor(() => doc.querySelector('.advance-hint'), { label: '再次出现「即将下一题」' });
  const pauseButton = [...doc.querySelectorAll('.advance-hint button')].find((node) => node.textContent.includes('停一下'));
  ok(pauseButton, '提示条里有「停一下看解析」');
  pauseButton.click();
  await tick(1300);
  has(text(), '3 / 5', '点了「停一下」就留在本題');
  ok(doc.querySelector('.verdict'), '解析还留在页面上');
  not(doc.querySelector('.advance-hint'), '提示条收掉了');

  section('DOM：答题卡跳转');
  doc.querySelectorAll('.sheet-cell')[4].click();
  await waitFor(() => text().includes('5 / 5'), { label: '跳到第 5 题', timeout: 3000 });
  has(text(), '5 / 5', '点答题卡跳到第 5 题');
  doc.querySelectorAll('.sheet-cell')[0].click();
  // 题干和判分块不是同一次 paint 出来的，固定 tick 抓拍会偶发只抓到一半。
  // 先等两者都在（等不到也不打断，交给下面的断言去报），别把偶发当成 bug。
  await waitFor(() => text().includes('1 / 5') && doc.querySelector('.verdict'), { label: '回到第 1 题且判分还在', timeout: 3000 }).catch(() => {});
  has(text(), '1 / 5', '再跳回第 1 题，之前的判分还在');
  ok(doc.querySelector('.verdict'), '回到做过的题能看到当时的判分');

  section('DOM：收藏按钮');
  const favButton = [...doc.querySelectorAll('.q-foot .icon-btn')].find((node) => node.textContent.includes('收藏'));
  ok(favButton, '题面下方有收藏按钮');
  not(favButton.classList.contains('is-on'), '一开始是未收藏状态');
  favButton.click();
  await tick(200);
  ok(favButton.classList.contains('is-on'), '点一下变成已收藏（星星点亮）');

  section('DOM：多选题「全选」');
  assertServer('多选练习之前');
  await navigate(`#/bank/${bankId}/practice?mode=type&type=multiple`, practiceReady('多选题'), '多选题练习页就绪');
  has(text(), '多选题', '进的是多选题练习');
  const allBox = doc.querySelector('.select-all input');
  ok(allBox, '多选题有「全选」勾选框');
  const multiCount = doc.querySelectorAll('.q-options .opt').length;
  ok(multiCount >= 3, `这道多选题有 ${multiCount} 个选项`);
  allBox.click();
  await tick(150);
  eq(doc.querySelectorAll('.q-options .opt.is-picked').length, multiCount, '勾一下全选，所有选项都被选上');
  eq(doc.querySelectorAll('.sheet-cell.is-answered').length, 1, '答题卡同时标成已答');
  doc.querySelector('.select-all input').click();
  await tick(150);
  eq(doc.querySelectorAll('.q-options .opt.is-picked').length, 0, '再勾一下取消全选');
  doc.querySelector('.select-all input').click();
  await tick(150);
  const submitMultiButton = [...doc.querySelectorAll('button')].find((node) => node.textContent.trim() === '确认答案');
  ok(submitMultiButton, '有「确认答案」按钮');
  submitMultiButton.click();
  await waitFor(() => doc.querySelector('.verdict'), { label: '多选判分结果' });
  has(text(), '我的作答', '判分后能看到自己选了哪些');

  section('DOM：简答题自评（机器不判分，用户自己判）');
  await navigate(`#/bank/${bankId}/practice?mode=type&type=short`, practiceReady('简答题'), '简答题练习页就绪');
  has(text(), '简答题', '进的是简答题练习');
  const area = doc.querySelector('.text-area');
  ok(area, '简答题有作答框');
  area.value = '先止损，再定位根因，最后复盘';
  area.dispatchEvent(new window.Event('input'));
  [...doc.querySelectorAll('button')].find((node) => node.textContent.includes('提交并看参考答案')).click();
  await waitFor(() => doc.querySelector('.self-judge'), { label: '出现自评按钮' });
  has(text(), '参考答案', '交给用户参考答案');
  has(text(), '主观题不自动判分', '说明主观题由自己判');
  ok(doc.querySelector('.self-judge-acts .btn-seal'), '有「答错了」的按钮');
  [...doc.querySelectorAll('.self-judge-acts button')].find((node) => node.textContent.includes('答对了')).click();
  await waitFor(() => text().includes('2 / 2'), { label: '自评答对后直接下一题', timeout: 3000 });

  const area2 = doc.querySelector('.text-area');
  area2.value = '随便写了两句';
  area2.dispatchEvent(new window.Event('input'));
  [...doc.querySelectorAll('button')].find((node) => node.textContent.includes('提交并看参考答案')).click();
  await waitFor(() => doc.querySelector('.self-judge'), { label: '第 2 题也出评按钮' });
  [...doc.querySelectorAll('.self-judge-acts button')].find((node) => node.textContent.includes('答错了')).click();
  // 先等「判成答错」真的画出来，再等 900ms 看会不会自己跳走。
  // 顺序反了会偶发:900ms 这个点正好落在一次重画中间,text() 抓到的是一张空页（踩过一次）。
  await waitFor(() => text().includes('答错了'), { label: '判成答错', timeout: 3000 });
  await tick(900);
  has(text(), '2 / 2', '自评答错留在本題（不自动跳）');
  has(text(), '答错了', '判成答错');

  section('DOM：默认练全部题目 + 题型 / 乱序切换');
  await navigate(
    `#/bank/${bankId}/practice?mode=sequential`,
    () => doc.querySelectorAll('.sheet-cell').length === 48 && text().includes('共 48 题'),
    '全部题目练习页就绪',
  );
  await tick(250); // 等可能存在的第二次重渲染把 DOM 换完，避免点到已被替换掉的旧节点
  eq(doc.querySelectorAll('.sheet-cell').length, 48, '不传 size 时默认就是题库全部 48 题');
  has(text(), '本组从第 1 题开始 · 共 48 题', '卡片上写清本组共 48 题');

  const scopeSelects = [...doc.querySelectorAll('.scope-row select')];
  eq(scopeSelects.length, 2, '侧栏有「题型」和「出题顺序」两个选择');
  eq(scopeSelects[0].options.length, 6, '题型下拉是「全部题型」+ 5 种题型');

  section('DOM：点答题卡远处题号，当前题号要落在刚点的格子上');
  doc.querySelectorAll('.sheet-cell')[43].click();
  await tick(200);
  has(text(), '44 / 48', '点答题卡第 44 格，题目切到 44/48');
  const currentCells = doc.querySelectorAll('.sheet-cell.is-current');
  eq(currentCells.length, 1, '只有一格是「当前题」');
  eq(currentCells[0].textContent, '44', '当前题号就标在刚点的那一格上，不会弹回第 1 格');

  section('DOM：答题卡滚动位置的计算');
  const near = window.ui.sheetScrollTarget({ scrollTop: 0, gridTop: 100, gridBottom: 360, cellTop: 200, cellBottom: 230 });
  eq(near, null, '当前格子本来就在可视区 → 不滚动');
  const below = window.ui.sheetScrollTarget({ scrollTop: 0, gridTop: 100, gridBottom: 360, cellTop: 500, cellBottom: 530 });
  eq(below, 176, '当前格子在下方 → 往下滚到能看见（+6 留点余量）');
  const above = window.ui.sheetScrollTarget({ scrollTop: 400, gridTop: 100, gridBottom: 360, cellTop: 60, cellBottom: 90 });
  eq(above, 354, '当前格子上方 → 往上滚回去');

  scopeSelects[0].value = 'single';
  scopeSelects[0].dispatchEvent(new window.Event('change'));
  await waitFor(() => doc.querySelectorAll('.sheet-cell').length === 23, { label: '只练单选题', timeout: 8000 });
  eq(doc.querySelectorAll('.sheet-cell').length, 23, '只练单选题时是 23 题');
  has(text(), '题型练习 · 单选题', '标题写清在练哪种题型');

  const sessionTitle = () => {
    const node = doc.querySelector('.session-title');
    return node ? node.textContent : '';
  };

  [...doc.querySelectorAll('.scope-row select')][1].value = 'shuffle';
  [...doc.querySelectorAll('.scope-row select')][1].dispatchEvent(new window.Event('change'));
  await waitFor(() => sessionTitle().includes('乱序'), { label: '切到随机乱序', timeout: 8000 });
  has(sessionTitle(), '乱序', '出题顺序能切成随机乱序');

  [...doc.querySelectorAll('.scope-row select')][1].value = 'order';
  [...doc.querySelectorAll('.scope-row select')][1].dispatchEvent(new window.Event('change'));
  await waitFor(() => !sessionTitle().includes('乱序'), { label: '切回按题库顺序', timeout: 8000 });
  not(sessionTitle().includes('乱序'), '还能切回按题库顺序');

  section('DOM：设置哪些记住、哪些不记');
  const settingRow = (keyword) => [...doc.querySelectorAll('.setting-item')].find((row) => row.textContent.includes(keyword));
  const studyInput = settingRow('背题模式').querySelector('input');
  studyInput.click();
  await tick(200);
  ok(doc.querySelector('.study-banner'), '打开背题模式后题面上有醒目标识');
  has(text(), '不计入答题统计', '标识里说明了它不判分');

  // 模拟「刷新页面 / 重新进来」：重新渲染一次（settings 会重新从存储里读）
  window.App.render();
  await waitFor(() => !doc.querySelector('.study-banner'), { label: '背题模式被重置', timeout: 8000 });
  ok(true, '背题模式不会被记住：重新进来回到做题模式');
  eq(settingRow('背题模式').querySelector('input').checked, false, '背题模式开关回到「关」');

  // 偏好类设置要记住：把出题顺序切成乱序，再重渲染一次
  [...doc.querySelectorAll('.scope-row select')][1].value = 'shuffle';
  [...doc.querySelectorAll('.scope-row select')][1].dispatchEvent(new window.Event('change'));
  await waitFor(() => sessionTitle().includes('乱序'), { label: '切到乱序', timeout: 8000 });
  window.App.render();
  await waitFor(() => sessionTitle().includes('乱序'), { label: '乱序偏好被记住', timeout: 8000 });
  has(sessionTitle(), '乱序', '「题型内乱序」这个偏好会被记住（和背题模式不一样）');

  // 还原成按题库顺序，别影响后面的断言
  [...doc.querySelectorAll('.scope-row select')][1].value = 'order';
  [...doc.querySelectorAll('.scope-row select')][1].dispatchEvent(new window.Event('change'));
  await waitFor(() => !sessionTitle().includes('乱序'), { label: '还原为按题库顺序', timeout: 8000 });

  section('DOM：练习中途离开，回来能接着上次练（或从头开始）');
  const judgeUrl = `#/bank/${bankId}/practice?mode=type&type=judge`;
  const peekJudge = await window.api.practice(bankId, { mode: 'type', type: 'judge' });
  const judgeKey = (index) => (peekJudge.questions[index].answer || [])[0];
  // 判断题在页面上是「√ / ×」两个大按钮（不是 .q-options .opt），按 key 找准那个
  const clickJudge = (key) => {
    const glyph = key === 'A' ? '√' : '×';
    const button = [...doc.querySelectorAll('.judge-row .judge-btn')].find(
      (node) => (node.querySelector('.glyph') || {}).textContent === glyph,
    );
    ok(button, `点到判断题「${glyph}」`);
    if (button) button.click();
    return button;
  };

  await navigate(judgeUrl, practiceReady('判断题'), '判断题练习页就绪');
  const judgeTotal = doc.querySelectorAll('.sheet-cell').length;
  ok(judgeTotal > 2, `判断题一组 ${judgeTotal} 题，够做这个实验`);
  not(doc.querySelector('.modal'), '第一次进来不问「接着上次」（本来就没有上次）');

  // 答对第 1 题 → 自动进第 2 题
  clickJudge(judgeKey(0));
  await waitFor(() => text().includes(`2 / ${judgeTotal}`), { label: '答对后自动进入第 2 题', timeout: 5000 });
  eq(doc.querySelectorAll('.sheet-cell.is-correct').length, 1, '答题卡第 1 格标成对');

  // 中途走开
  await navigate('#/banks', '题型构成');
  ok(true, '练习到一半走开了（去题库列表）');

  // 回来：应该先问一句
  await navigate(judgeUrl, practiceReady('判断题'), '回到判断题练习');
  const resumeBox = await waitFor(() => doc.querySelector('.modal'), { label: '回来时弹出「接着上次」' });
  has(resumeBox.textContent, '接着上次继续', '弹框给了「接着上次继续」');
  has(resumeBox.textContent, '从头开始', '弹框给了「从头开始」');
  has(resumeBox.textContent, '第 2 题', '弹框说清上次练到第几题');
  has(resumeBox.textContent, '已作答 1 题', '弹框说清这一组答了几题');

  // 选「接着上次继续」→ 落回第 2 题，第 1 题的判分也一起回来
  [...doc.querySelectorAll('.modal-foot button')].find((node) => node.textContent.includes('接着上次')).click();
  await waitFor(() => !doc.querySelector('.modal'), { label: '弹框关掉' });
  has(text(), `2 / ${judgeTotal}`, '接着上次：直接落回上次那一题');
  eq(doc.querySelectorAll('.sheet-cell.is-correct').length, 1, '接着上次：答题卡上那题的判分也回来了');
  doc.querySelectorAll('.sheet-cell')[0].click();
  await waitFor(() => doc.querySelector('.verdict'), { label: '翻回第 1 题能看到当初的判分', timeout: 3000 });
  has(text(), '答对了', '接着上次：之前答过的题连判分一起恢复，不是只跳到位置上');

  // 换成另一种练法不该串：单选题那组不认判断题的记录（此刻判断题的记录还活着）
  await navigate(`#/bank/${bankId}/practice?mode=type&type=single`, practiceReady('单选题'), '换成单选题练习');
  await tick(400);
  not(doc.querySelector('.modal'), '换一种练法时，不会把判断题的记录套过来');
  ok(doc.querySelectorAll('.sheet-cell').length > 2, '单选题这一组正常从第 1 题开局');

  // 再回来，这次点「从头开始」
  await navigate(judgeUrl, practiceReady('判断题'), '第二次回来');
  await waitFor(() => doc.querySelector('.modal'), { label: '第二次询问要不要接着上次' });
  [...doc.querySelectorAll('.modal-foot button')].find((node) => node.textContent.includes('从头开始')).click();
  await waitFor(() => !doc.querySelector('.modal'), { label: '弹框关掉' });
  has(text(), `1 / ${judgeTotal}`, '从头开始：回到第 1 题');
  eq(doc.querySelectorAll('.sheet-cell.is-correct').length, 0, '从头开始：这一组的判分显示清空了');

  // 选了「从头开始」那条记录就该没了，再进来不该再问一遍
  await navigate('#/banks', '题型构成');
  await navigate(judgeUrl, practiceReady('判断题'), '第三次进来');
  await tick(400);
  not(doc.querySelector('.modal'), '选了「从头开始」之后，再进来不会再问一遍');

  section('DOM：模拟考试组卷 → 交卷 → 成绩');
  await navigate(`#/bank/${bankId}/exam`, '试卷配置');
  has(text(), '多选题得分模式', '试卷配置有给分模式');
  has(text(), '题目乱序', '试卷配置有「题目乱序」开关');
  const inputs = [...doc.querySelectorAll('.input-num')];
  ok(inputs.length >= 4, '题型题数 / 分值输入框都在');
  const startButton = [...doc.querySelectorAll('button')].find((node) => node.textContent.includes('开始考试'));
  ok(startButton, '有「开始考试」按钮');
  startButton.click();
  await waitFor(() => window.location.hash.endsWith('/exam/run'), { label: '进入考试作答页', timeout: 6000 });
  await waitFor(() => doc.querySelector('.timer'), { label: '计时器出现' });
  ok(doc.querySelector('.sheet-cell'), '考试答题卡渲染出来了');
  await waitFor(() => doc.querySelector('.sheet-cell'), { label: '考试答题卡出现' });
  has(text(), '及格分', '考试页显示及格分');
  not((doc.querySelector('.qcard-head') || {}).textContent.includes('null'), '考试题头也没有 null 文本');

  // 随便答一题，然后交卷
  const examOptions = [...doc.querySelectorAll('.q-options .opt, .judge-btn')];
  if (examOptions.length) examOptions[0].click();
  await tick(120);
  const submitButton = [...doc.querySelectorAll('button')].find((node) => node.textContent.trim() === '交卷');
  ok(submitButton, '有「交卷」按钮');
  submitButton.click();
  await waitFor(() => doc.querySelector('.modal'), { label: '交卷确认弹窗' });
  const confirmButton = [...doc.querySelectorAll('.modal-foot button')].find((node) => node.textContent.includes('交卷'));
  ok(confirmButton, '确认弹窗里有「交卷」');
  confirmButton.click();
  await waitFor(() => window.location.hash.endsWith('/exam/result'), { label: '进入成绩页', timeout: 8000 });
  await waitFor(() => doc.querySelector('.score-ring'), { label: '成绩环渲染' });
  has(text(), '逐题回顾', '成绩页有逐题回顾');
  has(text(), '题型得分分布', '成绩页有题型分布');
  ok(doc.querySelector('.type-bar'), '题型分布条渲染出来了');
  const ring = doc.querySelector('.score-ring');
  not(ring.style.getPropertyValue('--pct') === '', '成绩环的百分比走了 CSS 自定义属性（--pct）');

  const reviewHead = doc.querySelector('.review-head');
  ok(reviewHead, '逐题回顾有条目');
  reviewHead.click();
  await tick(120);
  not(doc.querySelector('.review-body').hidden, '点开后能看到该题详情');

  section('DOM：错题本与试题管理');
  await navigate(`#/bank/${bankId}/wrong`, '错题分布');
  has(text(), '错题分布', '错题本有分布区');
  ok(doc.querySelector('.wrong-hero'), '红条统计渲染出来了');

  await navigate(`#/bank/${bankId}/manage`, '筛出');
  ok(doc.querySelector('.q-list-item'), '试题管理列出了一道道题');

  await navigate('#/banks', '题型构成');
  ok(doc.querySelector('table.table'), '题库列表是张表');

  section('DOM：粘贴导入（入库按钮必须一眼能看到）');
  await navigate('#/upload', '或者直接粘贴文本');
  const paste = doc.querySelector('.textarea');
  const bulk = [];
  for (let i = 1; i <= 8; i += 1) {
    bulk.push(`${i}. 第 ${i} 道单元测试题（ ）`, 'A. 甲', 'B. 乙', 'C. 丙', 'D. 丁', '答案：B', '');
  }
  paste.value = bulk.join('\n');
  const parseButton = [...doc.querySelectorAll('button')].find((node) => node.textContent.includes('解析这段文本'));
  parseButton.click();
  await waitFor(() => doc.body.textContent.includes('解析结果'), { label: '解析结果面板', timeout: 6000 });
  has(text(), '8 道题', '解析出 8 道题');

  const importBar = doc.querySelector('.import-bar');
  ok(importBar, '解析结果里有醒目的入库动作条');
  const importNew = [...doc.querySelectorAll('button')].find((node) => node.textContent.includes('导入为新题库'));
  ok(importNew, '有「导入为新题库」按钮');
  ok(
    importBar && importBar.compareDocumentPosition(importNew) & window.Node.DOCUMENT_POSITION_CONTAINED_BY,
    '入库按钮就在动作条里（不是被塞在预览下面）',
  );
  has(text(), '还没有写进题库', '明确告诉用户「现在还没入库」');

  const previewItems = doc.querySelectorAll('.preview-item');
  eq(previewItems.length, 5, '预览默认只展示 5 条，不把按钮挤到屏幕外');
  const expand = [...doc.querySelectorAll('button')].find((node) => node.textContent.includes('展开更多预览'));
  ok(expand, '有「展开更多预览」按钮');
  expand.click();
  await tick(120);
  eq(doc.querySelectorAll('.preview-item').length, 8, '展开后能看到全部预览');

  section('DOM：真的点一下入库，题库要出现在列表里');
  importNew.click();
  await waitFor(() => window.location.hash.includes('/bank/bk_'), { label: '导入后跳到题库详情', timeout: 8000 });
  await tick(300);
  has(text(), '专项练习', '跳进的是题库详情页');
  const importedName = doc.querySelector('.bank-hero h1');
  ok(importedName, '题库详情有标题');
  await navigate('#/banks', '题型构成');
  const bankRows = [...doc.querySelectorAll('.table tbody tr')];
  eq(bankRows.length, 2, '我的题库里现在有 2 个题库（演示 + 刚导入的）');
  has(text(), '粘贴导入', '刚导入的题库出现在列表里');

  section('DOM：追加到已有题库');
  await navigate(`#/bank/${bankId}/upload`, '追加题目');
  has(text(), '追加到「', '进的是「追加」模式');
  const paste2 = doc.querySelector('.textarea');
  paste2.value = '1. 追加的一道题（ ）\nA. 甲\nB. 乙\n答案：A';
  const parseButton2 = [...doc.querySelectorAll('button')].find((node) => node.textContent.includes('解析这段文本'));
  parseButton2.click();
  await waitFor(() => doc.body.textContent.includes('解析结果'), { label: '追加解析结果', timeout: 6000 });
  has(text(), '确认后追加进题库', '动作条说的是追加');
  const appendButton = [...doc.querySelectorAll('.import-bar button')].find((node) => node.textContent.includes('追加到「'));
  ok(appendButton, '动作条里有追加按钮');
  appendButton.click();
  await waitFor(() => window.location.hash.includes('/bank/bk_'), { label: '追加后回题库', timeout: 8000 });
  await tick(300);
  has(text(), '49', '追加后题量从 48 变成 49');

  section('DOM：账号 —— 游客看全部，登录后只看自己的');
  await navigate('#/banks', '题型构成');
  has(text(), '游客模式', '顶栏显示当前是游客');
  has(text(), '能看到全部', '列表上方说明游客能看到全部题库');

  // 用「另一个浏览器」造一个属于别人的题库（自带 Cookie 罐）
  const otherJar = new Map();
  const otherCall = async (pathName, { method = 'GET', body } = {}) => {
    const headers = {};
    if (otherJar.size) headers.cookie = [...otherJar].map(([key, value]) => `${key}=${value}`).join('; ');
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(new URL(pathName, baseUrl), { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    for (const line of (typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [])) {
      const [pair] = line.split(';');
      const at = pair.indexOf('=');
      const key = pair.slice(0, at).trim();
      const value = pair.slice(at + 1).trim();
      if (!value || /max-age=0/i.test(line)) otherJar.delete(key);
      else otherJar.set(key, value);
    }
    const raw = await res.text();
    return { status: res.status, data: raw ? JSON.parse(raw) : null };
  };
  await otherCall('/api/auth/register', { method: 'POST', body: { name: '隔壁老王', password: 'laowang123' } });
  const otherBank = await otherCall('/api/banks', { method: 'POST', body: { name: '老王的私房题库' } });
  eq(otherBank.status, 200, '隔壁老王建了一个题库');
  const otherBankId = otherBank.data.bank.id;

  window.App.render();
  await waitFor(() => text().includes('老王的私房题库'), { label: '游客能看到老王的题库' });
  ok(true, '游客的列表里出现了别人的题库（需求：不登录能看全部）');

  // 在页面上注册并登录
  const loginButton = [...doc.querySelectorAll('#auth-slot button')].find((node) => node.textContent.trim() === '登录');
  ok(loginButton, '顶栏有「登录」按钮');
  loginButton.click();
  await waitFor(() => doc.querySelector('.modal'), { label: '登录弹窗' });
  has(doc.querySelector('.modal').textContent, '登录后只显示你自己上传的题库', '弹窗里说清了权限差别');

  const toRegister = [...doc.querySelectorAll('.modal button')].find((node) => node.textContent.trim() === '去注册');
  ok(toRegister, '有「去注册」入口');
  toRegister.click();
  await waitFor(() => (doc.querySelector('.modal-head h3') || {}).textContent === '注册', { label: '切到注册弹窗' });

  const modalInputs = [...doc.querySelectorAll('.modal input')];
  eq(modalInputs.length >= 3, true, '注册表单有名字 / 密码 / 确认密码');
  modalInputs[0].value = '我自己';
  modalInputs[1].value = 'my-password-1';
  modalInputs[2].value = 'my-password-1';
  const registerButton = [...doc.querySelectorAll('.modal-foot button')].find((node) => node.textContent.includes('注册并登录'));
  ok(registerButton, '有「注册并登录」按钮');
  registerButton.click();
  await waitFor(() => text().includes('我自己'), { label: '登录后顶栏显示名字', timeout: 8000 });
  has(text(), '我自己', '顶栏显示当前登录的用户名');
  not(doc.querySelector('.modal'), '注册成功后弹窗关掉了');

  // 登录后一律回首页：刚才停在 #/banks，现在应该被带回 #/
  // 等页面内容，而不是只等 hash：hash 是同步改的，重画要下一拍，只等 hash 会抢跑
  await waitFor(() => text().includes('本地题库 · 不联网也能刷'), { label: '登录后回到首页', timeout: 8000 });
  eq(window.location.hash, '#/', '登录后回到首页（不管刚才在哪一页）');
  has(text(), '本地题库 · 不联网也能刷', '首页内容确实画出来了');

  await navigate('#/banks', '题型构成');
  await waitFor(() => text().includes('游客模式') === false, { label: '身份说明换成登录态' });
  has(text(), '只显示你自己的题库', '列表上方说明只显示自己的');
  not(text().includes('老王的私房题库'), '登录后看不到别人的题库了');
  ok(text().includes('研发工程师'), '但自己（无主）的题库还能看到');

  // 退出登录 → 又变回游客，能看到全部
  const logoutButton = [...doc.querySelectorAll('#auth-slot button')].find((node) => node.textContent.trim() === '退出');
  ok(logoutButton, '顶栏有「退出」按钮');
  logoutButton.click();
  await waitFor(() => text().includes('游客模式'), { label: '退出后回到游客模式', timeout: 8000 });
  window.App.render();
  await waitFor(() => text().includes('老王的私房题库'), { label: '退出后又能看到全部', timeout: 8000 });
  ok(true, '退出登录后又能看到全部题库');

  section('DOM：偏好跟着账号走 —— A 设的乱序不会串给 B');
  const slotText = () => (doc.querySelector('#auth-slot') || {}).textContent || '';
  const modalButton = (word) => [...doc.querySelectorAll('.modal-foot button')].find((node) => node.textContent.includes(word));
  const practiceLoaded = () => Boolean(doc.querySelector('.session-title')) && doc.querySelectorAll('.sheet-cell').length > 0;
  const openPractice = async () => {
    await navigate(`#/bank/${bankId}/practice?mode=sequential`, practiceLoaded, '练习页就绪');
    await tick(120); // 等可能存在的第二次重渲染把 DOM 换完，别抓着旧节点
  };

  /** 点顶栏「退出」。正在答题时会先弹确认框，默认点「退出登录」确认 */
  const logoutIfNeeded = async () => {
    const button = [...doc.querySelectorAll('#auth-slot button')].find((node) => node.textContent.trim() === '退出');
    if (!button) return 'none';
    button.click();
    await tick(150); // 确认框是异步弹出来的，给它一拍
    const confirmButton = modalButton('退出登录');
    if (doc.querySelector('.modal') && confirmButton) confirmButton.click();
    // 只认顶栏，不认整页文字：退出成功的提示条里也有「游客模式」四个字（踩过一次）
    await waitFor(() => slotText().includes('游客'), { label: '退出登录', timeout: 8000 });
    return 'done';
  };
  const loginAs = async (name, password) => {
    await logoutIfNeeded();
    const openButton = [...doc.querySelectorAll('#auth-slot button')].find((node) => node.textContent.trim() === '登录');
    ok(openButton, `顶栏有「登录」按钮（用来换成 ${name}）`);
    openButton.click();
    await waitFor(() => doc.querySelector('.modal'), { label: '登录弹窗' });
    const fields = [...doc.querySelectorAll('.modal input')];
    ok(fields.length >= 2, '登录弹窗有名字和密码两栏');
    fields[0].value = name;
    fields[1].value = password;
    const submit = [...doc.querySelectorAll('.modal-foot button')].find((node) => node.textContent.trim() === '登录');
    ok(submit, '弹窗里有「登录」按钮');
    submit.click();
    await waitFor(() => !doc.querySelector('.modal') && slotText().includes(name), { label: `登录成 ${name}`, timeout: 8000 });
  };

  const orderSelect = () => [...doc.querySelectorAll('.scope-row select')][1];
  const setOrder = async (value) => {
    const select = orderSelect();
    select.value = value;
    select.dispatchEvent(new window.Event('change'));
    const wantShuffle = value === 'shuffle';
    await waitFor(() => sessionTitle().includes('乱序') === wantShuffle, { label: `出题顺序切到 ${value}`, timeout: 8000 });
  };
  const prefAt = (base, scope) => {
    try {
      return JSON.parse(window.localStorage.getItem(`zhujuan.${base}@${scope}`) || 'null');
    } catch {
      return null;
    }
  };
  const myPref = (base) => prefAt(base, window.Auth.scopeKey());

  // 游客档：把「出题顺序」设成题型内乱序
  await openPractice();
  eq(window.Auth.scopeKey(), 'guest', '没登录时偏好档叫 guest');
  await setOrder('shuffle');
  eq((myPref('practiceSettings.v4') || {}).shuffleQuestions, true, '游客的乱序偏好写进 @guest 这一档');

  // 换成「我自己」：登录后要先回首页，他自己的档也不该继承游客的乱序
  await loginAs('我自己', 'my-password-1');
  eq(window.location.hash, '#/', '登录后回到首页，不留在上一个身份的答题页');
  const myScope = window.Auth.scopeKey();
  eq(myScope, `u_${window.Auth.state.actor.id}`, '登录后偏好档换成账号自己的（u_<id>）');

  // 打开一个别人的题库：错误页要说人话，不能只说「不存在」（服务端为了不变成探测器，回的就是 404）
  await navigate(`#/bank/${otherBankId}`, '这个页面没打开', '打开别人的题库');
  has(text(), '不在「我自己」名下', '错误页点明可能是账号不对，而不只是「不存在」');
  has(text(), '游客能看到全部题库', '给出「退出登录就能看到」这条活路');

  await openPractice();
  not(sessionTitle().includes('乱序'), '登录后用的是自己那一档：游客的乱序没有带过来');
  eq((myPref('practiceSettings.v4') || {}).shuffleQuestions, undefined, '新账号的档是空的（不去抄游客那份）');
  eq((prefAt('practiceSettings.v4', 'guest') || {}).shuffleQuestions, true, '游客那份也没被登录账号改掉');

  // 把「我」的档设成乱序，顺便把护眼模式打开
  await setOrder('shuffle');
  eq((myPref('practiceSettings.v4') || {}).shuffleQuestions, true, '「我自己」的乱序记在 u_<id> 档里');
  const eyeRow = () => [...doc.querySelectorAll('.setting-item')].find((row) => row.textContent.includes('护眼模式'));
  ok(eyeRow(), '设置面板里有护眼模式');
  eyeRow().querySelector('input').click();
  await waitFor(() => doc.body.classList.contains('eye-care'), { label: '护眼模式打开' });
  eq((myPref('eyeCare') || false), true, '护眼模式也记在账号自己的档里');

  // 换成「隔壁老王」：他从没设过，看到的必须是默认（顺序、不开护眼）
  await loginAs('隔壁老王', 'laowang123');
  eq(window.Auth.scopeKey() === myScope, false, '换人之后偏好档也换了');
  eq(doc.body.classList.contains('eye-care'), false, 'A 的护眼模式没有串到 B 头上');
  await openPractice();
  not(sessionTitle().includes('乱序'), 'A 设的乱序没有串到 B 头上');
  eq((myPref('practiceSettings.v4') || {}).shuffleQuestions, undefined, 'B 的档还是空的');

  // 换回「我自己」：他自己的乱序和护眼都还在
  await loginAs('我自己', 'my-password-1');
  eq(doc.body.classList.contains('eye-care'), true, '换回 A，护眼模式也回到他自己的设置');
  await openPractice();
  has(sessionTitle(), '乱序', '换回 A，A 自己的乱序还在（没被 B 覆盖）');

  section('DOM：正在答题时点「退出」要先问一句');
  eq(window.ui.isAnsweringHash('#/bank/bk_1/practice?mode=sequential'), true, '练习页算「正在答题」');
  eq(window.ui.isAnsweringHash('#/bank/bk_1/exam/run'), true, '考试作答页算「正在答题」');
  eq(window.ui.isAnsweringHash('#/bank/bk_1'), false, '题库详情页不算');
  eq(window.ui.isAnsweringHash('#/banks'), false, '题库列表不算');
  eq(window.ui.isAnsweringHash(''), false, '空路由不算');

  ok(slotText().includes('我自己'), '此刻是登录状态，且停在答题页');
  [...doc.querySelectorAll('#auth-slot button')].find((node) => node.textContent.trim() === '退出').click();
  await waitFor(() => doc.querySelector('.modal'), { label: '答题中退出弹出确认框', timeout: 4000 });
  const askText = doc.querySelector('.modal').textContent;
  has(askText, '正在答题', '确认框标题说明现在在答题');
  has(askText, '退出登录', '给了「退出登录」按钮');
  ok(modalButton('继续答题'), '给了「继续答题」这个取消按钮');
  ok(slotText().includes('我自己'), '确认之前还没退出登录');

  // 点「继续答题」→ 什么都别发生
  modalButton('继续答题').click();
  await waitFor(() => !doc.querySelector('.modal'), { label: '确认框关掉' });
  ok(slotText().includes('我自己'), '点取消之后还是登录状态，没被踢走');
  ok(window.location.hash.includes('/practice'), '点取消之后还停在答题页');
  has(sessionTitle(), '乱序', '答题现场没被动过');

  // 再来一次，这回确认退出 → 变游客 + 回首页
  eq(await logoutIfNeeded(), 'done', '确认之后退出成功');
  ok(slotText().includes('游客'), '退出后变回游客');
  ok(window.location.hash === '#/' || window.location.hash === '', '从答题页退出后回到首页');
  ok(!window.ui.isAnsweringHash(window.location.hash), '确实离开了答题页');

  section('DOM：双击 index.html（file://）给的是指引，不是白屏');
  const filePage = html.replace(/<script[\s\S]*?<\/script>/g, '');
  const fileDom = new JSDOM(filePage, { url: 'file:///D:/exam-sim/index.html', pretendToBeVisual: true, runScripts: 'dangerously' });
  const fileWindow = fileDom.window;
  let unwantedRequest = false;
  fileWindow.fetch = () => {
    unwantedRequest = true;
    throw new Error('file:// 下不该发接口请求');
  };
  fileWindow.Element.prototype.scrollIntoView = () => {};
  for (const file of scripts) fileWindow.eval(fs.readFileSync(path.join(ROOT, file), 'utf8'));
  fileWindow.document.dispatchEvent(new fileWindow.Event('DOMContentLoaded'));
  await tick(150);

  const fileMain = fileWindow.document.getElementById('main').textContent.replace(/\s+/g, ' ');
  eq(fileWindow.App.isFileProtocol(), true, '认出了 file:// 协议');
  has(fileMain, '启动考试模拟台', '提示双击启动脚本');
  has(fileMain, 'node server.js', '也给了命令行写法');
  has(fileMain, '127.0.0.1:5280', '给出正确地址');
  not(fileMain.includes('正在打开卷子'), '不是白屏，也不是卡在加载中');
  not(unwantedRequest, '没有盲目去发接口请求');
  fileWindow.close();
}

async function main() {
  if (!JSDOM) {
    console.log('\n（没装 jsdom，跳过 DOM 集成段。要跑：npm i --no-save jsdom，然后 NODE_PATH 指过去）');
    done('ui');
    return;
  }
  try {
    await runDom();
  } catch (err) {
    ok(false, `DOM 集成段崩了：${err.message}`);
  }
  done('ui');
}

main();
