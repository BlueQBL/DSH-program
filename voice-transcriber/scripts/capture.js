/*!
 * 拾音 · 语音转写台 —— 界面自检 / 截图（scripts/capture.js）
 *
 * 起「假上游 + 应用」两个进程，用无头浏览器把界面按几种状态真的点出来、拍下来。
 *
 * 为什么非要用真浏览器点：录音这一套（getUserMedia → MediaRecorder → 本地转 WAV →
 * 上传 → 落库 → 画布波形）全是浏览器 API，读代码看不出「点了到底有没有反应」。
 * 麦克风用 Chrome 的假设备（--use-fake-device-for-media-stream），所以既能测到
 * 真实的录音链路，又不需要人和麦克风。
 *
 * 上游默认用本地假服务（scripts/fake-upstream.js）：不花钱、文本固定、截图可比。
 *
 * 用法：
 *   node scripts/capture.js            # 拍全部状态
 *   node scripts/capture.js done       # 只拍一种
 *
 * 产物在 .screens/（已在 .gitignore 里）。
 */
'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, '.screens');

const VIEWPORTS = [
  { name: 'desktop', width: 1440, height: 980 },
  { name: 'mobile', width: 414, height: 900 },
];

const CHROME_CANDIDATES = [
  path.join(process.env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe'),
  path.join(process.env.ProgramFiles || '', 'Google/Chrome/Application/chrome.exe'),
  path.join(process.env['ProgramFiles(x86)'] || '', 'Google/Chrome/Application/chrome.exe'),
  path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft/Edge/Application/msedge.exe'),
  path.join(process.env.ProgramFiles || '', 'Microsoft/Edge/Application/msedge.exe'),
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
];

function findBrowser() {
  const hit = CHROME_CANDIDATES.find((p) => p && fs.existsSync(p));
  if (!hit) throw new Error('没有找到 Chrome 或 Edge，无法截图');
  return hit;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function killTree(child) {
  if (!child || child.killed) return;
  try {
    child.kill('SIGTERM');
  } catch {
    /* ignore */
  }
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }).on('error', () => {});
    } catch {
      /* ignore */
    }
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    const req = require('node:http').get(url, { timeout: 2000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('超时')));
  });
}

async function waitForHttp(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      return await getJson(url);
    } catch (err) {
      last = err;
      await wait(200);
    }
  }
  throw new Error('等不到 ' + url + (last ? `（${last.message}）` : ''));
}

/* ── 极简 CDP 客户端（用 Node 自带的 WebSocket，不装 puppeteer） ── */
function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const pending = new Map();
    let seq = 0;
    ws.addEventListener('open', () =>
      resolve({
        send(method, params) {
          seq += 1;
          const id = seq;
          return new Promise((res, rej) => {
            pending.set(id, { res, rej });
            ws.send(JSON.stringify({ id, method, params: params || {} }));
            setTimeout(() => {
              if (pending.has(id)) {
                pending.delete(id);
                rej(new Error(method + ' 超时'));
              }
            }, 30000);
          });
        },
        close() {
          ws.close();
        },
      })
    );
    ws.addEventListener('error', () => reject(new Error('连不上浏览器调试端口')));
    ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data));
      } catch {
        return;
      }
      if (msg.id && pending.has(msg.id)) {
        const hit = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) hit.rej(new Error(msg.error.message || '浏览器报错'));
        else hit.res(msg.result);
      }
    });
  });
}

/* ── 要拍的几个状态 ─────────────────────────────────────── */

/**
 * 保证稿子里有东西。
 *
 * 每一格都是**新开的浏览器**（新 profile、空 localStorage、空编辑器），
 * 所以「关键词 / 说话人 / 字幕」这几格一开始编辑器是空的 ——
 * 而它们的按钮在空稿子上是禁用的（这是对的，没东西可分析）。
 * 这里先从留档抽屉载入一条（前面几格录下来的），没有就现录一条。
 * 这样每一格既能跟着跑，也能单独跑（node scripts/capture.js keywords）。
 */
async function ensureDraft(api) {
  const have = await api.evaluate('document.getElementById("editor").value.trim().length');
  if (have > 0) return;

  await api.evaluate('document.getElementById("open-history").click(); true');
  await wait(700);
  const cards = await api.evaluate('document.querySelectorAll(".hist [data-action=open]").length');
  if (cards > 0) {
    await api.evaluate('document.querySelector(".hist [data-action=open]").click(); true');
    await api.waitFor('document.getElementById("editor").value.length > 0', 15000, '载入到稿子');
    await wait(500);
    return;
  }

  // 留档里一条都没有（这一格被单独跑）：先关掉抽屉，录一段出来
  await api.evaluate('document.getElementById("close-history").click(); true');
  await wait(250);
  await api.evaluate('document.getElementById("rec-key").click(); true');
  await api.waitFor('document.getElementById("tape").dataset.phase === "recording"', 15000, '开始录音');
  await wait(1600);
  await api.evaluate('document.getElementById("rec-key").click(); true');
  await api.waitFor('document.getElementById("tape").dataset.phase === "done"', 60000, '转写完成');
  await wait(500);
}

/**
 * 截图里注册用的账号名。
 *
 * 带随机后缀：同一个 data 目录里会注册好几次（两个视口 + 单独跑那一格），
 * 固定名字第二次就会被「这个名字已经有人用了」拦下来 —— 那不是 bug，是设计。
 */
function shotUserName(narrow) {
  return `截图${narrow ? 'm' : 'd'}${Math.random().toString(36).slice(2, 5)}`;
}

/** 留档里一条都没有就现录一条（某一格被单独跑的时候靠它兜底） */
async function seedIfEmpty(api) {
  const total = Number(await api.evaluate('document.getElementById("history-count").textContent'));
  if (total > 0) return;
  await api.evaluate('document.getElementById("rec-key").click(); true');
  await api.waitFor('document.getElementById("tape").dataset.phase === "recording"', 15000, '开始录音');
  await wait(1600);
  await api.evaluate('document.getElementById("rec-key").click(); true');
  await api.waitFor('document.getElementById("tape").dataset.phase === "done"', 60000, '转写完成');
  await wait(500);
}

