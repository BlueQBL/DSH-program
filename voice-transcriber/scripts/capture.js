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
    },
  },
  drawer: {
    label: '留档抽屉',
    full: false,
    async run(api) {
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
