/*!
 * 拾音 · 语音转写台 —— 服务端（server.js）
 *
 * 零依赖：只做这几件事。
 *   1. 托管 index.html / css / js（静态文件）
 *   2. /api/transcribe 把浏览器录下来的音频转给上游模型，换成文字（有 Key 走上游，没 Key 走离线演示）
 *      —— 同一个接口还兼两件事：
 *         · `stream=1`（实时识别的分段预览）：只回文字，**不落档、不存音频**
 *         · 顺手把分句时间戳带回来（whisper 系才有），并用它推说话人（lib/speakers.js）
 *   3. /api/enrich 把转写稿交给对话模型：翻译 / 提关键词
 *   4. /api/history/:id/subtitle 生成 .srt / .vtt（有真时间戳用真的，没有就估并说明）
 *   5. /api/models 筛出「能语音转文字」的模型并实测可用性；/api/history 留档；/api/languages 语种表
 *
 * 录音本身**完全在浏览器里做**（MediaRecorder，不装任何库），服务端只收结果。
 *
 * 用法：node server.js [端口]
 */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');

const Upstream = require('./lib/upstream.js');
const Models = require('./lib/models.js');
const Audio = require('./lib/audio.js');
const Multipart = require('./lib/multipart.js');
const Languages = require('./lib/languages.js');
const Record = require('./lib/record.js');
const Store = require('./lib/store.js');
const Offline = require('./lib/offline.js');
const Chat = require('./lib/chat.js');
const Enrich = require('./lib/enrich.js');
const Subtitle = require('./lib/subtitle.js');
const Speakers = require('./lib/speakers.js');

const ROOT = __dirname;
const APP = { id: 'voice-transcriber', name: '拾音', subtitle: '语音转写台' };
const VERSION = require('./package.json').version;
// 5290 —— 这个仓库里每个项目占一个尾号 0 的端口（5180 喝水提醒 → 5270 出图 → 5280 考试台），
// 别拿 5280：那是 exam-sim 的。两个项目同时开就会打架。
const BASE_PORT = Number(process.argv[2] || process.env.PORT || 5290);
const HOST = process.env.HOST || '127.0.0.1';
const DATA_DIR = process.env.VT_DATA_DIR || path.join(ROOT, 'data');

/** 小接口的请求体上限（1MB 够存一条改动过的长文本） */
const BODY_LIMIT = 1024 * 1024;
/** 转写接口的上限：上游就是 25MB，再留一点给其余字段 */
const AUDIO_BODY_LIMIT = Audio.LIMITS.maxBytes + 1024 * 1024;

const config = Upstream.readConfig();
const statusStore = Store.createModelStatusStore({ file: path.join(DATA_DIR, 'model-status.json') });
const models = Models.createModelRegistry(config, {
  log: (line) => console.log('  ' + line),
  statusStore,
});
const history = Store.createStore({
  dir: path.join(DATA_DIR, 'history'),
  audioDir: path.join(DATA_DIR, 'audio'),
});

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.webm': 'audio/webm',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
};

/* ── 小工具 ─────────────────────────────────────────────── */
function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