const SCENES = {
  idle: {
    label: '待机',
    full: true,
    async run() {},
  },
  recording: {
    label: '录音中',
    full: false,
    async run(api) {
      await api.evaluate('document.getElementById("rec-key").click(); true');
      await api.waitFor('document.getElementById("tape").dataset.phase === "recording"', 15000, '开始录音');
      await wait(2200); // 让波形真的画出点东西来
    },
  },
  done: {
    label: '转写完成',
    full: false,
    async run(api) {
      await api.evaluate('document.getElementById("rec-key").click(); true');
      await api.waitFor('document.getElementById("tape").dataset.phase === "recording"', 15000, '开始录音');
      await wait(1800);
      await api.evaluate('document.getElementById("rec-key").click(); true');
      await api.waitFor('document.getElementById("tape").dataset.phase === "done"', 40000, '转写完成');
      await wait(700);

      /**
       * 「开一条新的」在**刚转完**的时候就得在。
       *
       * 这一条是被用户报回来的：「按钮没了，没法新开一个，只能点录音」。
       * 原因很具体：以前这个键只在「从留档载入一条」之后才出现（那行代码藏在
       * loadRecordIntoEditor 里），于是刚录完、正看着稿子的时候反而没有 ——
       * 想新开一条只能去按录音键，那不是新开，那是接着录。
       * 现在判据改成「稿子里有字就该在」，这里钉住它。
       */
      const newBtn = await api.evaluate('!document.getElementById("new-session").hidden');
      if (!newBtn) throw new Error('转完之后「开一条新的」没出现 —— 用户就只能去按录音键了');
    },
  },
  drawer: {
    label: '留档抽屉',
    full: false,
    async run(api) {
      // 这一格要能看到卡片才有意义 —— 单独跑这一格时留档可能是空的，先录一条
      await seedIfEmpty(api);
      await api.evaluate('document.getElementById("open-history").click(); true');
      await api.waitFor('document.querySelectorAll(".hist").length > 0', 15000, '留档列表');
      await wait(500);
      // 有录音的卡片就该有「只删录音」那个键（没录音的不该有）—— 顺手钉住
      const mismatch = await api.evaluate(`(() => {
        const cards = [...document.querySelectorAll('.hist')];
        return cards.filter((c) => {
          const hasAudio = Boolean(c.querySelector('audio'));
          const hasBtn = Boolean(c.querySelector('[data-action=drop-audio]'));
          return hasAudio !== hasBtn;
        }).length;
      })()`);
      if (mismatch > 0) throw new Error(`有 ${mismatch} 张卡片的录音播放器和「只删录音」按钮对不上`);
    },
  },
  /**
   * 「关得掉吗」——专门的一格。
   *
   * 这一格是被一个真 bug 逼出来的：抽屉 `.drawer` 的 CSS 写了 `display: flex`，
   * 而浏览器给 `[hidden]` 的默认 `display: none` 在用户代理样式表里，压不过作者样式 ——
   * 于是 `drawer.hidden = true` 完全没反应，留档抽屉永远挂在页面右边，点 × 也关不掉。
   *
   * 当时的截图自检没发现：它只检查「点开之后有没有内容」，没检查「关掉之后还在不在」。
   * 所以这里把「关」也变成一条硬断言，并且拍一张关掉之后的图。
   */
  'drawer-closed': {
    label: '关掉抽屉',
    full: false,
    async run(api) {
      const open = 'document.getElementById("open-history").click(); true';
      await api.evaluate(open);
      await api.waitFor('document.getElementById("history-drawer").hidden === false', 10000, '抽屉打开');
      await wait(300);

      await api.evaluate('document.getElementById("close-history").click(); true');
      await wait(400);
      const afterX = await api.evaluate(
        'JSON.stringify({ h: document.getElementById("history-drawer").hidden, d: getComputedStyle(document.getElementById("history-drawer")).display, w: Math.round(document.getElementById("history-drawer").getBoundingClientRect().width) })'
      );
      const x = JSON.parse(afterX);
      if (!x.h || x.d !== 'none' || x.w !== 0) throw new Error(`点 × 之后抽屉还在：${afterX}`);

      // Esc 也要能关
      await api.evaluate(open);
      await api.waitFor('document.getElementById("history-drawer").hidden === false', 10000, '抽屉再打开');
      await api.evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); true');
      await wait(400);
      const afterEsc = await api.evaluate(
        'JSON.stringify({ h: document.getElementById("history-drawer").hidden, d: getComputedStyle(document.getElementById("history-drawer")).display })'
      );
      const esc = JSON.parse(afterEsc);
      if (!esc.h || esc.d !== 'none') throw new Error(`按 Esc 之后抽屉还在：${afterEsc}`);
    },
  },
  verified: {
    label: '检测模型',
    full: false,
    async run(api) {
      await api.evaluate('document.getElementById("verify-model").click(); true');
      await api.waitFor('document.getElementById("toast").hidden === false', 30000, '检测结果吐司');
      await wait(400);
    },
  },
  /**
   * 「开一条新的」必须把录音台清零。
   *
   * 也是被一个真 bug 逼出来的：点了「开一条新的」之后，稿子清空了，
   * 但录音台的计时器还挂着上一次录的时长、波形也还留着 —— 看着像按钮没生效。
   * 这里把「载入一条留档 → 点开一条新的 → 计时必须是 0:00」钉成硬断言。
   */
  'new-session': {
    label: '开一条新的',
    full: false,
    async run(api) {
      // 这一格要能单独跑（脚本可以只拍一格），所以先确保留档里有一条可载入的
      const have = await api.evaluate('document.getElementById("history-count").textContent');
      if (have === '0') {
        await api.evaluate('document.getElementById("rec-key").click(); true');
        await api.waitFor('document.getElementById("tape").dataset.phase === "recording"', 15000, '开始录音');
        await wait(1800);
        await api.evaluate('document.getElementById("rec-key").click(); true');
        await api.waitFor('["done","error"].includes(document.getElementById("tape").dataset.phase)', 40000, '转写完成');
        await wait(500);
      }

      await api.evaluate('document.getElementById("open-history").click(); true');
      await api.waitFor('document.querySelectorAll(".hist [data-action=open]").length > 0', 15000, '留档里有可载入的');
      await api.evaluate('document.querySelector(".hist [data-action=open]").click(); true');
      await api.waitFor('document.getElementById("editor").value.length > 0', 10000, '载入到稿子');
      await wait(300);

      const loaded = JSON.parse(
        await api.evaluate(
          'JSON.stringify({ timer: document.getElementById("timer").textContent, editor: document.getElementById("editor").value.length, newBtn: !document.getElementById("new-session").hidden })'
        )
      );
      if (loaded.timer === '0:00') throw new Error('这一格要先录一段有时长的，才测得出「有没有清零」');
      if (!loaded.newBtn) throw new Error('载入留档之后「开一条新的」没出现');

      await api.evaluate('document.getElementById("new-session").click(); true');
      await wait(400);
      const after = JSON.parse(
        await api.evaluate(
          'JSON.stringify({ timer: document.getElementById("timer").textContent, phase: document.getElementById("tape").dataset.phase, editor: document.getElementById("editor").value, factAudio: document.getElementById("fact-audio").textContent, factModel: document.getElementById("fact-model").textContent, factSaved: document.getElementById("fact-saved").textContent, newBtn: !document.getElementById("new-session").hidden, state: document.getElementById("rec-state").textContent, discard: !document.getElementById("discard-audio").hidden })'
        )
      );
      const wrong = Object.entries({
        计时器是上次的时间: after.timer !== '0:00',
        状态没回待机: after.phase !== 'idle',
        稿子没清空: after.editor !== '',
        这段录音那格没清: after.factAudio !== '还没有录音',
        谁转的那格没清: after.factModel !== '—',
        写进留档那格没清: after.factSaved !== '—',
        开一条新的那个按钮还显示着: after.newBtn,
        状态字不是STANDBY: after.state !== 'STANDBY',
        丢弃按钮还显示着: after.discard,
      })
        .filter(([, bad]) => bad)
        .map(([name]) => name);
      if (wrong.length) throw new Error('开一条新的之后没清干净：' + wrong.join('、') + ' → ' + JSON.stringify(after));
    },
  },
  /**
   * 「删掉这条」：转写完那个键要真的删得掉留档。
   *
   * 这是「丢弃了为啥还在留档里」那个困惑的落地检查：
   *   ① 转写成功后，键上的字必须是「删掉这条」而不是「丢弃这段录音」
   *   ② 点了（确认框当成同意）之后：稿子清空、录音台清零、留档数少 1
   *   ③ 关键：接着在稿子里打一个字，留档数**不能**又涨回去
   *      —— saveDraft 里有「PATCH 404 → 重新建一条」的兜底，稿子没解绑就会自己复活
   */
  'delete-record': {
    label: '删掉这条',
    full: false,
    async run(api) {
      // 录一段（这一格也要能单独跑）
      await api.evaluate('document.getElementById("rec-key").click(); true');
      await api.waitFor('document.getElementById("tape").dataset.phase === "recording"', 15000, '开始录音');
      await wait(1800);
      await api.evaluate('document.getElementById("rec-key").click(); true');
      await api.waitFor('document.getElementById("tape").dataset.phase === "done"', 40000, '转写完成');
      await wait(400);

      const label = await api.evaluate('document.getElementById("discard-audio").textContent');
      if (label !== '删掉这条') throw new Error(`落档之后那个键还写着「${label}」—— 名字和它该做的事对不上`);

      const before = Number(await api.evaluate('document.getElementById("history-count").textContent'));
      // 无头浏览器里 confirm 会当成取消，这里把它当成「确认」
      await api.evaluate('window.confirm = () => true; true');
      await api.evaluate('document.getElementById("discard-audio").click(); true');
      await api.waitFor('document.getElementById("editor").value === ""', 15000, '稿子清空');
      await wait(700);

      const after = JSON.parse(
        await api.evaluate(
          'JSON.stringify({ count: Number(document.getElementById("history-count").textContent), timer: document.getElementById("timer").textContent, phase: document.getElementById("tape").dataset.phase, factSaved: document.getElementById("fact-saved").textContent, factModel: document.getElementById("fact-model").textContent, factAudio: document.getElementById("fact-audio").textContent })'
        )
      );
      const wrong = Object.entries({
        留档数没少: after.count !== before - 1,
        计时器没清零: after.timer !== '0:00',
        状态没回待机: after.phase !== 'idle',
        写进留档那格没清: after.factSaved !== '—',
        谁转的那格没清: after.factModel !== '—',
        这段录音那格没清: after.factAudio !== '还没有录音',
      })
        .filter(([, bad]) => bad)
        .map(([name]) => name);
      if (wrong.length) throw new Error('删掉这条之后没清干净：' + wrong.join('、') + ' → ' + JSON.stringify({ before, after }));

      // ③ 复活检查：在空稿子里打一个字，留档数不能再涨
      await api.evaluate(`(() => {
        const box = document.getElementById('editor');
        box.value = 'x';
        box.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`);
      await wait(1600); // 等自动保存那 0.9 秒过去
      const revived = Number(await api.evaluate('document.getElementById("history-count").textContent'));
      if (revived !== after.count) {
        throw new Error(`删掉的记录自己复活了：改一个字之后留档从 ${after.count} 变回 ${revived}`);
      }

      // 收尾：把测试打的那个字清掉，免得留给下一格
      await api.evaluate(`(() => {
        const box = document.getElementById('editor');
        box.value = '';
        box.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`);
      await wait(300);
    },
  },
  /**
   * 「边说边识别」：录的时候字要真的滚出来。
   *
   * 这一格钉的是三件事：
   *   ① 录到一半时 #live-text 里已经有字（不是等停下才有）
   *   ② 停下来之后那条实时条要收起来（不然它会一直挂着「定稿中」）
   *   ③ 最终稿是**整段重转**来的，跟预览那条分开
   */
  streaming: {
    label: '边说边识别',
    full: false,
    async run(api) {
      const enabled = await api.evaluate('document.getElementById("stream-toggle").disabled');
      if (enabled) throw new Error('假上游是 live 的，边说边识别不该是禁用的');
      await api.evaluate('document.getElementById("stream-toggle").click(); true');
      const pressed = await api.evaluate('document.getElementById("stream-toggle").getAttribute("aria-pressed")');
      if (pressed !== 'true') throw new Error(`点了边说边识别，aria-pressed 还是 ${pressed}`);

      await api.evaluate('document.getElementById("rec-key").click(); true');
      await api.waitFor('document.getElementById("tape").dataset.phase === "recording"', 15000, '开始录音');
      // 等字滚出来：分块要攒够 1.6 秒才发，发出去还要等上游回
      await api.waitFor('document.getElementById("live-text").textContent.length > 0', 45000, '实时文字滚出来');
      const during = JSON.parse(
        await api.evaluate(
          'JSON.stringify({ hidden: document.getElementById("livebar").hidden, text: document.getElementById("live-text").textContent.slice(0, 40), tag: document.getElementById("livebar-tag").textContent })'
        )
      );
      if (during.hidden) throw new Error('实时条没显示出来');
      if (during.tag !== '实时') throw new Error(`实时条的标签写着「${during.tag}」`);

      // 停下来：实时条必须收起来，稿子里要有最终稿
      await api.evaluate('document.getElementById("rec-key").click(); true');
      await api.waitFor('document.getElementById("tape").dataset.phase === "done"', 60000, '转写完成');
      await wait(500);
      const after = JSON.parse(
        await api.evaluate(
          'JSON.stringify({ hidden: document.getElementById("livebar").hidden, editor: document.getElementById("editor").value.length })'
        )
      );
      if (!after.hidden) throw new Error('停下之后实时条还挂着');
      if (after.editor === 0) throw new Error('最终稿没落到编辑器里');
    },
  },
  /**
   * 译文：识别完自动翻。
   *
   * 钉住「自动翻译开着 → 转完就有译文，而且页签角标写得出来」。
   * 假上游的「翻译」就是给原文加个【英语】前缀，所以能直接断言它真的调到了对话模型。
   */
  translated: {
    label: '自动翻译',
    full: false,
    async run(api) {
      await api.evaluate('document.getElementById("rec-key").click(); true');
      await api.waitFor('document.getElementById("tape").dataset.phase === "recording"', 15000, '开始录音');
      await wait(1600);
      await api.evaluate('document.getElementById("rec-key").click(); true');
      await api.waitFor('document.getElementById("tape").dataset.phase === "done"', 60000, '转写完成');
      await api.waitFor('document.getElementById("tab-translation-badge").hidden === false', 40000, '译文角标亮起来');
      await wait(400);

      await api.evaluate('document.getElementById("tab-translation").click(); true');
      await wait(300);
      const seen = JSON.parse(
        await api.evaluate(
          'JSON.stringify({ value: document.getElementById("translation-text").value.slice(0, 40), count: document.getElementById("translation-count").textContent, note: document.getElementById("translation-note").textContent, paneShown: document.getElementById("pane-translation").hidden === false, textPaneHidden: document.getElementById("pane-text").hidden })'
        )
      );
      if (!seen.value) throw new Error('译文页签里没有译文');
      if (!seen.value.includes('英语')) throw new Error(`译文看着不像翻过的：${seen.value}`);
      if (!seen.paneShown || !seen.textPaneHidden) throw new Error(`页签切换不对：${JSON.stringify(seen)}`);

      // 切回转写稿，别把后面那些格子带到译文页签去
      await api.evaluate('document.getElementById("tab-text").click(); true');
      await wait(200);
    },
  },
  /** 关键词：点一下就要有词，而且权重分档（高一档的圈更实） */
  keywords: {
    label: '关键词',
    full: false,
    async run(api) {
      await ensureDraft(api);
      await api.evaluate('document.getElementById("tab-keywords").click(); true');
      await wait(200);
      await api.evaluate('document.getElementById("keywords-run").click(); true');
      await api.waitFor('document.querySelectorAll("#keyword-list .chip").length > 0', 40000, '关键词出来');
      await wait(300);
      const info = JSON.parse(
        await api.evaluate(
          'JSON.stringify({ n: document.querySelectorAll("#keyword-list .chip").length, first: (document.querySelector("#keyword-list .chip") || {}).textContent, weights: [...new Set([...document.querySelectorAll("#keyword-list .chip")].map(e => e.dataset.weight))] })'
        )
      );
      if (info.n < 2) throw new Error(`只抽到 ${info.n} 个关键词`);
      if (!info.weights.length) throw new Error('关键词上没有权重分档（data-weight）');
      await api.evaluate('document.getElementById("tab-text").click(); true');
      await wait(200);
    },
  },
  /** 说话人：分句时间戳在，所以要有对白；名字要能改 */
  speakers: {
    label: '说话人',
    full: false,
    async run(api) {
      await ensureDraft(api);
      await api.evaluate('document.getElementById("tab-speakers").click(); true');
      await wait(300);
      const info = JSON.parse(
        await api.evaluate(
          'JSON.stringify({ turns: document.querySelectorAll("#speaker-turns .turn").length, badge: document.getElementById("speakers-badge").hidden, note: document.getElementById("speakers-note").textContent })'
        )
      );
      if (!info.turns) throw new Error('说话人页签里一条对白都没有（分句时间戳应该有）');
      if (info.badge) throw new Error('分出了说话人，但「推定」角标没亮');
      if (!/音高|停顿/.test(info.note)) throw new Error(`没有说清这是怎么推出来的：${info.note}`);

      // 改名要真的能改（改完存进留档）
      await api.evaluate(`(() => {
        const input = document.querySelector('#speaker-turns .turn__name');
        input.value = '张工';
        input.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`);
      await wait(600);
      const renamed = await api.evaluate('document.querySelector("#speaker-turns .turn__name").value');
      if (renamed !== '张工') throw new Error(`说话人改名没生效：${renamed}`);
      await api.evaluate('document.getElementById("tab-text").click(); true');
      await wait(200);
    },
  },
  /** 字幕：要有分句时间轴，两个下载链要指到字幕接口 */
  subtitles: {
    label: '字幕',
    full: false,
    async run(api) {
      await ensureDraft(api);
      await api.evaluate('document.getElementById("tab-subtitle").click(); true');
      await wait(300);
      const info = JSON.parse(
        await api.evaluate(
          'JSON.stringify({ cues: document.querySelectorAll("#subtitle-cues .cue").length, srt: document.getElementById("subtitle-srt").getAttribute("href"), vtt: document.getElementById("subtitle-vtt").getAttribute("href"), note: document.getElementById("subtitle-note").textContent, first: (document.querySelector("#subtitle-cues .cue__time") || {}).textContent })'
        )
      );
      if (!info.cues) throw new Error('字幕页签里一条都没有（whisper 的分句时间戳应该有）');
      if (!/subtitle\?format=srt/.test(info.srt || '')) throw new Error(`.srt 下载链不对：${info.srt}`);
      if (!/subtitle\?format=vtt/.test(info.vtt || '')) throw new Error(`.vtt 下载链不对：${info.vtt}`);
      if (!/\d+:\d\d\.\d/.test(info.first || '')) throw new Error(`字幕时间看着不对：${info.first}`);

      // 真的把 .srt 取下来看一眼：时间轴要是 SUBRIP 形状，不是「估的」那种说明
      const srt = await api.evaluate(
        `fetch(document.getElementById('subtitle-srt').href).then((r) => r.text())`
      );
      if (!/-->/.test(srt)) throw new Error(`下载到的 .srt 里没有时间轴：${String(srt).slice(0, 80)}`);
      if (!/^\s*1\s*$/m.test(srt)) throw new Error('.srt 的第一条没有编号');
      await api.evaluate('document.getElementById("tab-text").click(); true');
      await wait(200);
    },
  },
  /**
   * 登录弹层。
   *
   * 账号是**可选**的，所以要紧的是两件事：
   *   ① 没登录的时候报头上写的是「登录」，而且点得开
   *   ② 弹层里那几个框该露的都露出来了（不然填不了）
   */
  login: {
    label: '登录',
    full: false,
    async run(api) {
      const before = JSON.parse(
        await api.evaluate(
          'JSON.stringify({ signin: !document.getElementById("account-signin").hidden, self: !document.getElementById("account-self").hidden })'
        )
      );
      if (!before.signin || before.self) throw new Error(`没登录时报头不对：${JSON.stringify(before)}`);

      await api.evaluate('document.getElementById("account-signin").click(); true');
      await api.waitFor('document.getElementById("auth-overlay").hidden === false', 10000, '登录弹层打开');
      await wait(300);

      const shown = JSON.parse(
        await api.evaluate(`JSON.stringify({
          title: document.getElementById('auth-title').textContent,
          name: !document.getElementById('auth-name-field').hidden,
          password: !document.getElementById('auth-password-field').hidden,
          confirm: !document.getElementById('auth-confirm-field').hidden,
          code: document.getElementById('auth-code-field').hidden === false,
          remember: !document.getElementById('auth-remember-row').hidden,
          tabs: !document.querySelector('.auth__tabs').hidden,
        })`)
      );
      const bad = Object.entries({
        标题不是登录: shown.title !== '登录',
        没有名字框: !shown.name,
        没有密码框: !shown.password,
        注册才有的确认框露出来了: shown.confirm,
        找回才有的恢复码框露出来了: shown.code,
        没有记住我: !shown.remember,
        没有登录注册两个页签: !shown.tabs,
      })
        .filter(([, v]) => v)
        .map(([k]) => k);
      if (bad.length) throw new Error('登录弹层不对：' + bad.join('、') + ' → ' + JSON.stringify(shown));

      // Esc 也要能关（弹层在最上面，优先于抽屉）
      await api.evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); true');
      await wait(300);
      const closed = await api.evaluate('document.getElementById("auth-overlay").hidden');
      if (!closed) throw new Error('按 Esc 之后登录弹层还在');

      // 打开着拍一张
      await api.evaluate('document.getElementById("account-signin").click(); true');
      await api.waitFor('document.getElementById("auth-overlay").hidden === false', 10000, '登录弹层再打开');
      await wait(300);
    },
  },
  /**
   * 注册：走完整条路 —— 填表 → 提交 → 拿到恢复码 → 报头变成账号。
   *
   * 钉住四件事：
   *   ① 注册成功之后**报头立刻变成头像 + 名字**（不是还得刷新一下）
   *   ② 恢复码**当场显示**（服务端只存哈希，过了这一次就没了）
   *   ③ 前端先拦一层（两次密码不一样不用等服务端来回）
   *   ④ 换身份之后**稿子那一侧清干净了**（绑着上一个桶的记录会出怪事，见 app.js 那段注释）
   */
  register: {
    label: '注册（恢复码只显示这一次）',
    full: false,
    async run(api) {
      // 同一个 data 目录、两个视口各跑一次 —— 名字按视口区分，不然第二次会「这个名字已经有人用了」
      const narrow = await api.evaluate('window.innerWidth < 600');
      const name = shotUserName(narrow);
      const password = 'shot-password-1';

      await api.evaluate('document.getElementById("account-signin").click(); true');
      await api.waitFor('document.getElementById("auth-overlay").hidden === false', 10000, '登录弹层打开');
      await api.evaluate('document.getElementById("auth-tab-register").click(); true');
      await wait(250);

      const reg = JSON.parse(
        await api.evaluate(`JSON.stringify({
          title: document.getElementById('auth-title').textContent,
          confirm: !document.getElementById('auth-confirm-field').hidden,
          submit: document.getElementById('auth-submit').textContent,
        })`)
      );
      if (reg.title !== '注册' || !reg.confirm) throw new Error(`切到注册页签没生效：${JSON.stringify(reg)}`);

      // 先试一次「两次密码不一样」—— 这一层是前端先拦的，不该发请求
      await api.evaluate(`(() => {
        document.getElementById('auth-name').value = ${JSON.stringify(name)};
        document.getElementById('auth-password').value = ${JSON.stringify(password)};
        document.getElementById('auth-confirm').value = 'not-the-same';
        document.getElementById('auth-submit').click();
        return true;
      })()`);
      await wait(400);
      const blocked = JSON.parse(
        await api.evaluate(
          'JSON.stringify({ err: document.getElementById("auth-error").textContent, open: !document.getElementById("auth-overlay").hidden })'
        )
      );
      if (!/两次输入的密码不一样/.test(blocked.err)) throw new Error(`两次密码不一样没被拦下：${JSON.stringify(blocked)}`);
      if (!blocked.open) throw new Error('拦下了却把弹层关了');

      // 改对，真的提交
      await api.evaluate(`(() => {
        document.getElementById('auth-confirm').value = ${JSON.stringify(password)};
        document.getElementById('auth-submit').click();
        return true;
      })()`);
      await api.waitFor('document.getElementById("auth-code-shown").hidden === false', 30000, '恢复码显示出来');
      await wait(400);

      const code = await api.evaluate('document.getElementById("auth-code-value").textContent');
      if (!/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(code)) throw new Error(`恢复码形状不对：${code}`);

      const head = JSON.parse(
        await api.evaluate(
          'JSON.stringify({ self: !document.getElementById("account-self").hidden, signin: !document.getElementById("account-signin").hidden, name: document.getElementById("account-name").textContent, initial: document.querySelector("#account-avatar .avatar__text").textContent })'
        )
      );
      if (!head.self || head.signin) throw new Error(`注册完报头没换成账号：${JSON.stringify(head)}`);
      if (head.name !== name) throw new Error(`报头显示的名字不对：${head.name} ≠ ${name}`);
      if (!head.initial) throw new Error('头像没画出首字母');
    },
  },
  /**
   * 登录之后：稿子清干净 → 改名字 → 退出再用新名字登回来 → 菜单里能看到那几项 → 本地那桶的留档能认领过来。
   *
   * 这一格是整份截图自检里最值钱的一格之一，因为它验的是**换身份那一下**：
   *   ① 先在本地模式下录一条（稿子里有字、绑着 local 桶里的记录）
   *   ② 注册一个账号 → 稿子必须被清空
   *      （不清的话：接着改一个字 → PATCH 404（不是他的记录）→ saveDraft 的兜底
   *       「重新建一条」把它存到新账号名下 —— 「登录之后我的稿子变了主人」）
   *   ③ 改名字：报头跟着换，「最近登录过」里那一条**也得换成新名字**
   *      （旧名字留在那儿，下次点一下它，密码自然对不上 —— 用户报的第一个毛病）
   *   ④ 退出 → 用新名字登回去：**登进去那一下弹层得自己收起来**
   *      （不然人已经登进去了框还压在页面上，非得手点 × 才走 —— 用户报的第二个毛病）
   *      顺带钉一条：塞一个登不上去的假名字进「最近登录过」，被拒一次之后它得自己消失
   *   ⑤ 菜单里出现「把本地的 N 条留档认领过来」（刚才录的那条还在 local 桶里）
   */
  account: {
    label: '账号菜单',
    full: false,
    async run(api) {
      // ① 先在本地模式下录一条
      await api.evaluate('document.getElementById("rec-key").click(); true');
      await api.waitFor('document.getElementById("tape").dataset.phase === "recording"', 15000, '开始录音');
      await wait(1600);
      await api.evaluate('document.getElementById("rec-key").click(); true');
      await api.waitFor('document.getElementById("tape").dataset.phase === "done"', 60000, '转写完成');
      await wait(400);
      const before = await api.evaluate('document.getElementById("editor").value.length');
      if (!before) throw new Error('这一格得先有一条稿子，才测得出「换账号有没有清空」');

      const password = 'shot-password-1';
      let name = '';

      // ② 注册（这一格要能单独跑，所以账号可能是刚注册的）
      const self = await api.evaluate('!document.getElementById("account-self").hidden');
      if (!self) {
        const narrow = await api.evaluate('window.innerWidth < 600');
        name = shotUserName(narrow);
        await api.evaluate('document.getElementById("account-signin").click(); true');
        await api.waitFor('document.getElementById("auth-overlay").hidden === false', 10000, '登录弹层打开');
        await api.evaluate('document.getElementById("auth-tab-register").click(); true');
        await wait(200);
        await api.evaluate(`(() => {
          document.getElementById('auth-name').value = ${JSON.stringify(name)};
          document.getElementById('auth-password').value = ${JSON.stringify(password)};
          document.getElementById('auth-confirm').value = ${JSON.stringify(password)};
          document.getElementById('auth-submit').click();
          return true;
        })()`);
        await api.waitFor('document.getElementById("auth-code-shown").hidden === false', 30000, '恢复码显示出来');
        await wait(300);
        await api.evaluate('document.getElementById("auth-code-done").click(); true');
        await wait(500);
      }

      const closed = await api.evaluate('document.getElementById("auth-overlay").hidden');
      if (!closed) throw new Error('点「抄好了」之后弹层没收起来');

      // 换身份之后稿子那一侧必须是空的
      const draft = await api.evaluate('document.getElementById("editor").value');
      if (draft !== '') throw new Error(`换账号之后稿子没清空：「${draft.slice(0, 30)}」`);
      const state = JSON.parse(
        await api.evaluate(
          'JSON.stringify({ saved: document.getElementById("fact-saved").textContent, newBtn: document.getElementById("new-session").hidden })'
        )
      );
      if (state.saved !== '—') throw new Error(`换账号之后「写进留档」那一格没清：${state.saved}`);
      if (!state.newBtn) throw new Error('稿子空了，「开一条新的」还挂着');

      // ③ 改名字（「已经是登录着的」那一支没有密码可填，改完名字的那几条就先跳过）
      if (name) {
        const newName = `${name}改`;
        await api.evaluate('document.getElementById("account-self").click(); true');
        await api.waitFor('document.getElementById("account-menu").hidden === false', 10000, '账号菜单打开');
        await api.evaluate('document.getElementById("account-rename").click(); true');
        await api.waitFor('document.getElementById("auth-overlay").hidden === false', 10000, '改名字弹层打开');
        await wait(250);
        const form = JSON.parse(
          await api.evaluate(`JSON.stringify({
            title: document.getElementById('auth-title').textContent,
            name: document.getElementById('auth-name').value,
            password: !document.getElementById('auth-password-field').hidden,
          })`)
        );
        if (form.title !== '改名字') throw new Error(`改名字那个形态不对：${JSON.stringify(form)}`);
        if (form.name !== name) throw new Error(`改名字没把现在的名字填进去：${form.name}`);
        if (form.password) throw new Error('改名字不该要密码（它只是个显示用的名字）');

        await api.evaluate(`(() => {
          document.getElementById('auth-name').value = ${JSON.stringify(newName)};
          document.getElementById('auth-submit').click();
          return true;
        })()`);
        await api.waitFor(
          `document.getElementById("account-name").textContent === ${JSON.stringify(newName)}`,
          30000,
          '报头换成新名字'
        );
        await wait(400);

        const renamed = JSON.parse(
          await api.evaluate(`JSON.stringify({
            open: !document.getElementById('auth-overlay').hidden,
            recents: JSON.parse(localStorage.getItem('vt.accounts.v1') || '[]').map((x) => x.name),
          })`)
        );
        if (renamed.open) throw new Error('改完名字，弹层还留在页面上');
        if (renamed.recents.includes(name)) {
          throw new Error(`改名字之后「最近登录过」里还留着旧名字「${name}」：${JSON.stringify(renamed.recents)}`);
        }
        if (!renamed.recents.includes(newName)) {
          throw new Error(`改名字之后「最近登录过」里没有新名字「${newName}」：${JSON.stringify(renamed.recents)}`);
        }

        // ④ 退出 → 打开登录 → 把名字框清空，让「最近登录过」全列出来
        await api.evaluate('document.getElementById("account-self").click(); true');
        await api.waitFor('document.getElementById("account-menu").hidden === false', 10000, '账号菜单打开');
        await api.evaluate('document.getElementById("account-logout").click(); true');
        await api.waitFor('document.getElementById("account-signin").hidden === false', 15000, '退出登录');
        await wait(300);

        await api.evaluate('document.getElementById("account-signin").click(); true');
        await api.waitFor('document.getElementById("auth-overlay").hidden === false', 10000, '登录弹层打开');

        // ④-a 「一个登不上去的名字」得能自己从列表里走掉 —— 浏览器里可能已经躺着一个了
        //     （这个 bug 之前改名字留下的旧名字就是这样）。塞一个进来，登一次、被拒一次，它就该没了。
        await api.evaluate(`(() => {
          const key = 'vt.accounts.v1';
          const list = JSON.parse(localStorage.getItem(key) || '[]');
          list.push({ name: '幽灵账号', at: 0 });
          localStorage.setItem(key, JSON.stringify(list));
          const el = document.getElementById('auth-name');
          el.value = '';
          el.dispatchEvent(new Event('input', { bubbles: true }));
          return true;
        })()`);
        await wait(200);
        const withGhost = JSON.parse(
          await api.evaluate(
            `JSON.stringify([...document.querySelectorAll('#auth-recent .auth__chip')].map((b) => b.textContent.trim()))`
          )
        );
        if (!withGhost.includes('幽灵账号')) throw new Error(`没把那把假名字塞进「最近登录过」：${JSON.stringify(withGhost)}`);
        await api.evaluate(`(() => {
          document.getElementById('auth-name').value = '幽灵账号';
          document.getElementById('auth-password').value = 'definitely-wrong-1';
          document.getElementById('auth-submit').click();
          return true;
        })()`);
        await api.waitFor('document.getElementById("auth-error").hidden === false', 15000, '登录被拒');
        await wait(250);
        const afterFail = JSON.parse(
          await api.evaluate(`JSON.stringify({
            err: document.getElementById('auth-error').textContent,
            recents: JSON.parse(localStorage.getItem('vt.accounts.v1') || '[]').map((x) => x.name),
          })`)
        );
        if (!/名字或密码不对/.test(afterFail.err)) throw new Error(`登不进去的账号没报「名字或密码不对」：${afterFail.err}`);
        if (afterFail.recents.includes('幽灵账号')) {
          throw new Error(`登不上去的名字还留在「最近登录过」里：${JSON.stringify(afterFail.recents)}`);
        }

        await api.evaluate(`(() => {
          const el = document.getElementById('auth-name');
          el.value = '';
          el.dispatchEvent(new Event('input', { bubbles: true }));
          return true;
        })()`);
        await wait(250);
        const chips = JSON.parse(
          await api.evaluate(
            `JSON.stringify([...document.querySelectorAll('#auth-recent .auth__chip')].map((b) => b.textContent.trim()))`
          )
        );
        if (chips.includes(name)) {
          throw new Error(`退出之后「最近登录过」里还摆着改之前的旧名字「${name}」：${JSON.stringify(chips)}`);
        }
        if (!chips.includes(newName)) {
          throw new Error(`「最近登录过」里没有新名字「${newName}」：${JSON.stringify(chips)}`);
        }

        // 点一下新名字那个 chip 登回去：**弹层必须自己收起来**
        await api.evaluate(`(() => {
          const chip = [...document.querySelectorAll('#auth-recent .auth__chip')]
            .find((b) => b.textContent.trim() === ${JSON.stringify(newName)});
          if (chip) chip.click();
          document.getElementById('auth-password').value = ${JSON.stringify(password)};
          document.getElementById('auth-submit').click();
          return true;
        })()`);
        await api.waitFor(
          `document.getElementById("account-name").textContent === ${JSON.stringify(newName)} && document.getElementById("account-signin").hidden`,
          30000,
          '用新名字登回去'
        );
        await wait(400);
        const stillOpen = await api.evaluate('!document.getElementById("auth-overlay").hidden');
        if (stillOpen) {
          throw new Error('登录成功之后登录弹层还留在页面上（人已经登进去了，框还得手点 × 才走）');
        }
        // 那行「已登录：XXX」不许赖在录音台下面（那是状态行，不刷新就一直在 —— 用户报的）
        const hint = JSON.parse(
          await api.evaluate(
            `JSON.stringify({
              now: document.getElementById('rec-hint').textContent.replace(/\\s+/g, ' ').trim(),
            })`
          )
        );
        if (/已登录|注册好了|退出登录/.test(hint.now)) {
          throw new Error(`换账号那句话还占着录音台下面那行提示：「${hint.now}」`);
        }
        if (!/录音只在这台机器上处理/.test(hint.now)) {
          throw new Error(`状态行没回到出厂那句话：「${hint.now}」`);
        }
        // 好消息是浮层说的，而且会自己走（最多等 6 秒）
        await api.waitFor('document.getElementById("toast").hidden === true', 6000, '浮层自己消失');
        name = newName;
      }

      // ⑤ 账号菜单
      await api.evaluate('document.getElementById("account-self").click(); true');
      await api.waitFor('document.getElementById("account-menu").hidden === false', 10000, '账号菜单打开');
      await wait(300);
      const menu = JSON.parse(
        await api.evaluate(`JSON.stringify({
          head: document.getElementById('account-menu-head').textContent,
          items: [...document.querySelectorAll('.account-menu__item')].filter((b) => !b.hidden).map((b) => b.textContent),
        })`)
      );
      if (!/已登录/.test(menu.head)) throw new Error(`菜单头不对：${menu.head}`);
      for (const want of ['改名字…', '改密码…', '退出登录']) {
        if (!menu.items.includes(want)) throw new Error(`账号菜单里少了「${want}」：${JSON.stringify(menu.items)}`);
      }
      const claim = menu.items.find((t) => /认领/.test(t));
      if (!claim) throw new Error(`本地还有留档，菜单里却没有认领那一条：${JSON.stringify(menu.items)}`);
    },
  },
};

