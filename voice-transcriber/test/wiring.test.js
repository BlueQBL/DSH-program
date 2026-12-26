'use strict';

/**
 * 接线检查：前端写的每一个 id、每一条接口路径，在对面都得真的存在。
 *
 * 为什么值得单独一个测试：`document.getElementById('xxx')` 拿不到东西不会报错，
 * 它返回 null，然后某一行 `.textContent = ...` 才炸 —— 而且是在用户点下去的时候炸。
 * 这类错读代码看不出来，跑一遍就能全揪出来。
 */

const fs = require('node:fs');
const path = require('node:path');
const { eq, ok, not, has, group, report } = require('./harness.js');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

(async () => {
  const html = read('index.html');
  const appJs = read('js/app.js');
  const apiJs = read('js/api.js');
  const serverJs = read('server.js');
  const recorderJs = read('js/recorder.js');

  const htmlIds = new Set(Array.from(html.matchAll(/\bid="([^"]+)"/g)).map((m) => m[1]));

  await group('app.js 取的每个 id 都写在 index.html 里', async () => {
    const used = new Set();
    for (const m of appJs.matchAll(/\$\('([^']+)'\)/g)) used.add(m[1]);
    for (const m of appJs.matchAll(/getElementById\('([^']+)'\)/g)) used.add(m[1]);
    ok(used.size > 25, `确实取了不少 id（${used.size} 个）`);
    const missing = Array.from(used).filter((id) => !htmlIds.has(id));
    eq(missing, [], '取不到的 id（这些会是 null）');
  });

  await group('index.html 里没有多余的空 id', async () => {
    // id 写了两遍（复制粘贴留下的）会让后一个覆盖前一个 —— 也是静默的错
    const all = Array.from(html.matchAll(/\bid="([^"]+)"/g)).map((m) => m[1]);
    const dup = all.filter((id, i) => all.indexOf(id) !== i);
    eq(Array.from(new Set(dup)), [], '重复的 id');
  });

  await group('api.js 打的每条接口，server.js 里都有路由', async () => {
    const paths = new Set();
    for (const m of apiJs.matchAll(/['"`](\/api\/[a-z0-9/_-]+)/gi)) paths.add(m[1]);
    ok(paths.size >= 6, `接口路径（${paths.size} 条）`);
    for (const p of paths) {
      const base = p.replace(/\/+$/, '');
      const segments = base.split('/').filter(Boolean); // ['api','history','export']
      // 服务端两种写法都算数：整串字面量，或者分段判断（parts[2] === 'export'）
      const last = segments[segments.length - 1];
      const found =
        serverJs.includes(`'${base}'`) ||
        serverJs.includes(`'${base}/`) ||
        (segments.length > 2 && serverJs.includes(`'${last}'`));
      ok(found, `服务端有 ${p} 这条路由`);
    }
  });

  await group('服务端返回的字段，前端读得到', async () => {
    // transcribe 的回执
    for (const field of ['text', 'model', 'language', 'languageName', 'offline', 'record']) {
      ok(appJs.includes(`result.${field}`) || appJs.includes(`out.${field}`) || appJs.includes(`.${field}`), `前端读了 ${field}`);
      ok(new RegExp(`${field}[:,]|\\b${field}\\b`).test(serverJs), `服务端给了 ${field}`);
    }
    // verify 接口：信封的 ok 和结果的 passed 必须分开（踩过的坑）
    ok(serverJs.includes('passed:'), 'verify 接口回了 passed');
    ok(appJs.includes('out.passed'), '前端看的是 passed，不是 ok');
  });

  await group('没有地方留着真 Key', async () => {
    const files = ['server.js', 'index.html', 'js/app.js', 'js/api.js', 'js/recorder.js', 'lib/upstream.js',
      'lib/models.js', 'lib/store.js', 'scripts/fake-upstream.js', 'scripts/capture.js', 'scripts/check-live.js'];
    for (const rel of files) {
      const text = read(rel);
      const hit = /\b(hk|sk|sk-ant)-[A-Za-z0-9_-]{16,}/.exec(text);
      eq(hit ? hit[0] : null, null, `${rel} 里没有真 Key`);
      // 也不能把 Key 写进 localStorage / 打到页面上
    }
    not(/localStorage\.setItem\([^)]*[Kk]ey/.test(appJs), '不把 Key 存到 localStorage');
    not(/apiKey|api_key/.test(appJs), '前端代码里根本没有 apiKey 这个词（Key 只在服务端）');
  });

  await group('录音只用浏览器自带的 API，没引第三方库', async () => {
    not(/^\s*import .* from ['"][^.]/m.test(recorderJs), 'recorder.js 不 import 任何第三方包');
    not(/^\s*import .* from ['"][^.]/m.test(appJs), 'app.js 不 import 任何第三方包');
    ok(recorderJs.includes('new MediaRecorder'), '用的是 MediaRecorder');
    ok(recorderJs.includes('getUserMedia'), '用的是 getUserMedia');
    ok(recorderJs.includes('decodeAudioData'), '转 WAV 用浏览器自己的 decodeAudioData');
    // 前端不打包、不依赖 node_modules
    const pkg = JSON.parse(read('package.json'));
    eq(pkg.dependencies || null, null, 'package.json 里没有 dependencies（零依赖）');
    not(fs.existsSync(path.join(ROOT, 'node_modules')), '项目里没有 node_modules');
  });

  await group('webm 一律先转 WAV（这是实测出来的硬要求）', async () => {
    ok(recorderJs.includes("SEND_AS_IS = new Set(['wav', 'mp3', 'mp4'])"), '白名单里没有 webm');
    ok(recorderJs.includes('UPLOAD_FORMAT'), '写着上传格式这件事');
    ok(recorderJs.includes('0/6'), '把实测结论留在注释里（webm 0/6 全挂）');
    ok(appJs.includes('prepareAudio'), 'app.js 走的是 prepareAudio 这个唯一决策点');
  });

  await group('前端读的接口字段名和 api.js 的封装一致', async () => {
    // api.js 里出现的方法名（`name:` 或 `name()` 或 `async name()`），app.js 调用的都必须是已定义的
    const defined = new Set(Array.from(apiJs.matchAll(/^\s{2}(?:async\s+)?(\w+)[:(]/gm)).map((m) => m[1]));
    const called = new Set(Array.from(appJs.matchAll(/\bapi\.(\w+)\(/g)).map((m) => m[1]));
    ok(called.size >= 8, `调了 ${called.size} 个接口方法`);
    const missing = Array.from(called).filter((name) => !defined.has(name));
    eq(missing, [], 'app.js 调了但 api.js 没定义的方法');
  });

  await group('“关得掉”这条线钉住了（real bug 的回归防线）', async () => {
    const css = read('css/styles.css');

    // ① 必须有全局的 [hidden] 规则，而且带 !important。
    //    浏览器给 [hidden] 的 display:none 在用户代理样式表里，压不过作者样式里的
    //    `.drawer { display: flex }` —— 这个坑真发生过：留档抽屉永远挂在页面上，点 × 没反应。
    const hiddenRule = /\[hidden\]\s*\{[^}]*display:\s*none\s*!important/i.test(css);
    ok(hiddenRule, 'css 里有 [hidden] { display: none !important }');

    // ② 用 hidden 控显隐的元素，逐个确认它确实靠 hidden 控（没有别的机制在半路接管）
    const hiddenEls = Array.from(html.matchAll(/<[^>]*\bid="([^"]+)"[^>]*\bhidden\b/g)).map((m) => m[1]);
    ok(hiddenEls.includes('history-drawer'), '抽屉在 index.html 上就是 hidden 的（不靠 JS 才藏起来）');
    ok(hiddenEls.includes('scrim'), '遮罩一开始也是 hidden');
    ok(hiddenEls.length >= 5, `用 hidden 控显隐的元素有 ${hiddenEls.length} 个`);

    // ③ 抽屉那三条关闭路径在 app.js 里都得在
    ok(/closeHistory\s*\(/.test(appJs), '有 closeHistory');
    ok(/el\.drawer\.hidden = true/.test(appJs), 'closeHistory 会设 drawer.hidden');
    ok(/closeHistory\.addEventListener\('click'/.test(appJs), '× 按钮绑了关闭');
    ok(/scrim\.addEventListener\('click'/.test(appJs), '点遮罩也关');
    ok(/Escape/.test(appJs) && /state\.historyOpen/.test(appJs), 'Esc 也会关（只在打开时）');

    // ④ CSS 里确实有 display 值压在抽屉上 —— 这就是那条 [hidden] 规则存在的原因，
    //    哪天有人把 !important 去掉，这一条会提醒他为什么不能去
    const drawerBlock = /\.drawer\s*\{[^}]*\}/.exec(css);
    ok(drawerBlock && /display:\s*flex/.test(drawerBlock[0]), '.drawer 确实设了 display: flex（所以必须靠 !important 盖回去）');
  });

  await group('录音台清零只有一条路（回到 0:00 那件事）', async () => {
    // 「丢弃这段录音」和「开一条新的」都得把录音台清干净 —— 各写一遍就漏过一次：
    // 只清了稿子那侧，计时器还挂着上一次录的时长，看着像按钮没生效。
    ok(/function resetDesk\(/.test(appJs), '有 resetDesk 这个唯一入口');
    const calls = (appJs.match(/resetDesk\(\)/g) || []).length;
    ok(calls >= 3, `resetDesk 在三处被用上（丢弃 / 开一条新的 / 载入留档），实际 ${calls}`);
    ok(/resetDesk\(\)[\s\S]{0,40}?notice\('开了一条新的/.test(appJs), '「开一条新的」走的是 resetDesk');
    ok(/stopTicker\(\)[\s\S]{0,400}?el\.timer\.textContent = formatTime\(0\)/.test(appJs), 'resetDesk 里把计时器归零');
    // 归零这一步不能被别处绕过：写死 0 的地方必须只有这一处
    const zeroWrites = (appJs.match(/timer\.textContent = formatTime\(0\)/g) || []).length;
    eq(zeroWrites, 2, '把计时器写回 0:00 的地方只有 resetDesk 和 startTicker（不能再散）');
  });

  await group('「丢弃 / 删掉这条」按状态说真话', async () => {
    // 规则：按钮的名字 = 点下去真的发生的事。
    //   转写没成功（留档里没有）→ 「丢弃这段录音」→ 只清录音台
    //   转写已落档            → 「删掉这条」  → 删留档记录 + 录音文件 + 稿子
    ok(appJs.includes("'删掉这条'"), '有「删掉这条」这个文案');
    ok(appJs.includes("'丢弃这段录音'"), '有「丢弃这段录音」这个文案');
    ok(/discardAudio\.textContent\s*=\s*canDelete\s*\?/.test(appJs), '文案是按状态切的（同一个位置说真话）');
    ok(/const canDelete = phase === 'done' && Boolean\(state\.recordId\)/.test(appJs), '判据是「已落档且就是眼前这条」');

    // 两条路都得在，而且各走各的
    ok(/function deleteCurrentRecord\(/.test(appJs), '有 deleteCurrentRecord');
    ok(/api\.deleteHistory\(id\)/.test(appJs), '删的时候真的调了删记录的接口');
    ok(/if \(state\.phase === 'done' && state\.recordId\)[\s\S]{0,80}deleteCurrentRecord\(\)/.test(appJs),
      '点那个键时按状态分流到 deleteCurrentRecord');
    ok(/async function deleteCurrentRecord[\s\S]{0,1400}if \(!confirm\(/.test(appJs),
      '会丢东西的那条路要先问一句');
    ok(/resetDesk\(\);\s*\n\s*notice\('这段录音丢掉了/.test(appJs),
      '不丢东西的那条路（转写失败）直接清空，不打扰');
  });

  await group('删掉之后稿子必须一起清（不然会自己复活）', async () => {
    // saveDraft 里有一条兜底：PATCH 404 → 重新 POST 建一条。
    // 所以删掉记录却把稿子留着，用户接着改一个字，刚删掉的记录就会自己回来。
    ok(/function resetDraft\(/.test(appJs), '有 resetDraft（清稿子那一侧）');
    ok(/async function deleteCurrentRecord[\s\S]{0,2000}resetDraft\(\)/.test(appJs), '删掉之后清稿子');
    ok(/async function deleteCurrentRecord[\s\S]{0,2000}resetDesk\(\)/.test(appJs), '删掉之后清录音台');
    ok(/resetDraft\(\)[\s\S]{0,600}state\.recordId = ''/.test(appJs), 'resetDraft 会把 recordId 解绑');
    const resets = (appJs.match(/resetDraft\(\)/g) || []).length;
    ok(resets >= 3, `resetDraft 在「开一条新的」和「删掉这条」两处都用上了（实际出现 ${resets} 次）`);
  });

  await group('「只删录音、留文字」那一档', async () => {
    ok(/deleteAudio:\s*\(id\)/.test(apiJs), 'api.js 有 deleteAudio');
    ok(/data-action="drop-audio"/.test(appJs), '留档卡片上有「只删录音」这个按钮');
    ok(/action === 'drop-audio'/.test(appJs), '点了有处理');
    ok(/api\.deleteAudio\(id\)/.test(appJs), '调了接口');
    ok(/sub === 'audio'/.test(serverJs), '服务端认 /api/history/:id/audio 这个子路径');
    ok(/history\.removeAudio\(id\)/.test(serverJs), '服务端调了 removeAudio');
    ok(/async removeAudio\(id\)/.test(read('lib/store.js')), 'store 里有 removeAudio');
    // 删录音不能顺手把记录也删了
    ok(/removeAudio[\s\S]{0,400}record\.audio = null/.test(read('lib/store.js')), 'removeAudio 只清 audio 字段');
  });

  await group('全项目扫一遍：没有真 token 落进任何文件', async () => {
    // 这是「代码里不留 Key」这条红线的自动检查，比前面那几处点名检查更狠 ——
    // 它把**每一个**文本文件都读一遍（含 test/、scripts/、README、运行时 data/）。
    //
    // 阈值怎么定的：这里真 Key 是 hk- 加 48 个字符（共 51 位）。
    // 测试里那几把假 Key 最长的是 `sk-should-not-win`（前缀后 15 位），
    // 所以「前缀 + 30 位以上」既能放过假 Key，又一定抓得住任何真 Key。
    const SKIP_DIRS = new Set(['node_modules', '.screens', '.git']);
    const BINARY = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.wav', '.mp3', '.webm', '.m4a', '.ogg', '.ico', '.zip', '.gz']);
    const PATTERNS = [
      { re: /\b(?:hk|sk|sk-ant|rk|pk|ghp|gho|glpat|xoxb)-[A-Za-z0-9_-]{30,}/g, name: 'key 形态的长串' },
      { re: /\bBearer\s+[A-Za-z0-9._~+/-]{30,}/g, name: '写死的 Bearer' },
      { re: /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}/g, name: 'JWT' },
      { re: /\bAIza[0-9A-Za-z_-]{25,}/g, name: 'Google API key' },
      { re: /\bAKIA[0-9A-Z]{16,}/g, name: 'AWS access key' },
    ];

    const hits = [];
    let scanned = 0;
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (SKIP_DIRS.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (BINARY.has(path.extname(entry.name).toLowerCase())) continue;
        const text = fs.readFileSync(full, 'utf8');
        scanned += 1;
        for (const { re, name } of PATTERNS) {
          for (const m of text.matchAll(re)) {
            hits.push(`${path.relative(ROOT, full)}: ${name} ${m[0].slice(0, 12)}…（${m[0].length} 位）`);
          }
        }
      }
    };
    walk(ROOT);

    ok(scanned > 25, `一共读了 ${scanned} 个文本文件`);
    eq(hits, [], '扫到的可疑串（有就说明真 Key 落进了代码）');

    // 顺手确认「Key 只从环境变量来」这条路径本身没被改成写死
    const upstreamJs = read('lib/upstream.js');
    ok(/const KEY_ENVS = \['OPENAI_HK_API_KEY', 'OPENAI_API_KEY', 'DEEPSEEK_API_KEY'\]/.test(upstreamJs),
      'Key 的三个变量名清单在 KEY_ENVS 里');
    ok(/String\(e\[name\] \|\| ''\)\.trim\(\)/.test(upstreamJs), 'Key 的值是运行时从 env 读的（不是常量）');
    ok(/headers: Object\.assign\(\{ accept: 'application\/json' \}, authHeaders\(config\.apiKey\)\)/.test(upstreamJs),
      'Authorization 头每次由 config.apiKey 现拼，没有写死的值');
    // 「测试里那把假 Key 也是假的」：长度对不上真 Key
    const realLength = 51;
    const fakeKeys = ['hk-testkey-123456', 'hk-fake-shot', 'hk-abcdef123456', 'sk-should-not-win'];
    ok(fakeKeys.every((k) => k.length < realLength - 10), '测试用的假 Key 明显短于真 Key（一眼能看出不是真的）');
  });

  await group('这五个新功能：每一件的两头都接上了', async () => {
    // ① 翻译 + 关键词：前端 → api.js → server.js → enrich.js → chat.js
    ok(/enrich:\s*\(input\)\s*=>\s*sendJson\('POST', '\/api\/enrich'/.test(apiJs), 'api.js 有 enrich()');
    ok(serverJs.includes("'/api/enrich'"), 'server.js 有 /api/enrich 这条路由');
    ok(/async function handleEnrich/.test(serverJs), '有 handleEnrich 这个处理函数');
    ok(/Enrich\.run\(/.test(serverJs), 'server.js 真的调了 Enrich.run');
    ok(/Chat\.pickChatModels\(/.test(serverJs), '对话模型是现挑的（列表会变，不能写死）');
    ok(appJs.includes('api.enrich('), 'app.js 调了 api.enrich');

    // ② 实时识别：录音器要给能切的采样，页面上要有一条滚字的带子
    ok(/createScriptProcessor/.test(recorderJs), 'recorder.js 用 ScriptProcessor 攒 PCM（实时识别的地基）');
    ok(/export function wavFromPcm/.test(recorderJs), 'recorder.js 能把 PCM 包成 WAV');
    ok(/pcmRange/.test(recorderJs), 'recorder.js 能按范围取采样（分块靠它）');
    ok(/recorder\.setStreaming\(/.test(appJs), 'app.js 会告诉录音器要不要那一路');
    ok(/function streamTick/.test(appJs), 'app.js 有分块的 tick');
    ok(/stream:\s*true/.test(appJs), 'app.js 发分块时带 stream:true');
    ok(apiJs.includes("form.append('stream', '1')"), 'api.js 把 stream 放进表单');
    ok(serverJs.includes('streamMode'), 'server.js 认 stream 这个开关');
    ok(/if \(streamMode\) \{\s*\n\s*return json\(res, 200, \{\s*\n\s*ok: true,\s*\n\s*stream: true/.test(serverJs),
      'server.js 在 stream 模式下提前返回（不落档）');
    // 预览不许进编辑器 —— 进了就是「最终稿和预览混在一起」的开始
    ok(/function appendLive[\s\S]{0,400}el\.liveText\.textContent/.test(appJs), '实时文字只写到那条带子上');
    not(/appendLive[\s\S]{0,200}el\.editor\.value\s*=/.test(appJs), '实时文字绝不写进编辑器（那份要留给最终稿）');

    // ③ 字幕：前端 → api.js → server.js → subtitle.js
    ok(/subtitleUrl:/.test(apiJs), 'api.js 有 subtitleUrl');
    ok(serverJs.includes("sub === 'subtitle'"), 'server.js 认 /api/history/:id/subtitle');
    ok(/Subtitle\.build\(/.test(serverJs), 'server.js 用 Subtitle.build 生成字幕');
    ok(appJs.includes('api.subtitleUrl('), 'app.js 用了 subtitleUrl');

    // ④ 说话人：转写那条路上顺手算的，不额外加一次请求
    ok(/Speakers\.analyse\(/.test(serverJs), 'server.js 调了 Speakers.analyse');
    ok(read('lib/record.js').includes('normalizeSegments'), 'record.js 会把分句规范化后存下来');
  });

  await group('这四个新功能的「不假装」规矩（都是写在代码里的实话）', async () => {
    const subtitleJs = read('lib/subtitle.js');
    const speakersJs = read('lib/speakers.js');
    const chatJs = read('lib/chat.js');

    // 说话人：必须点明不是声纹识别
    has(speakersJs, '不是声纹识别', 'speakers.js 写清了这不是声纹识别');
    has(speakersJs, 'gpt-4o-transcribe-diarize', '把「试过 diarize 模型但平台没这个模型」记下来了');
    has(speakersJs, '价格尚未', '连同那句 400 的原文');
    ok(/guessed: true/.test(read('lib/record.js')), '存进留档时标着 guessed（推定）');
    ok(/shy|confidence/.test(speakersJs), '有 confidence 这么一档，不是一律说「准」');

    // 字幕：没有真时间戳就估，估的必须标出来
    has(subtitleJs, 'guessed = true', 'subtitle.js 会标成估的');
    has(subtitleJs, '不是真时间戳', '代码里写清了估的时间轴不是真时间戳');
    has(subtitleJs, 'response_format=srt', '把「上游不认 srt 所以自己拼」记下来了');
    ok(serverJs.includes("'x-subtitle-guessed'"), '响应头里带 x-subtitle-guessed（外面也看得出来）');

    // 对话模型：绝不发 response_format（这个网关会 400）
    // 注意要比对的是**去掉注释之后的代码**：文件头里专门写着为什么不用它，
    // 那几行注释里必然出现 response_format 这个词。
    const stripComments = (text) => String(text).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    has(chatJs, 'json_object', 'chat.js 记着这个网关对 json_object 的 400');
    not(/response_format/.test(stripComments(chatJs)), 'chat.js 的代码里根本没有 response_format（只有注释里解释为什么不用）');
    ok(/parseJsonLoose/.test(read('lib/enrich.js')), 'enrich.js 自己宽松解析 JSON（不指望模型听话）');

    // 翻译不走 /audio/translations（这个网关 404）
    has(chatJs, '/audio/translations', 'chat.js 记着那个接口在网关上是 404');
    not(/audio\/translations/.test(stripComments(serverJs)), 'server.js 没去调 /audio/translations');
  });

  await group('页签和面板必须成对（少一个就是点了没反应）', async () => {
    const tabs = Array.from(html.matchAll(/data-tab="([^"]+)"/g)).map((m) => m[1]);
    ok(tabs.length >= 5, `有 ${tabs.length} 个页签`);
    for (const name of tabs) {
      ok(htmlIds.has(`pane-${name}`), `页签 ${name} 对应的面板 pane-${name} 在 index.html 里`);
      ok(htmlIds.has(`tab-${name}`), `页签按钮自己有 id（tab-${name}）`);
      ok(htmlIds.has(`tab-${name}-badge`), `页签角标 tab-${name}-badge 在`);
      ok(appJs.includes(`'${name}'`), `app.js 也知道 ${name} 这个页签`);
    }
    // switchTab 里那张清单要和 HTML 对得上
    const listed = /const panes = \[([^\]]+)\]/.exec(appJs);
    ok(listed, 'switchTab 里有一张页签清单');
    const inJs = listed[1].split(',').map((s) => s.trim().replace(/^'|'$/g, '')).filter(Boolean);
    eq(inJs.slice().sort(), Array.from(new Set(tabs)).sort(), 'app.js 的页签清单和 index.html 里的一模一样');
    // 非默认页签一开始必须是 hidden 的（不然进来五个面板全摊开）
    for (const name of tabs) {
      if (name === 'text') continue;
      ok(new RegExp(`id="pane-${name}"[^>]*\\bhidden\\b`).test(html), `pane-${name} 一上来是 hidden 的`);
    }
  });

  await group('新加的元素 id 在两边都对得上（前端取得到、HTML 里有）', async () => {
    const want = [
      'stream-toggle', 'auto-translate', 'options-hint', 'livebar', 'live-text', 'livebar-tag',
      'translate-to', 'translation-text', 'translation-count', 'translation-state', 'translation-note',
      'translate-run', 'translation-copy', 'translation-download',
      'keyword-list', 'keywords-run', 'keywords-copy', 'keywords-note',
      'speaker-turns', 'speakers-copy', 'speakers-note', 'speakers-badge',
      'subtitle-cues', 'subtitle-note', 'subtitle-srt', 'subtitle-vtt',
    ];
    for (const id of want) {
      ok(htmlIds.has(id), `index.html 里有 ${id}`);
      ok(appJs.includes(`$('${id}')`), `app.js 取了 ${id}`);
    }
    // 新的按钮 id 都得在 app.js 里绑上事件（不然就是个摆设）
    for (const id of ['stream-toggle', 'auto-translate', 'translate-to', 'translate-run', 'keywords-run', 'keywords-copy', 'speakers-copy', 'translation-copy', 'translation-download']) {
      const camel = id.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      ok(new RegExp(`el\\.${camel}\\.addEventListener\\(`).test(appJs), `${id} 绑了事件处理`);
    }
  });

  await group('「开一条新的」的判据只有一处：稿子里有字就该在', async () => {
    // 用户报回来的问题：转完之后这个键不见了，想新开一条只能去按录音键。
    // 根因是它只在「从留档载入一条」之后才被设成可见（藏在 loadRecordIntoEditor 里），
    // 判据由「稿子从哪儿来」决定 —— 那个判据是错的，应该是「现在有没有东西要清」。
    const fn = /function updateDraftButtons[\s\S]*?\n}/.exec(appJs);
    ok(fn, '有 updateDraftButtons 这个统一入口');
    has(fn[0], 'el.newSession.hidden = !hasText', '判据是「稿子里有字」');
    has(fn[0], 'const hasText = Boolean(el.editor.value.trim())', '有字 = 去空白之后非空');

    // 除了这一处，别的地方不许再单独开关它（两处各管一半就会再次「某个状态下不见了」）
    const writes = Array.from(appJs.matchAll(/newSession\.hidden\s*=/g)).length;
    eq(writes, 1, `整个 app.js 里只有一处写 newSession.hidden（实际 ${writes} 处）`);

    // 三个「稿子会变」的入口都要走到 updateDraftButtons（不然某个入口下按钮不会跟着变）
    has(appJs, 'function resetDraft', '有 resetDraft');
    const reset = /function resetDraft[\s\S]*?\n}/.exec(appJs)[0];
    has(reset, 'updateDraftButtons()', '清稿子的时候会刷按钮');
    const apply = /async function applyTranscript[\s\S]*?\n}/.exec(appJs)[0];
    has(apply, 'updateDraftButtons()', '转写完会刷按钮（所以刚录完就有「开一条新的」）');
    const load = /function loadRecordIntoEditor[\s\S]*?\n}/.exec(appJs)[0];
    has(load, 'updateDraftButtons()', '载入留档时也会刷按钮');
    ok(/el\.editor\.addEventListener\('input', onEditorInput\)/.test(appJs) && /function onEditorInput[\s\S]{0,300}updateDraftButtons\(\)/.test(appJs),
      '手打文字也会刷按钮（没录过音、纯打字也有）');
  });

  await group('默认端口不和仓库里别的项目撞', async () => {
    // 这一条是被真事逼出来的：这个项目一开始开在 5280，
    // 而 exam-sim（考试模拟台）早就在 5280 上了 —— 两个同时开就打架。
    const own = /process\.env\.PORT \|\| (\d{4})/.exec(serverJs);
    ok(own, 'server.js 里写着一个默认端口');
    const mine = own[1];
    eq(mine, '5290', '本项目的默认端口是 5290');

    const parent = path.resolve(ROOT, '..');
    let siblings = [];
    try {
      siblings = fs.readdirSync(parent, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name !== path.basename(ROOT));
    } catch {
      siblings = [];
    }
    // 单独把 voice-transcriber 拎出去跑时没有兄弟目录 —— 那就跳过这条检查，别把测试弄红
    if (!siblings.length) {
      ok(true, '旁边没有兄弟项目，跳过端口比对');
      return;
    }
    const clash = [];
    for (const dir of siblings) {
      for (const name of ['server.js', 'server.mjs']) {
        const file = path.join(parent, dir.name, name);
        if (!fs.existsSync(file)) continue;
        const text = fs.readFileSync(file, 'utf8');
        const m = /(?:process\.env\.PORT\s*\|\|\s*|const PORT\s*=\s*Number\([^)]*?\)\s*;\s*\/\/.*?)(\d{4})/.exec(text) ||
          /const PORT = Number\(process\.argv\[2\] \|\| process\.env\.PORT \|\| (\d{4})\)/.exec(text) ||
          /\|\|\s*(\d{4})\s*\)/.exec(text);
        if (m && m[1] === mine) clash.push(`${dir.name}/${name}`);
      }
    }
    eq(clash, [], `还有别的项目在用 ${mine}（会抢端口）`);
  });

  await group('README 里提到的命令都真的存在', async () => {
    const pkg = JSON.parse(read('package.json'));
    const scripts = pkg.scripts || {};
    for (const name of ['start', 'test', 'check:live', 'fake:upstream', 'shot']) {
      ok(Boolean(scripts[name]), `npm run ${name} 有定义`);
    }
    // 脚本指向的文件都存在
    for (const [name, cmd] of Object.entries(scripts)) {
      const m = /node (\S+\.js)/.exec(cmd);
      if (!m) continue;
      ok(fs.existsSync(path.join(ROOT, m[1])), `${name} → ${m[1]} 存在`);
    }
  });

  report('wiring');
})();