/** 读请求体的原始字节（音频上传用） */
function readBodyBytes(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error(`请求体过大（超过 ${Math.round(limit / 1024 / 1024)}MB）`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** 读 JSON 请求体 */
async function readBody(req) {
  const buf = await readBodyBytes(req, BODY_LIMIT);
  const text = buf.toString('utf8').trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('请求体不是合法 JSON');
  }
}

/**
 * 同源检查：跨站发起的写操作一律拒掉。
 * 这个服务没有登录态（Cookie 里没秘密可偷），但「别的网页偷偷往本地服务灌音频/删留档」
 * 是真会发生的，所以该拦还是要拦。
 * 没有 Origin 头（curl、脚本、测试客户端）放行：那不是「跨站」，是「不是浏览器」。
 */
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

/* ── 转写 ─────────────────────────────────────────────────
 *
 * 输入有两条路，最后汇成同一个 { buffer, filename, mime, language, prompt, model, durationSec, source }：
 *   · multipart/form-data（浏览器 `fetch(url, { body: formData })` 就是这个）
 *   · application/json + audioBase64（curl / 脚本 / 测试方便用这个）
 */
async function handleTranscribe(req, res) {
  const contentType = String(req.headers['content-type'] || '');
  const raw = await readBodyBytes(req, AUDIO_BODY_LIMIT);

  let buffer = null;
  let filename = 'recording.webm';
  let clientMime = '';
  let fields = {};

  if (Multipart.isMultipart(contentType)) {
    const parts = Multipart.parse(raw, contentType, { maxBytes: AUDIO_BODY_LIMIT });
    fields = parts.fields;
    const file = parts.files.audio || parts.files.file || Object.values(parts.files)[0];
    if (!file) {
      return json(res, 400, { ok: false, message: '没收到音频：表单里要有一个叫 audio 的文件字段' });
    }
    buffer = file.buffer;
    filename = file.filename || filename;
    clientMime = file.contentType || '';
  } else {
    let body;
    try {
      body = JSON.parse(raw.toString('utf8').trim() || '{}');
    } catch {
      return json(res, 400, { ok: false, message: '请求体不是合法 JSON，也不是 multipart/form-data' });
    }
    fields = body;
    const b64 = String(body.audioBase64 || '');
    if (!b64) return json(res, 400, { ok: false, message: '没收到音频：缺 audioBase64' });
    try {
      buffer = Buffer.from(b64.replace(/^data:[^;]+;base64,/, ''), 'base64');
    } catch {
      return json(res, 400, { ok: false, message: 'audioBase64 解不开' });
    }
    filename = String(body.filename || filename);
    clientMime = String(body.mime || '');
  }

  if (!buffer || !buffer.length) {
    return json(res, 400, { ok: false, message: '音频是空的（录了 0 字节），再录一次' });
  }
  if (buffer.length > Audio.LIMITS.maxBytes) {
    return json(res, 413, {
      ok: false,
      message: `这段录音 ${(buffer.length / 1024 / 1024).toFixed(1)}MB，超过上游 25MB 的上限 —— 剪短一点再传`,
    });
  }

  // 扩展名一律由**内容**决定，不听客户端报的 mime（详见 lib/audio.js 的文件头）
  const sniffed = Audio.sniff(buffer);
  const nameForUpstream = sniffed.kind === 'unknown' ? filename : `recording.${sniffed.ext}`;
  const mimeForUpstream = sniffed.kind === 'unknown' ? clientMime || 'application/octet-stream' : sniffed.mime;

  const wantedLanguage = Languages.normalizeLanguage(fields.language);
  const prompt = Record.clip(fields.prompt || '', 800);
  const durationSec = Number(fields.durationSec) || 0;
  const source = ['mic', 'upload'].includes(fields.source) ? fields.source : durationSec > 0 ? 'mic' : 'upload';

  /**
   * 实时识别的「分段预览」。
   *
   * 这个网关没有流式 ASR（没有 websocket / realtime 接口，只有一次性 POST），
   * 所以「边说边识别」是这么做的：浏览器把已经说出来的那几秒切成一小段 WAV 发过来，
   * 我们只回文字。**不落档、不存音频** —— 一分钟的录音会发二三十次，
   * 每次存一条留档的话，抽屉里立刻就是一片垃圾。
   * 最终稿还是要靠停下来之后整段转一次（见 js/app.js 的收尾流程）。
   */
  const streamMode = ['1', 'true', 'yes', 'on'].includes(String(fields.stream == null ? '' : fields.stream).trim().toLowerCase());

  let result;
  if (!config.live) {
    result = Offline.transcribe({
      language: wantedLanguage,
      bytes: buffer.length,
      durationSec,
    });
  } else {
    const resolved = models.resolveModel(fields.model);
    if (resolved.offline) {
      result = Offline.transcribe({ language: wantedLanguage, bytes: buffer.length, durationSec });
    } else {
      try {
        const out = await Upstream.transcribe({
          apiKey: config.apiKey,
          baseUrl: config.baseUrl,
          model: resolved.model,
          buffer,
          filename: nameForUpstream,
          mime: mimeForUpstream,
          language: wantedLanguage,
          prompt,
          // 只有 whisper 系认 verbose_json（认的话能顺便拿到自动检测出的语种和时长，
          // **还有分句时间戳** —— 字幕和说话人划分全靠它）。
          // 认不得会自动退回 json 重试一次，见 upstream.transcribe。
          // 实时预览不需要时间戳，一律 json：省一次「verbose_json 被拒再重发」的机会。
          responseFormat: !streamMode && /^whisper/i.test(resolved.model) ? 'verbose_json' : 'json',
          // 预览块只试一次：重试的 5 秒退避会让实时预览越积越多，而预览本来就只是预览，
          // 掉了的块最终稿会补回来（最终稿是整段转的）。
          tries: streamMode ? 1 : undefined,
          log: (line) => console.log('  ' + line),
        });
        const detected = Languages.normalizeLanguage(out.language);
        result = {
          text: out.text,
          language: wantedLanguage,
          detectedLanguage: detected || '',
          duration: durationSec || out.duration,
          model: resolved.model,
          offline: false,
          usage: out.usage,
          segments: out.segments || [],
          note: resolved.note || '',
        };
      } catch (err) {
        const message = Upstream.redact((err && err.message) || String(err), config.apiKey);
        const status = err && err.name === 'UpstreamError' ? 502 : 500;
        // retryable：这次是上游抽风（那句 EOF 重试完还失败），**别让用户重录一遍**——
        // 浏览器那边还留着音频 blob，界面上的「重试转写」直接再发一次就行
        const retryable = Boolean(err && err.flaky) || (err && err.status >= 500);
        return json(res, status, {
          ok: false,
          message,
          model: resolved.model,
          retryable,
          stream: streamMode,
          hint: /模型|网关|定价/.test(message) ? '换一个检测通过的模型再试' : '',
        });
      }
    }
  }

  // 实时预览就到此为止：不落档、不存音频
  if (streamMode) {
    return json(res, 200, {
      ok: true,
      stream: true,
      text: result.text,
      model: result.model,
      language: result.language,
      durationSec: result.duration || durationSec,
      offline: Boolean(result.offline),
      note: result.note || '',
    });
  }

  // 分句时间戳（只有 whisper 系给）：
  //   · 直接存进留档 → 字幕用
  //   · 顺手拿去推说话人（音高 + 停顿，见 lib/speakers.js；这是推定，不是声纹）
  // 拿不到 segments 就两样都没有 —— 如实说，不编一份时间轴出来。
  const segments = Array.isArray(result.segments) ? result.segments : [];
  let speakers = null;
  let speakerNote = '';
  if (segments.length) {
    const out = Speakers.analyse({ segments, buffer, maxSpeakers: 3 });
    if (out.ok) {
      speakers = {
        speakers: out.speakers,
        turns: out.turns,
        confidence: out.confidence,
        note: out.note,
      };
    } else {
      speakerNote = out.message;
    }
  }

  // 转写完立刻落档：好不容易录的、好不容易转出来的，绝不能因为「忘了点保存」而丢。
  // 客户端接下来编辑，就是对同一条记录 PATCH。
  let record = null;
  try {
    const draft = Record.normalizeRecord({
      text: result.text,
      originalText: result.text,
      language: result.language || '',
      languageName: Languages.nameOf(result.language || ''),
      detectedLanguage: result.detectedLanguage || '',
      model: result.model,
      durationSec: result.duration || durationSec,
      source,
      offline: Boolean(result.offline),
      segments,
      speakers,
      createdAt: Record.nowIso(),
    });
    const saved = await history.saveAudio(draft.id, buffer, sniffed.kind === 'unknown' ? 'webm' : sniffed.ext);
    draft.audio = { file: saved.file, bytes: saved.bytes, mime: mimeForUpstream, format: saved.format };
    record = await history.create(draft);
  } catch (err) {
    // 落档失败不该让用户连文字都看不到 —— 文字照回，只是说一句没存上
    console.error('[history] 转写完没存上：', err && err.message);
    result = Object.assign({}, result, { note: `${result.note || ''}（这次没能存进留档：${err.message}）`.trim() });
  }

  return json(res, 200, {
    ok: true,
    text: result.text,
    model: result.model,
    language: result.language,
    detectedLanguage: result.detectedLanguage || '',
    languageName: Languages.nameOf(result.detectedLanguage || result.language || ''),
    durationSec: result.duration || durationSec,
    usage: result.usage || null,
    offline: Boolean(result.offline),
    note: result.note || '',
    // 分句时间戳 + 说话人推定（没有就是空，界面上会说明为什么没有）
    segments,
    timestamps: segments.length > 0,
    speakers,
    speakerNote,
    audio: record && record.audio ? record.audio : null,
    record,
  });
}

/* ── 转写之后的文字活：翻译 / 关键词 ───────────────────────────
 *
 * POST /api/enrich  { text, want: ['translate','keywords'], to, recordId, model }
 *
 * 为什么单独一个接口，而不是塞进 /api/transcribe 里：
 *   · 转写 7 秒、翻译 8 秒 —— 合成一个请求，用户要盯着空白的稿子等 15 秒才看见第一个字。
 *     分开之后文字先落地（能看、能改），译文随后自己补上来。
 *   · 失败也要分开算：网关抽风导致翻译失败，不该连刚转出来的文字都看不到。
 *
 * 带 recordId 就把结果直接写回那条留档 —— 页面那边不用再发一次 PATCH，
 * 也就不会和编辑器的自动保存抢同一个字段。
 */
async function handleEnrich(req, res) {
  const body = await readBody(req).catch(() => ({}));
  const text = String(body.text == null ? '' : body.text);
  const want = Array.isArray(body.want) ? body.want : [];
  if (!text.trim()) return json(res, 400, { ok: false, message: '没有可处理的正文' });
  if (!want.length) return json(res, 400, { ok: false, message: '没说要做哪件事：want 里要有 translate 或 keywords' });

  const candidates = Chat.pickChatModels(models.cache.all, process.env.AI_CHAT_MODEL);
  const out = await Enrich.run({
    text,
    want,
    to: body.to,
    from: body.from || body.language,
    live: config.live,
    reason: config.reason,
    model: body.model,
    candidates,
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    log: (line) => console.log('  ' + line),
  });

  // 写回留档（只有成功了才写；没成功就留着上一次的结果，别把好的清掉）
  let record = null;
  const id = String(body.recordId || '').trim();
  if (id) {
    const patch = {};
    if (out.translate && out.translate.ok && out.translate.text) {
      patch.translation = {
        text: out.translate.text,
        to: out.translate.to,
        toName: out.translate.toName,
        model: out.translate.model || out.model || '',
        sourceChars: text.length,
        at: Record.nowIso(),
      };
    }
    if (out.keywords && out.keywords.ok && out.keywords.items.length) {
      patch.keywords = out.keywords.items;
    }
    if (Object.keys(patch).length) {
      try {
        record = await history.update(id, patch);
      } catch (err) {
        console.error('[history] 译文 / 关键词没存上：', err && err.message);
      }
    }
  }

  return json(res, 200, Object.assign({}, out, { record, candidates: candidates.slice(0, 3) }));
}

/* ── 字幕 ─────────────────────────────────────────────────
 *
 * GET /api/history/:id/subtitle?format=srt|vtt
 *
 * 真时间戳（whisper 的 segments）→ 用真的；
 * 没有（gpt-4o-transcribe 不给时间戳）→ 按字数平均估，并在 note 里说明。
 * 这两种在界面上是不同的说法，导出的时候也一样 —— 不能让人拿一份估的时间轴去对帧。
 */
async function handleSubtitle(res, id, url) {
  const record = await history.get(id);
  if (!record) return json(res, 404, { ok: false, message: '这条转写已经不在了' });
  const format = url.searchParams.get('format') === 'vtt' ? 'vtt' : 'srt';
  const out = Subtitle.build({
    segments: record.segments,
    text: record.text,
    durationSec: record.durationSec,
    format,
  });
  if (!out.body) return json(res, 400, { ok: false, message: out.note || '这条没有可做成字幕的内容' });
  const name = `subtitle-${record.id}.${out.ext}`;
  res.writeHead(200, {
    'content-type': out.mime,
    'content-disposition': `attachment; filename="${name}"`,
    'cache-control': 'no-store',
    'x-subtitle-guessed': out.guessed ? '1' : '0',
    'x-subtitle-cues': String(out.cues),
  });
  res.end(out.body);
}

/* ── 模型 ─────────────────────────────────────────────────
 *
 * 界面要的是「哪些模型真的能语音转文字」。所以 /api/models 回的不只是名字，
 * 每个都带一个 state：verified（测通了）/ unavailable（测过，不通）/ untested / probing。
 * 1 秒静音的探针几乎不花钱，所以开机就在后台扫一遍（models.warmup）。
 */
async function handleModels(req, res, url) {
  const force = url.searchParams.get('refresh') === '1';
  if (!config.live) {
    return json(res, 200, {
      ok: true,
      live: false,
      engine: 'offline',
      current: '离线演示引擎',
      default: '',
      models: [],
      total: 0,
      source: 'offline',
      note: config.reason,
    });
  }
  const out = await models.list(force);
  // 有人打开页面、且后台还没扫过：顺手把探针跑起来（不挡这次响应）
  if (!models.warmupDone) models.warmup();

  return json(res, 200, {
    ok: out.ok,
    live: true,
    engine: 'live',
    baseUrl: config.baseUrl,
    default: config.transcribeModel,
    current: models.pickModel(),
    source: out.source,
    models: models.modelsForUi(),
    total: out.ok ? out.all.length : 0,
    audioModelsInList: out.source === 'upstream' ? out.transcribe.length : 0,
    cached: Boolean(out.cached),
    note: out.source === 'known' ? out.note : out.ok ? '' : out.error || '',
  });
}

/**
 * 手动检测一个模型（POST /api/models/verify { model }）。
 *
 * 注意这层的 `ok` 和结果的 `passed` 是**两件事**，别混：
 *   ok      这次请求本身有没有跑完（HTTP 通、模型名给了）
 *   passed  这个模型有没有检测通过
 * 搅在一起的话，一次「没通过」会让整个响应变成 ok:false，客户端会当成请求失败、
 * 连「这个模型不可用」那句人话都显示不出来。（这是踩过的坑，别再合回去。）
 */
async function handleVerify(req, res) {
  const body = await readBody(req).catch(() => ({}));
  const model = String(body.model || '').trim();
  if (!model) return json(res, 400, { ok: false, message: '先选一个模型再检测' });
  const out = await models.verify(model);
  return json(res, 200, {
    ok: true,
    passed: Boolean(out.ok),
    model: out.model || model,
    message: out.message || '',
    live: out.live !== false,
    offline: Boolean(out.offline),
    flaky: Boolean(out.flaky),
    status: out.status || 0,
    models: models.modelsForUi(),
  });
}

/** 把所有候选模型扫一遍（GET /api/models/probe） */
async function handleProbe(req, res, url) {
  const out = await models.probeAll({ force: url.searchParams.get('refresh') === '1' });
  return json(res, 200, {
    ok: true,
    live: out.live !== false,
    // results 是每次检测的原始结论；models 是界面用的状态清单（两样都要给）
    results: out.models || [],
    models: models.modelsForUi(),
    note: out.note || '',
  });
}

/* ── 留档 ─────────────────────────────────────────────────
 *
 * 全部是同步的本地文件操作（一条记录一个 json），不需要登录：
 * 这是个跑在本机 127.0.0.1 上的自用工具，留档就是这台机器上你一个人的。
 */
async function handleHistory(req, res, url, method) {
  const parts = url.pathname.split('/').filter(Boolean); // ['api','history', id?, 'audio'?]
  const id = parts[2] && parts[2] !== 'export' ? decodeURIComponent(parts[2]) : '';
  const sub = parts[3] || '';

  if (method === 'GET' && parts[2] === 'export') {
    const format = ['md', 'txt', 'json'].includes(url.searchParams.get('format')) ? url.searchParams.get('format') : 'md';
    const out = await history.exportAll(format, {
      q: url.searchParams.get('q') || '',
      language: url.searchParams.get('language') || '',
      starred: url.searchParams.get('starred') === '1',
    });
    res.writeHead(200, {
      'content-type': out.mime,
      'content-disposition': `attachment; filename="voice-transcripts-${Date.now()}.${out.ext}"`,
      'cache-control': 'no-store',
    });
    res.end(out.body);
    return;
  }

  // 回放原始录音
  if (method === 'GET' && id && sub === 'audio') {
    const file = await history.audioPath(id);
    if (!file) return json(res, 404, { ok: false, message: '这条记录没有留住录音文件' });
    const stat = await fs.promises.stat(file);
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'content-length': stat.size,
      'cache-control': 'no-store',
    });
    fs.createReadStream(file).pipe(res);
    return;
  }

  // 字幕：/api/history/:id/subtitle?format=srt|vtt
  if (method === 'GET' && id && sub === 'subtitle') {
    return handleSubtitle(res, id, url);
  }

  if (method === 'GET' && id) {
    const record = await history.get(id);
    if (!record) return json(res, 404, { ok: false, message: '这条转写已经不在了' });
    return json(res, 200, { ok: true, record });
  }

  if (method === 'GET') {
    const list = await history.list({
      q: url.searchParams.get('q') || '',
      language: url.searchParams.get('language') || '',
      starred: url.searchParams.get('starred') === '1',
      limit: Number(url.searchParams.get('limit')) || 50,
      offset: Number(url.searchParams.get('offset')) || 0,
    });
    return json(res, 200, Object.assign({ ok: true }, list, {
      languages: list.languages.map((l) => Object.assign({}, l, { name: Languages.nameOf(l.code) })),
    }));
  }

  if (method === 'POST') {
    // 新存一条。正常流程里转写完就已经落档了；这条是给「改的那条被删了」兜底的
    try {
      const body = await readBody(req);
      const record = await history.create(body.record || body);
      return json(res, 201, { ok: true, record, summary: Record.summarize(record) });
    } catch (err) {
      return json(res, 400, { ok: false, message: err.message });
    }
  }

  if (method === 'PATCH') {
    if (!id) return json(res, 400, { ok: false, message: '缺少记录 id' });
    const body = await readBody(req).catch(() => ({}));
    const record = await history.update(id, body);
    if (!record) return json(res, 404, { ok: false, message: '这条转写已经不在了' });
    return json(res, 200, { ok: true, record, summary: Record.summarize(record) });
  }

  if (method === 'DELETE') {
    // 只删录音、留文字。要排在「删记录」前面，不然 /api/history/:id/audio 会被当成删记录。
    if (id && sub === 'audio') {
      const record = await history.removeAudio(id);
      if (!record) {
        const exists = await history.get(id);
        return json(res, exists ? 400 : 404, {
          ok: false,
          message: exists ? '这条留档本来就没有录音' : '这条转写已经不在了',
        });
      }
      return json(res, 200, { ok: true, id, record, summary: Record.summarize(record) });
    }
    if (sub) return json(res, 404, { ok: false, message: `没有这个子路径：/${sub}` });

    // 清空必须显式带上 confirm，避免误触把留档全删了
    if (!id) {
      if (url.searchParams.get('confirm') !== '1') {
        return json(res, 400, { ok: false, message: '清空留档需要 confirm=1' });
      }
      const removed = await history.clear();
      return json(res, 200, { ok: true, removed });
    }
    const okDelete = await history.remove(id);
    if (!okDelete) return json(res, 404, { ok: false, message: '这条转写已经不在了' });
    return json(res, 200, { ok: true, id });
  }

  return json(res, 405, { ok: false, message: '不支持的方法' });
}