async function shoot(browser, viewport, sceneName, appPort) {
  const scene = SCENES[sceneName];
  // 每次都换一个用户目录：复用会让新起的 Chrome 把命令转交给上一次没退干净的实例
  const profile = path.join(OUT, `profile-${viewport.name}-${sceneName}-${process.pid}-${Date.now().toString(36)}`);
  fs.mkdirSync(profile, { recursive: true });
  const debugPort = await freePort();

  const args = [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    // 假麦克风：给一个合成音频流，这样录音链路能整条跑通，又不需要真人对着说话
    '--use-fake-device-for-media-stream',
    '--use-fake-ui-for-media-stream',
    '--autoplay-policy=no-user-gesture-required',
    '--mute-audio',
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${debugPort}`,
    `--window-size=${viewport.width},${viewport.height}`,
    'about:blank',
  ];

  const child = spawn(browser, args, { stdio: 'ignore' });
  let cdp = null;
  try {
    const version = await waitForHttp(`http://127.0.0.1:${debugPort}/json/version`, 25000);
    const target = await fetch(`http://127.0.0.1:${debugPort}/json/new?` + encodeURIComponent(`http://127.0.0.1:${appPort}/`), {
      method: 'PUT',
    }).then((r) => r.json());
    cdp = await connect(target.webSocketDebuggerUrl);
    const call = (method, params) => cdp.send(method, params);

    const api = {
      async evaluate(expression) {
        const out = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
        if (out.exceptionDetails) {
          const detail = out.exceptionDetails.exception && out.exceptionDetails.exception.description;
          throw new Error((detail || out.exceptionDetails.text || '页面脚本出错').split('\n')[0]);
        }
        return out.result && out.result.value;
      },
      /**
       * 等到某个表达式为真。
       * 表达式抛错时（最常见：页面还没加载完，元素还取不到）**继续等**，不要就地失败 ——
       * 页面刚导航过去的那几十毫秒里，getElementById 一定是 null。
       */
      async waitFor(expression, timeoutMs, label) {
        const deadline = Date.now() + timeoutMs;
        let lastErr = null;
        while (Date.now() < deadline) {
          try {
            if (await api.evaluate(`Boolean(${expression})`)) return true;
          } catch (err) {
            lastErr = err;
          }
          await wait(150);
        }
        throw new Error('等不到：' + (label || expression) + (lastErr ? `（${lastErr.message}）` : ''));
      },
      wait,
    };

    await call('Emulation.setDeviceMetricsOverride', {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: 1,
      mobile: viewport.name === 'mobile',
    });

    // 等界面装配好（启动会先异步取健康检查、语种、模型、留档数）
    await api.waitFor(
      'document.getElementById("engine").textContent.includes("已接入") || document.getElementById("engine").textContent.includes("离线")',
      25000,
      '界面装好'
    );
    await api.waitFor('document.querySelectorAll("#lang-select option").length > 3', 15000, '语种表装好');
    await wait(700);

    await scene.run(api);
    await wait(250);

    /**
     * 画面级的三条硬断言。
     *
     * 截图是给人看的，人得肉眼比对；但这三条机器能看，而且是最常出问题的那种：
     *   ① 页签条真的画出来了（宽得有、高得有）—— 不然那几个新功能等于藏起来了
     *   ② 当前那个面板不是零高度 —— 页签切过去了但内容没显示，是最容易写错的地方
     *   ③ 页面没有横向溢出 —— 多了一排控件之后手机宽度最容易挤爆
     * 这三条每格都跑，不是只在新加的那几格跑。
     */
    const layout = JSON.parse(
      await api.evaluate(`JSON.stringify({
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        tabs: (() => { const t = document.querySelector('.tabs'); if (!t) return null; const r = t.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; })(),
        active: (() => { const p = document.querySelector('.sheet:not([hidden])'); if (!p) return null; const r = p.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; })(),
        activeId: (() => { const p = document.querySelector('.sheet:not([hidden])'); return p ? p.id : ''; })(),
      })`)
    );
    const bad = [];
    if (!layout.tabs || layout.tabs.w < 180 || layout.tabs.h < 20) bad.push(`页签条没画出来（${JSON.stringify(layout.tabs)}）`);
    if (!layout.active || layout.active.h < 60) bad.push(`当前面板高度不对（${layout.activeId} ${JSON.stringify(layout.active)}）`);
    if (layout.overflow > 2) bad.push(`页面横向溢出 ${layout.overflow}px`);
    if (bad.length) throw new Error(`版面不对：${bad.join('；')}`);

    const shot = await call('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: scene.full !== false,
    });
    const file = path.join(OUT, `${viewport.name}-${sceneName}.png`);
    fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
    return file;
  } finally {
    if (cdp) cdp.close();
    killTree(child);
    await wait(300);
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

async function main() {
  const only = process.argv[2];
  const scenes = only ? [only] : Object.keys(SCENES);
  scenes.forEach((name) => {
    if (!SCENES[name]) throw new Error(`没有这种状态：${name}（可选 ${Object.keys(SCENES).join(' / ')}）`);
  });

  fs.mkdirSync(OUT, { recursive: true });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vt-shot-'));
  const fakePort = await freePort();
  const appPort = await freePort();

  const browser = findBrowser();

  // 假上游（stdout 丢掉：抓子进程输出在受限环境里会 EPERM）
  const fake = spawn(process.execPath, [path.join(ROOT, 'scripts', 'fake-upstream.js'), String(fakePort)], {
    stdio: 'ignore',
    env: Object.assign({}, process.env, { FAKE_TEXT_MODE: 'echo' }),
  });
  await waitForHttp(`http://127.0.0.1:${fakePort}/v1/models`, 15000);

  // 应用：指向假上游，用假 Key，数据落在临时目录
  const app = spawn(process.execPath, [path.join(ROOT, 'server.js'), String(appPort)], {
    stdio: 'ignore',
    env: Object.assign({}, process.env, {
      VT_DATA_DIR: dataDir,
      // 截图用的是本地假上游，所以这里只要「有 Key」就够了 —— 故意写短，
      // 免得哪天有人扫仓库找 hk- 开头的真 Key 时把它当成泄漏（见 test/wiring.test.js）
      OPENAI_HK_API_KEY: 'hk-fake-shot',
      OPENAI_API_KEY: '',
      DEEPSEEK_API_KEY: '',
      AI_BASE_URL: `http://127.0.0.1:${fakePort}/v1`,
      AI_FORCE_OFFLINE: '',
    }),
  });
  await waitForHttp(`http://127.0.0.1:${appPort}/api/health`, 20000);

  // 等后台探针跑完，截图里的模型状态才是稳定的
  for (let i = 0; i < 40; i += 1) {
    const models = await getJson(`http://127.0.0.1:${appPort}/api/models`);
    if (models.models.length && models.models.every((m) => m.state !== 'probing' && m.state !== 'untested')) break;
    await wait(400);
  }

  try {
    for (const viewport of VIEWPORTS) {
      for (const name of scenes) {
        // 「转写完成」和「留档抽屉」需要先有一条记录，靠前面的场景自然积累
        const file = await shoot(browser, viewport, name, appPort);
        console.log(`  ✓ ${path.relative(ROOT, file)}（${SCENES[name].label}）`);
      }
    }
  } finally {
    killTree(app);
    killTree(fake);
    await wait(300);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('截图没跑完：', (err && err.message) || err);
  process.exit(1);
});