/* ── 静态文件 ───────────────────────────────────────────── */
/** 这些目录不给浏览器取：数据、测试、服务端代码 */
const DENY_DIRS = ['data', 'test', 'node_modules', 'scripts', 'lib'];
const DENY_FILES = ['server.js', 'package.json'];

function serveStatic(req, res, url) {
  const rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\/+/, '');
  const file = path.resolve(ROOT, rel);
  const inside = file === ROOT || file.startsWith(ROOT + path.sep);
  const blocked = DENY_DIRS.some((d) => rel === d || rel.startsWith(d + '/')) || DENY_FILES.includes(rel);

  if (!inside || blocked) {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('403 不允许访问');
    return;
  }

  fs.stat(file, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('404 找不到 ' + rel);
      return;
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'content-length': stat.size,
      'cache-control': 'no-cache',
    });
    fs.createReadStream(file).pipe(res);
  });
}

/* ── 路由 ───────────────────────────────────────────────── */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || HOST}`);
  const method = (req.method || 'GET').toUpperCase();

  if (!url.pathname.startsWith('/api/')) {
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('405 只支持 GET');
      return;
    }
    serveStatic(req, res, url);
    return;
  }

  try {
    // 同源检查拦在写操作的最前面（GET/HEAD 不改东西，也就不必挡）
    if (method !== 'GET' && method !== 'HEAD' && !sameOrigin(req)) {
      return json(res, 403, { ok: false, message: '跨站请求被拒绝' });
    }

    if (url.pathname === '/api/health' && method === 'GET') {
      return json(res, 200, {
        ok: true,
        app: APP.id,
        name: `${APP.name} · ${APP.subtitle}`,
        version: VERSION,
        engine: {
          live: config.live,
          model: config.live ? models.pickModel() : '离线演示引擎',
          baseUrl: config.live ? config.baseUrl : '',
          note: config.reason,
          keyFrom: config.keyFrom || '',
        },
        models: {
          total: models.cache.all.length,
          transcribe: models.cache.transcribe.length,
          source: models.cache.source,
        },
        limitMB: Math.round(Audio.LIMITS.maxBytes / 1024 / 1024),
        languages: Languages.LANGUAGES.length,
        history: { count: await history.count() },
        // 转写之外还能做什么：翻译 / 关键词要走对话模型，实时预览只靠转写接口本身
        features: {
          translate: config.live,
          keywords: config.live,
          streaming: true,
          speakers: true,
          subtitles: true,
        },
        chat: {
          live: config.live,
          model: config.live ? Chat.pickChatModels(models.cache.all, process.env.AI_CHAT_MODEL)[0] : '',
          note: config.live ? '' : '没接入模型：翻译和关键词提取都用不了，其余功能照常',
        },
      });
    }
    if (url.pathname === '/api/languages' && method === 'GET') {
      return json(res, 200, {
        ok: true,
        languages: Languages.forUi(),
        // 翻译的目标语言就是同一张表，去掉「自动检测」那一项
        targets: Languages.forUi().filter((l) => l.code),
      });
    }
    if (url.pathname === '/api/models' && method === 'GET') return handleModels(req, res, url);
    if (url.pathname === '/api/models/verify' && method === 'POST') return handleVerify(req, res);
    if (url.pathname === '/api/models/probe' && method === 'GET') return handleProbe(req, res, url);
    if (url.pathname === '/api/transcribe' && method === 'POST') return handleTranscribe(req, res);
    if (url.pathname === '/api/enrich' && method === 'POST') return handleEnrich(req, res);
    if (url.pathname === '/api/history' || url.pathname.startsWith('/api/history/')) {
      return handleHistory(req, res, url, method);
    }
    return json(res, 404, { ok: false, message: '没有这个接口：' + url.pathname });
  } catch (err) {
    console.error('[error]', req.method, url.pathname, err && err.stack ? err.stack : err);
    if (res.headersSent) {
      try {
        res.end();
      } catch {
        /* 已经断开 */
      }
      return;
    }
    return json(res, 500, { ok: false, message: (err && err.message) || '服务端出错了' });
  }
});

/* ── 启动 ───────────────────────────────────────────────── */
function banner(actualPort) {
  const where = `http://${HOST}:${actualPort}/`;
  console.log(`${APP.name} · ${APP.subtitle} 已启动：${where}`);
  if (config.live) {
    console.log(`  转写方式：已接入上游模型（Key 来自 ${config.keyFrom}），默认用 ${config.transcribeModel}`);
    console.log(`  上游地址：${config.baseUrl}`);
    console.log('  正在后台用 1 秒静音探针检测队列里的模型，界面上的模型下拉框会标出检测结果');
    const chatModel = Chat.pickChatModels(models.cache.all, process.env.AI_CHAT_MODEL)[0];
    console.log(`  翻译 / 关键词：走对话模型（${chatModel}）；实时识别靠分段转写（这个网关没有流式接口）`);
  } else {
    console.log(`  转写方式：${config.reason}`);
    console.log('  接入真实模型：设置 OPENAI_HK_API_KEY 或 OPENAI_API_KEY 后重启');
    console.log('  别家平台（中转、聚合）的 Key 还要设地址：AI_BASE_URL 或 OPENAI_BASE_URL（可选 AI_TRANSCRIBE_MODEL）');
  }
  console.log('  留档目录：' + path.join(DATA_DIR, 'history'));
  console.log('  录音目录：' + path.join(DATA_DIR, 'audio'));
  console.log('  浏览器要允许麦克风：录音是通过页面自己拿的，服务端不碰麦克风。');
  console.log('  按 Ctrl+C 停止。');
}

/**
 * 启动服务。测试里用 port=0 拿随机端口，所以这里把「监听」和「建服务」分开。
 * 监听之后才在后台探模型：探针要发网络请求，不能挡着服务起来。
 */
function start(options) {
  const opt = options || {};
  const want = opt.port === undefined ? BASE_PORT : Number(opt.port);
  let attempt = want;

  return new Promise((resolve, reject) => {
    const onError = (err) => {
      if (err.code === 'EADDRINUSE' && want !== 0 && attempt - want < 10) {
        console.warn(`端口 ${attempt} 已被占用，改用 ${attempt + 1}。`);
        attempt += 1;
        server.listen(attempt, HOST);
        return;
      }
      server.removeListener('error', onError);
      reject(err);
    };
    server.on('error', onError);
    server.once('listening', async () => {
      server.removeListener('error', onError);
      const actual = server.address().port;
      await statusStore.ready();
      if (opt.banner !== false) banner(actual);
      if (opt.probe !== false) {
        // 不 await：探针是后台的事，服务已经可以用了
        models.warmup().catch(() => {});
      }
      resolve({ port: actual, server });
    });
    server.listen(attempt, HOST);
  });
}

if (require.main === module) {
  start().catch((err) => {
    console.error('启动失败：', err && err.message ? err.message : err);
    process.exit(1);
  });
}

module.exports = { start, server, APP, VERSION };
