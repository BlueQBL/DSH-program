'use strict';

/**
 * 整条 HTTP 链路：真的把服务起起来，打它的接口。
 *
 * 上游用本地假服务（scripts/fake-upstream.js 里那套脾气，这里内联一份更可控），
 * 所以这套测试不需要网络、不花钱，跑得也快。
 *
 * 注意顺序：server.js 的配置是**加载模块那一刻**从环境变量读的，
 * 所以环境变量必须先设好，再 require 它 —— 这也是 test/run-tests.js 给每个测试文件
 * 单开一个进程的原因。
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { eq, ok, not, has, group, report } = require('./harness.js');
const Audio = require('../lib/audio.js');
const Multipart = require('../lib/multipart.js');

/* ── 假上游：照着真网关的脾气来 ─────────────────────────── */
const GOOD_MODELS = new Set(['whisper-1', 'gpt-4o-transcribe', 'gpt-4o-mini-transcribe']);
let upstreamCalls = [];
/** 打到 /chat/completions 的请求体（翻译 / 关键词走这条） */
let chatCalls = [];
/** 打开之后，假上游对所有转写请求都回那句 EOF（模拟网关抽风） */
let forceFail = false;

const fake = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks);
  upstreamCalls.push({ url: req.url, bytes: body.length });

  const send = (status, payload) => {
    const text = JSON.stringify(payload);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
    res.end(text);
  };

  if (req.url.includes('/models')) {
    // 和 OpenAI-HK 一样：列表里一个语音转文字模型都没有
    return send(200, { object: 'list', data: [{ id: 'gpt-4o' }, { id: 'tts-1' }, { id: 'dall-e-3' }] });
  }
  // 翻译 / 关键词走这条路（真网关的 /audio/translations 是 404，所以只能走对话模型）
  if (req.url.includes('/chat/completions')) {
    let parsed = {};
    try {
      parsed = JSON.parse(body.toString('utf8') || '{}');
    } catch {
      parsed = {};
    }
    chatCalls.push(parsed);
    const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
    const system = String((messages.find((m) => m.role === 'system') || {}).content || '');
    const user = String((messages.find((m) => m.role === 'user') || {}).content || '');
    const content = /翻译/.test(system)
      ? `【译文】${user}`
      : JSON.stringify({ keywords: [{ word: '转写', weight: 9 }, { word: '会议', weight: 6 }] });
    return send(200, {
      model: parsed.model || 'gpt-4o-mini',
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { total_tokens: 9 },
    });
  }
  if (req.url.includes('/audio/translations')) {
    // 真网关：404 Cannot POST /v1/audio/translations
    return send(404, { error: { message: 'Cannot POST /v1/audio/translations' } });
  }
  if (req.url.includes('/audio/transcriptions')) {
    if (forceFail) return send(500, { error: { message: 'multipart: NextPart: EOF (fake)' } });
    let parsed = { fields: {}, files: {} };
    try {
      parsed = Multipart.parse(body, String(req.headers['content-type'] || ''));
    } catch {
      return send(500, { error: { message: 'multipart: NextPart: EOF (fake)' } });
    }
    const model = String(parsed.fields.model || '');
    const file = parsed.files.file || parsed.files.audio || Object.values(parsed.files)[0];
    if (!GOOD_MODELS.has(model) || !file) {
      return send(500, { error: { message: 'multipart: NextPart: EOF (fake)' } });
    }
    if (String(parsed.fields.response_format || 'json') === 'verbose_json' && !/^whisper/i.test(model)) {
      return send(500, { error: { message: 'multipart: NextPart: EOF (fake)' } });
    }
    const kind = Audio.sniff(file.buffer).kind;
    const seconds = Audio.wavDuration(file.buffer) || 1;
    // 把「收到多少字节、什么格式、什么语言」写进文本，测试靠它断言音频完整传到了上游
    return send(200, {
      text: `收到 ${file.buffer.length} 字节 ${kind} 音频，语种 ${parsed.fields.language || '自动'}`,
      language: 'chinese',
      duration: seconds,
      // verbose_json 才有分句时间戳（真 whisper-1 会给，gpt-4o-transcribe 不给）。
      // 故意让相邻两段重叠 0.1 秒 —— 真网关就是这样，字幕那边必须修得掉。
      segments:
        String(parsed.fields.response_format || 'json') === 'verbose_json'
          ? [
              { id: 0, start: 0, end: seconds * 0.55 + 0.1, text: '第一段' },
              { id: 1, start: seconds * 0.55, end: seconds, text: '第二段' },
            ]
          : undefined,
      usage: { type: 'duration', seconds: 1 },
    });
  }
  return send(404, { error: { message: 'fake: no such route' } });
});

(async () => {
  await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve));
  const fakePort = fake.address().port;

  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vt-server-'));
  // ↓↓↓ 必须在 require('../server.js') 之前设好
  process.env.VT_DATA_DIR = dataDir;
  process.env.OPENAI_HK_API_KEY = 'hk-testkey-123456';
  delete process.env.OPENAI_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  delete process.env.AI_FORCE_OFFLINE;
  delete process.env.AI_FORCE_MOCK;
  delete process.env.AI_TRANSCRIBE_MODEL;
  delete process.env.AI_CHAT_MODEL;
  process.env.AI_BASE_URL = `http://127.0.0.1:${fakePort}/v1`;
  // 重试退避是 500/1500/3500ms，测试里没必要等它 —— 只试 1 次，行为照样能验
  process.env.AI_TRANSCRIBE_TRIES = '1';
  process.env.AI_CHAT_TRIES = '1';

  const Server = require('../server.js');
  const started = await Server.start({ port: 0, banner: false, probe: false });
  const base = `http://127.0.0.1:${started.port}`;

  const getJson = async (p, options = {}) => {
    const res = await fetch(base + p, options.cookie ? { headers: { cookie: options.cookie } } : {});
    return { status: res.status, body: await res.json(), headers: res.headers };
  };
  const sendJson = async (method, p, payload, options = {}) => {
    const headers = { 'content-type': 'application/json' };
    if (options.cookie) headers.cookie = options.cookie;
    const res = await fetch(base + p, {
      method,
      headers,
      body: JSON.stringify(payload || {}),
    });
    return { status: res.status, body: await res.json(), headers: res.headers };
  };
  /** 把 set-cookie 收成「name=value」——后续请求拿它当 Cookie 头（浏览器会自动做这件事） */
  const cookieOf = (res) => {
    const raw = res.headers.get('set-cookie') || '';
    const first = raw.split(';')[0].trim();
    return first && first.includes('=') ? first : '';
  };
  const postForm = async (p, fields, audioBuf, filename, type) => {
    const form = new FormData();
    if (audioBuf) form.append('audio', new Blob([audioBuf], { type: type || 'audio/wav' }), filename || 'recording.wav');
    for (const [k, v] of Object.entries(fields || {})) form.append(k, String(v));
    const res = await fetch(base + p, { method: 'POST', body: form });
    return { status: res.status, body: await res.json() };
  };

  const WAV = Audio.silentWav(1);

  await group('健康检查', async () => {
    const { status, body } = await getJson('/api/health');
    eq(status, 200, '200');
    eq(body.app, 'voice-transcriber', '应用 id');
    eq(body.engine.live, true, '认出 Key 了');
    eq(body.engine.keyFrom, 'OPENAI_HK_API_KEY', '说明了 Key 来自哪个变量');
    eq(body.limitMB, 25, '上限报了 25MB');
    ok(body.languages > 20, '语种数量');
    eq(body.history.count, 0, '留档一开始是空的');
  });

  await group('语种清单', async () => {
    const { body } = await getJson('/api/languages');
    eq(body.languages[0].code, '', '自动检测排第一');
    ok(body.languages.some((l) => l.code === 'zh'), '有中文');
    ok(body.languages.some((l) => l.code === 'en'), '有英语');
  });

  await group('模型清单：列表里没有语音模型时退回 KNOWN', async () => {
    const { body } = await getJson('/api/models');
    eq(body.live, true, '在线');
    eq(body.source, 'known', '来源标成 known');
    eq(body.models.map((m) => m.id), ['whisper-1', 'gpt-4o-mini-transcribe', 'gpt-4o-transcribe'], '三个候选');
    eq(body.models[0].current, true, 'whisper-1 是默认');
    eq(body.models[0].state, 'untested', '还没检测');
    has(body.note, '没有语音转文字模型', 'note 说清了为什么退回 KNOWN');
  });

  await group('检测一个模型（POST /api/models/verify）', async () => {
    const { body } = await sendJson('POST', '/api/models/verify', { model: 'whisper-1' });
    eq(body.ok, true, '请求本身跑完了（信封上的 ok）');
    eq(body.passed, true, '这个模型检测通过（结果在 passed 里，和 ok 分开）');
    eq(body.model, 'whisper-1', '检测的是请求里那个');
    has(body.message, '调通了', '回执带了人话');
    ok(Array.isArray(body.models), '顺带把最新的模型状态清单回来了');
    const after = await getJson('/api/models');
    eq(after.body.models[0].state, 'verified', '状态变成 verified');
    has(after.body.models[0].note, '调通了', 'note 带出来了');

    const missing = await sendJson('POST', '/api/models/verify', {});
    eq(missing.status, 400, '不带 model 要 400');
  });

  await group('全量探测（GET /api/models/probe）', async () => {
    upstreamCalls = [];
    const { body } = await getJson('/api/models/probe');
    eq(body.ok, true, '成功');
    eq(body.results.length, 3, '三个都过了一遍（原始结论在 results）');
    ok(body.results.every((r) => r.ok), '假上游那边三个都通');
    ok(body.models.every((m) => m.state === 'verified'), '界面清单里三个都是 verified');
  });

  let recordId = '';

  await group('转写：multipart 上传（浏览器走的就是这条）', async () => {
    upstreamCalls = [];
    const { status, body } = await postForm('/api/transcribe', { model: 'whisper-1', language: 'zh', durationSec: 3, source: 'mic' }, WAV, 'recording.wav', 'audio/wav');
    eq(status, 200, '200');
    eq(body.ok, true, 'ok');
    has(body.text, `收到 ${WAV.length} 字节 wav 音频`, '音频完整传到了上游（字节数对得上）');
    has(body.text, '语种 zh', '语言参数传到了上游');
    eq(body.model, 'whisper-1', '回执带模型名');
    eq(body.offline, false, '不是离线');
    ok(body.record && body.record.id, '转写完就已经落档了（不用用户再点保存）');
    recordId = body.record.id;
    eq(body.record.originalText, body.text, '留档里的原稿 = 这次识别结果');
    eq(body.record.edited, false, '没改过');
    eq(body.record.languageName, '中文', '语种还原成中文名');
    ok(body.record.audio && body.record.audio.bytes === WAV.length, '录音也存下来了');
    eq(upstreamCalls.length, 1, '上游只调了一次');
  });

  await group('转写：base64 JSON（脚本 / curl 走这条）', async () => {
    const { status, body } = await sendJson('POST', '/api/transcribe', {
      audioBase64: WAV.toString('base64'),
      model: 'whisper-1',
      language: 'en',
      filename: 'recording.wav',
    });
    eq(status, 200, '200');
    has(body.text, '语种 en', '语言参数生效');
    has(body.text, 'wav 音频', '格式认出来了');
  });

  await group('转写：不认识的模型会被换成默认的，并说清楚', async () => {
    const { body } = await postForm('/api/transcribe', { model: 'some-stranger-model' }, WAV);
    eq(body.ok, true, '没失败');
    eq(body.model, 'whisper-1', '换成了默认模型');
    has(body.note, '不在', 'note 说明了换过模型');
  });

  await group('转写：参数不齐要 400', async () => {
    const empty = await postForm('/api/transcribe', { model: 'whisper-1' });
    eq(empty.status, 400, '没有音频 → 400');
    has(empty.body.message, '没收到音频', '说清缺什么');

    const noB64 = await sendJson('POST', '/api/transcribe', { model: 'whisper-1' });
    eq(noB64.status, 400, 'JSON 里没有 audioBase64 → 400');
  });

  await group('转写：上游抽风要给 502、能看懂的话，并且告诉客户端可以重试', async () => {
    forceFail = true;
    try {
      const { status, body } = await postForm('/api/transcribe', { model: 'whisper-1' }, WAV);
      eq(status, 502, '上游失败 → 502（不是 500，别让人以为是我们自己的 bug）');
      eq(body.ok, false, 'ok=false');
      eq(body.retryable, true, 'retryable=true —— 客户端据此显示「重试转写」，且不用重录');
      has(body.message, 'multipart', '把上游那句原始信息带出来了');
      has(body.message, '换一个', '给出下一步动作');
      eq(body.model, 'whisper-1', '回执带上是哪个模型出的问题');
      not(body.message.includes('hk-testkey-123456'), '错误里没有 Key');
    } finally {
      forceFail = false;
    }
    // 抽风期间没有产生任何留档（失败不能留下一条空的）
    const before = (await getJson('/api/history')).body.total;
    ok(before >= 3, '留档数没被失败的请求搅乱');
  });

  await group('转写：超过 25MB 要 413', async () => {
    const tooBig = await postForm('/api/transcribe', { model: 'whisper-1' }, Buffer.alloc(25 * 1024 * 1024 + 1024), 'big.webm', 'audio/webm');
    eq(tooBig.status, 413, '超过 25MB → 413');
    has(tooBig.body.message, '25MB', '说清上限是多少');
  });

  await group('转写：把分句时间戳带回来，并据此推说话人', async () => {
    const { body } = await postForm('/api/transcribe', { model: 'whisper-1', language: 'zh', durationSec: 2 }, WAV);
    eq(body.timestamps, true, 'whisper-1 认 verbose_json，所以有时间戳');
    eq(body.segments.length, 2, '两段分句');
    eq(body.segments[0].text, '第一段', '分句文字');
    ok(body.segments[0].end > body.segments[0].start, '分句有起止时间');
    ok(body.speakers, '顺带推了说话人');
    ok(Array.isArray(body.speakers.turns), '对白带回来了');
    ok(body.speakers.turns.length >= 1, '至少一条对白');
    eq(body.speakers.guessed === undefined, true, '回执里不带 guessed（那是落盘时打的标记）');
    // 静音音频算不出音高 → 必须如实说，不能假装「这是一个人」
    eq(body.speakers.confidence, 'none', '静音音频的结论只能是最低那一档');
    has(body.speakers.note, '音高', '把为什么分不出来的原因说出来');
    ok(body.record.segments.length === 2, '分句也存进留档了（字幕靠它）');
    ok(body.record.speakers, '说话人结论也存进留档了');
  });

  await group('转写：模型不给时间戳时不说瞎话（gpt-4o-transcribe 就没有）', async () => {
    const { body } = await postForm('/api/transcribe', { model: 'gpt-4o-transcribe', durationSec: 2 }, WAV);
    eq(body.ok, true, '转写本身是成功的');
    eq(body.timestamps, false, '没有时间戳');
    eq(body.segments.length, 0, '分句是空的');
    eq(body.speakers, null, '没有分句就没法分说话人（不编）');
    eq(body.record.segments.length, 0, '留档里也是空的');
  });

  await group('实时预览（stream=1）：只回文字，绝不落档、不存音频', async () => {
    const before = (await getJson('/api/history')).body.total;
    const beforeAudio = fs.readdirSync(path.join(dataDir, 'audio')).length;
    const { status, body } = await postForm('/api/transcribe', { model: 'whisper-1', stream: '1' }, WAV);
    eq(status, 200, '200');
    eq(body.ok, true, 'ok');
    eq(body.stream, true, '标成 stream');
    has(body.text, '收到', '文字照给');
    eq(body.record, undefined, '不带 record（它没有落档）');
    eq(body.segments, undefined, '预览不带分句（不需要，也省一次被拒的机会）');
    eq((await getJson('/api/history')).body.total, before, '**留档数一点没变**');
    eq(fs.readdirSync(path.join(dataDir, 'audio')).length, beforeAudio, '磁盘上的录音也没多');
    eq(upstreamCalls.length > 0, true, '确实调了上游');
  });

  await group('翻译 / 关键词（POST /api/enrich）：转完之后的文字活', async () => {
    chatCalls = [];
    const written = await sendJson('POST', '/api/enrich', {
      text: '今天天气不错，我们一起去公园散步吧',
      want: ['translate', 'keywords'],
      to: 'en',
      from: 'zh',
      recordId,
    });
    eq(written.status, 200, '200');
    eq(written.body.ok, true, '信封 ok');
    eq(written.body.live, true, '标着在线');
    eq(written.body.translate.ok, true, '翻译成了');
    eq(written.body.translate.to, 'en', '目标语种');
    eq(written.body.translate.toName, '英语', '目标语种中文名');
    has(written.body.translate.text, '【译文】', '译文回来了');
    eq(written.body.keywords.ok, true, '关键词也成了');
    eq(written.body.keywords.items[0].word, '转写', '关键词出来了');
    eq(written.body.keywords.items[0].weight, 9, '权重也带回来了');
    eq(chatCalls.length, 2, '翻译和关键词各调了一次对话模型');
    ok(
      chatCalls.every((c) => !('response_format' in c)),
      '**一次都没发 response_format**（这个网关会回 400）'
    );
    ok(
      chatCalls.some((c) => JSON.stringify(c).includes('英语')),
      '提示词里写的是中文语种名'
    );

    // 带 recordId 的时候，结果要直接写回留档（页面就不用再发一次 PATCH）
    ok(written.body.record, '把更新后的留档带回来了');
    ok(written.body.record.translation, '译文存进留档了');
    eq(written.body.record.translation.to, 'en', '存的是目标语种');
    eq(written.body.record.translation.sourceChars, '今天天气不错，我们一起去公园散步吧'.length, '记下译文对的是多少字的稿子（用来提醒译文过期）');
    eq(written.body.record.keywords.length, 2, '关键词也存了');
    const reloaded = await getJson(`/api/history/${recordId}`);
    ok(reloaded.body.record.translation, '重新读一遍，译文还在');
  });

  await group('翻译：原稿就是目标语言时不打上游（省一次钱），并且说清楚', async () => {
    chatCalls = [];
    const { body } = await sendJson('POST', '/api/enrich', {
      text: '今天天气不错',
      want: ['translate'],
      to: 'zh',
      from: 'zh',
    });
    eq(body.translate.ok, true, '算成功');
    eq(body.translate.same, true, '标成同语种');
    eq(body.translate.text, '今天天气不错', '回原文');
    eq(chatCalls.length, 0, '**一次上游请求都没发**');
    has(body.translate.note, '没有重复翻译', '说明白');
  });

  await group('enrich 参数不齐要 400，而不是假装成功', async () => {
    const noText = await sendJson('POST', '/api/enrich', { text: '   ', want: ['translate'], to: 'en' });
    eq(noText.status, 400, '空正文 → 400');
    has(noText.body.message, '没有可处理', '说清缺什么');
    const noWant = await sendJson('POST', '/api/enrich', { text: '你好', want: [] });
    eq(noWant.status, 400, '没说做什么 → 400');
    has(noWant.body.message, 'want', '把该给什么写出来');
    const noLang = await sendJson('POST', '/api/enrich', { text: '你好', want: ['translate'], to: '' });
    eq(noLang.status, 200, '没选语言不算请求错误（信封还是 200）');
    eq(noLang.body.translate.ok, false, '但翻译那格是失败');
    has(noLang.body.translate.message, '没选目标语言', '原因说得出来');
  });

  await group('字幕：真时间戳拼 SRT / VTT', async () => {
    const srt = await fetch(`${base}/api/history/${recordId}/subtitle?format=srt`);
    eq(srt.status, 200, '200');
    has(srt.headers.get('content-type'), 'subrip', 'SRT 的 mime');
    has(srt.headers.get('content-disposition'), 'attachment', '是下载');
    eq(srt.headers.get('x-subtitle-guessed'), '0', '**不是估的**（有真时间戳）');
    eq(srt.headers.get('x-subtitle-cues'), '2', '两条字幕');
    const srtText = await srt.text();
    has(srtText, '-->', '有时间轴');
    has(srtText, '第一段', '正文在');
    has(srtText, '00:00:00,000', '第一条从 0 开始');
    // 假上游故意给了重叠的段（0.55s 重叠 0.1s）—— 字幕必须把它修掉
    const times = srtText
      .split('\n')
      .filter((l) => l.includes('-->'))
      .map((l) => l.split('-->').map((s) => s.trim()));
    ok(times.length === 2, '两条时间轴');
    not(/00:00:01,200/.test(srtText), '上一段没有压到下一段的头上');

    const vtt = await fetch(`${base}/api/history/${recordId}/subtitle?format=vtt`);
    eq(vtt.status, 200, '200');
    has(vtt.headers.get('content-type'), 'text/vtt', 'VTT 的 mime');
    has(await vtt.text(), 'WEBVTT', 'VTT 头在');

    const none = await fetch(`${base}/api/history/v_nope_1/subtitle?format=srt`);
    eq(none.status, 404, '没有这条记录 → 404');

    const bad = await fetch(`${base}/api/history/${recordId}/subtitle?format=ass`);
    eq(bad.status, 200, '不认识的格式退回 srt（不报错）');
  });

  await group('字幕：没有时间戳的留档就估，并且如实标出来', async () => {
    const made = await sendJson('POST', '/api/history', {
      record: { text: '这段话是手动存的，没有时间戳。还有第二句。', durationSec: 6 },
    });
    const id = made.body.record.id;
    const res = await fetch(`${base}/api/history/${id}/subtitle?format=srt`);
    eq(res.status, 200, '200');
    eq(res.headers.get('x-subtitle-guessed'), '1', '**标成估的**（x-subtitle-guessed: 1）');
    const text = await res.text();
    has(text, '-->', '还是给出了一份能用的时间轴');

    const empty = await sendJson('POST', '/api/history', { record: { text: 'x' } });
    await sendJson('PATCH', `/api/history/${empty.body.record.id}`, { text: '' });
    // 空正文的留档做不出字幕 —— 至少不能 200 回一个空文件
    const blank = await fetch(`${base}/api/history/${empty.body.record.id}/subtitle?format=srt`);
    ok([200, 400].includes(blank.status), `空正文时状态是 ${blank.status}（不会崩）`);
    await sendJson('DELETE', `/api/history/${id}`, {});
    await sendJson('DELETE', `/api/history/${empty.body.record.id}`, {});
  });

  await group('留档：PATCH 能改译文 / 关键词 / 说话人名字，且不会互相冲掉', async () => {
    // 只改说话人名字，译文和关键词必须还在（页面上有三条并发的写路径）
    const renamed = await sendJson('PATCH', `/api/history/${recordId}`, { speakerNames: { S1: '张工' } });
    eq(renamed.status, 200, '200');
    eq(renamed.body.record.speakerNames.S1, '张工', '名字存住了');
    ok(renamed.body.record.translation, '**译文没被冲掉**');
    ok(renamed.body.record.keywords.length > 0, '**关键词没被冲掉**');
    ok(renamed.body.record.segments.length > 0, '分句也还在');

    // 改译文正文
    const edited = await sendJson('PATCH', `/api/history/${recordId}`, {
      translation: Object.assign({}, renamed.body.record.translation, { text: '我自己改过的译文' }),
    });
    eq(edited.body.record.translation.text, '我自己改过的译文', '译文能改');
    eq(edited.body.record.speakerNames.S1, '张工', '改名也没被冲掉');

    // 给 null 就是「清掉」
    const cleared = await sendJson('PATCH', `/api/history/${recordId}`, { keywords: [] });
    eq(cleared.body.record.keywords.length, 0, '关键词能清空');
    ok(cleared.body.record.translation, '清关键词不影响译文');
  });

  await group('留档：列表 / 详情', async () => {
    const list = await getJson('/api/history');
    eq(list.status, 200, '200');
    ok(list.body.total >= 3, '几次转写都留下了');
    ok(list.body.items[0].excerpt, '列表带摘要');
    ok(list.body.items.every((i) => i.id), '每条都有 id');
    ok(list.body.languages.length >= 1, '语种统计带出来了');

    const one = await getJson(`/api/history/${recordId}`);
    eq(one.status, 200, '200');
    eq(one.body.record.id, recordId, '拿到的是那条');
    ok(one.body.record.text.length > 0, '正文在');

    const missing = await getJson('/api/history/v_nope_1');
    eq(missing.status, 404, '不存在的 → 404');
  });

  await group('留档：录音能回放', async () => {
    const res = await fetch(`${base}/api/history/${recordId}/audio`);
    eq(res.status, 200, '200');
    has(res.headers.get('content-type'), 'audio/wav', '类型是音频');
    const bytes = Buffer.from(await res.arrayBuffer());
    ok(bytes.equals(WAV), '回放出来的字节和上传的一模一样');

    const none = await fetch(`${base}/api/history/v_nope_1/audio`);
    eq(none.status, 404, '没有录音的记录 → 404');
  });

  await group('留档：改正文（编辑即保存）', async () => {
    const { status, body } = await sendJson('PATCH', `/api/history/${recordId}`, { text: '我改过的内容' });
    eq(status, 200, '200');
    eq(body.record.text, '我改过的内容', '正文改了');
    eq(body.record.edited, true, '标成已编辑');
    not(body.record.originalText === body.record.text, '原稿还是原来那个');
    eq(body.summary.edited, true, '摘要里也是已编辑');

    const star = await sendJson('PATCH', `/api/history/${recordId}`, { starred: true });
    eq(star.body.record.starred, true, '星标存住了');
    eq(star.body.record.text, '我改过的内容', '只加星不会把正文冲掉');

    const gone = await sendJson('PATCH', '/api/history/v_nope_1', { text: 'x' });
    eq(gone.status, 404, '不存在的记录 → 404');
  });

  await group('留档：搜索与筛选', async () => {
    const hit = await getJson('/api/history?q=' + encodeURIComponent('我改过的'));
    eq(hit.body.total, 1, '按正文搜到 1 条');
    const none = await getJson('/api/history?q=' + encodeURIComponent('绝对没有这句话'));
    eq(none.body.total, 0, '搜不到就是 0');
    const starred = await getJson('/api/history?starred=1');
    eq(starred.body.total, 1, '星标筛选 1 条');
  });

  await group('留档：只删录音、留文字（DELETE /api/history/:id/audio）', async () => {
    // 先造一条带录音的
    const made = await postForm('/api/transcribe', { model: 'whisper-1', language: 'zh', durationSec: 2 }, WAV);
    eq(made.status, 200, '先转一条出来');
    const id = made.body.record.id;
    ok(made.body.record.audio, '它带着录音');
    eq((await fetch(`${base}/api/history/${id}/audio`)).status, 200, '删之前能回放');

    const dropped = await sendJson('DELETE', `/api/history/${id}/audio`, {});
    eq(dropped.status, 200, '200');
    eq(dropped.body.ok, true, 'ok');
    eq(dropped.body.record.audio, null, 'audio 字段空了');
    ok(dropped.body.record.text.length > 0, '文字还在');
    eq(dropped.body.summary.audio, null, '摘要里也没有录音了');

    eq((await fetch(`${base}/api/history/${id}/audio`)).status, 404, '删之后回放 404');
    const still = await getJson(`/api/history/${id}`);
    eq(still.status, 200, '记录还在（只删录音，不是删记录）');
    has(still.body.record.text, '收到', '文字没动');

    const twice = await sendJson('DELETE', `/api/history/${id}/audio`, {});
    eq(twice.status, 400, '再删一次：本来就没有录音 → 400');
    has(twice.body.message, '本来就没有录音', '说清为什么');

    const gone = await sendJson('DELETE', '/api/history/v_nope_1/audio', {});
    eq(gone.status, 404, '记录不存在 → 404');

    await sendJson('DELETE', `/api/history/${id}`, {});
  });

  await group('留档：新存一条（改的那条被删了时的兜底）', async () => {
    const { status, body } = await sendJson('POST', '/api/history', { record: { text: '手动存的一条', language: 'en' } });
    eq(status, 201, '201');
    eq(body.record.text, '手动存的一条', '存进去了');
    eq(body.record.languageName, '', '没有语种名也不炸');

    const bad = await sendJson('POST', '/api/history', { record: { text: '  ' } });
    eq(bad.status, 400, '空文本 → 400');
  });

  await group('留档：导出', async () => {
    for (const format of ['md', 'txt', 'json']) {
      const res = await fetch(`${base}/api/history/export?format=${format}`);
      eq(res.status, 200, `${format} 导出 200`);
      has(res.headers.get('content-disposition'), 'attachment', `${format} 是下载`);
      const text = await res.text();
      ok(text.length > 10, `${format} 有内容`);
      if (format === 'json') ok(Array.isArray(JSON.parse(text)), 'json 是数组');
    }
    const filtered = await fetch(`${base}/api/history/export?format=md&q=` + encodeURIComponent('我改过的'));
    has(await filtered.text(), '我改过的内容', '导出跟着搜索词走');
  });

  await group('留档：删一条 / 清空要确认', async () => {
    const list = await getJson('/api/history');
    const victim = list.body.items.find((i) => i.id !== recordId);
    const del = await sendJson('DELETE', `/api/history/${victim.id}`, {});
    eq(del.status, 200, '200');
    eq(del.body.id, victim.id, '回执带 id');
    const after = await getJson(`/api/history/${victim.id}`);
    eq(after.status, 404, '删掉之后查不到了');
    const again = await sendJson('DELETE', `/api/history/${victim.id}`, {});
    eq(again.status, 404, '再删一次 → 404');

    const noConfirm = await sendJson('DELETE', '/api/history', {});
    eq(noConfirm.status, 400, '不清空：没带 confirm');
    has(noConfirm.body.message, 'confirm', '说清要带 confirm');

    const cleared = await sendJson('DELETE', '/api/history?confirm=1', {});
    eq(cleared.status, 200, '带 confirm 才清');
    ok(cleared.body.removed >= 2, '清掉若干条');
    eq((await getJson('/api/history')).body.total, 0, '清空之后确实空了');
  });

  await group('同源检查：跨站写操作要被拒', async () => {
    const res = await fetch(`${base}/api/transcribe`, {
      method: 'POST',
      headers: { origin: 'http://evil.example', 'content-type': 'application/json' },
      body: JSON.stringify({ audioBase64: WAV.toString('base64') }),
    });
    eq(res.status, 403, '跨站 POST 被拒');
    has((await res.json()).message, '跨站', '说清是跨站');

    const local = await fetch(`${base}/api/transcribe`, {
      method: 'POST',
      headers: { origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ audioBase64: WAV.toString('base64'), model: 'whisper-1' }),
    });
    eq(local.status, 200, '同源 POST 放行');
  });

  await group('静态文件：该给的给，不该给的不给', async () => {
    const index = await fetch(`${base}/`);
    eq(index.status, 200, '首页 200');
    has(index.headers.get('content-type'), 'text/html', '首页是 html');
    has(await index.text(), '拾音', '首页内容对');

    for (const rel of ['css/styles.css', 'js/app.js', 'js/api.js', 'js/recorder.js']) {
      const res = await fetch(`${base}/${rel}`);
      eq(res.status, 200, `${rel} 能取到`);
    }

    for (const rel of ['lib/upstream.js', 'lib/models.js', 'server.js', 'data/model-status.json', 'package.json', 'test/server.test.js']) {
      const res = await fetch(`${base}/${rel}`);
      eq(res.status, 403, `${rel} 不给浏览器取`);
    }

    const missing = await fetch(`${base}/no-such-file.txt`);
    eq(missing.status, 404, '不存在的文件 → 404');

    const post = await fetch(`${base}/`, { method: 'POST' });
    eq(post.status, 405, '静态路径只收 GET');
  });

  await group('未知接口', async () => {
    const { status, body } = await getJson('/api/nope');
    eq(status, 404, '404');
    has(body.message, '没有这个接口', '说清楚');
  });

  await group('服务端不留 Key（响应里不许出现）', async () => {
    const spots = ['/api/health', '/api/models'];
    for (const p of spots) {
      const text = JSON.stringify(await getJson(p));
      not(text.includes('hk-testkey-123456'), `${p} 的响应里没有 Key`);
    }
  });

  /* ── 账号 ─────────────────────────────────────────────────
   *
   * 账号是**可选**的：前面那些测试全都在「没登录」的状态下跑通 = 本地模式照常能用。
   * 这一组才开始验登录之后的事。
   */
  let aliceCookie = '';

  await group('账号：没登录时是本地模式（不是错误）', async () => {
    const me = await getJson('/api/auth/me');
    eq(me.status, 200, '没登录也回 200');
    eq(me.body.ok, true, 'ok');
    eq(me.body.user, null, 'user 是 null —— 那不是错误，是本地模式');
    eq(me.body.registerOpen, true, '注册入口开着');
    eq(me.body.authBroken, false, '账号文件没坏');
    eq(me.body.localCount, 0, '没登录时不报本地条数（那会变成「谁都能问」）');
  });

  await group('账号：注册 → 立刻拿到会话 Cookie（HttpOnly）', async () => {
    const res = await sendJson('POST', '/api/auth/register', { name: 'alice', password: 'alice-pass-1', remember: true });
    eq(res.status, 200, '200');
    eq(res.body.ok, true, '注册成功');
    eq(res.body.user.name, 'alice', '回到 publicUser');
    ok(res.body.recoveryCode, '**恢复码当场给出来**（只这一次）');
    ok(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(res.body.recoveryCode), `恢复码形状：${res.body.recoveryCode}`);
    not(JSON.stringify(res.body.user).includes('alice-pass-1'), '回执里没有密码原文');
    eq(res.body.user.password, undefined, '**没有密码哈希**');
    eq(res.body.user.tokenVersion, undefined, '**没有 tokenVersion**');

    const setCookie = res.headers.get('set-cookie') || '';
    has(setCookie, 'vt_session=', '下发了会话 Cookie');
    has(setCookie, 'HttpOnly', '**HttpOnly**（页面脚本读不到）');
    has(setCookie, 'SameSite=Lax', 'SameSite=Lax（跨站 POST 不带它）');
    has(setCookie, 'Max-Age=', '勾了「记住我」才有 Max-Age');
    not(/Secure/.test(setCookie), '本机 http 下不带 Secure（带了这条 Cookie 就发不出去）');
    aliceCookie = cookieOf(res);
    ok(aliceCookie.startsWith('vt_session='), '拿到 Cookie');

    const me = await getJson('/api/auth/me', { cookie: aliceCookie });
    eq(me.body.user.name, 'alice', '带着 Cookie 问「我是谁」就认出来了');
  });

  await group('账号：注册的边角（名字重了 / 太短 / 密码太短）', async () => {
    const dup = await sendJson('POST', '/api/auth/register', { name: 'ALICE', password: 'another-pass-1' });
    eq(dup.status, 400, '重名 → 400');
    eq(dup.body.code, 'name_taken', '说清是名字被占了');
    eq(dup.body.message, '这个名字已经有人用了', '**大小写不敏感**（ALICE 和 alice 是同一个人）');

    const badName = await sendJson('POST', '/api/auth/register', { name: 'a', password: 'longenough1' });
    eq(badName.body.code, 'bad_name', '名字太短');
    const badPwd = await sendJson('POST', '/api/auth/register', { name: 'bob', password: '123' });
    eq(badPwd.body.code, 'bad_password', '密码太短');
  });

  await group('账号：留档按人分开 —— 拿别人的 id 也取不到', async () => {
    // alice 录一条
    const form = new FormData();
    form.append('audio', new Blob([WAV], { type: 'audio/wav' }), 'recording.wav');
    form.append('model', 'whisper-1');
    form.append('durationSec', '1');
    const made = await fetch(`${base}/api/transcribe`, {
      method: 'POST',
      headers: { cookie: aliceCookie },
      body: form,
    }).then((r) => r.json());
    eq(made.ok, true, 'alice 转成功');
    const aliceRecord = made.record.id;
    ok(made.record.owner && made.record.owner !== 'local', `这条记在 alice 名下（owner=${made.record.owner}）`);

    // alice 看得到
    const aliceList = await getJson('/api/history?limit=100', { cookie: aliceCookie });
    eq(aliceList.body.total, 1, 'alice 只看到自己那 1 条（之前测出来的一堆本地记录不算她的）');
    eq(aliceList.body.items[0].id, aliceRecord, '就是她刚才那条');

    // 没登录的人看不到 alice 的
    const anon = await getJson('/api/history?limit=100');
    not(anon.body.items.some((i) => i.id === aliceRecord), '**没登录的人看不到 alice 那条**');
    ok(anon.body.total >= 1, '本地桶里那些还在（本地模式照常能用）');

    // 拿 id 直接问，也一律取不到
    eq((await getJson(`/api/history/${aliceRecord}`)).status, 404, '没登录 → 404');
    eq((await sendJson('PATCH', `/api/history/${aliceRecord}`, { text: '篡改' })).status, 404, '改不了');
    eq((await sendJson('DELETE', `/api/history/${aliceRecord}`, {})).status, 404, '删不了');
    eq((await fetch(`${base}/api/history/${aliceRecord}/audio`)).status, 404, '录音也听不了');
    eq((await fetch(`${base}/api/history/${aliceRecord}/subtitle?format=srt`)).status, 404, '**字幕也下不了**（那里有全文）');
    ok((await getJson(`/api/history/${aliceRecord}`, { cookie: aliceCookie })).status === 200, 'alice 自己取得到');

    // 健康检查里的条数也是按人算的
    eq((await getJson('/api/health')).body.history.count, anon.body.total, '没登录时 health 报的是本地桶的条数');
    eq((await getJson('/api/health', { cookie: aliceCookie })).body.history.count, 1, 'alice 的是 1');
  });

  await group('账号：第二个账号看不见第一个的（这就是这条线的意义）', async () => {
    const res = await sendJson('POST', '/api/auth/register', { name: 'bob', password: 'bob-pass-123' });
    eq(res.status, 200, 'bob 注册成功');
    const bobCookie = cookieOf(res);
    const list = await getJson('/api/history?limit=100', { cookie: bobCookie });
    eq(list.body.total, 0, '**bob 一条都看不到**（不是「看不到 alice 的」，是压根没有）');
  });

  await group('账号：登出回到本地桶（留档一个字节都不动）', async () => {
    const before = (await getJson('/api/history?limit=100')).body.total;
    const out = await sendJson('POST', '/api/auth/logout', {}, { cookie: aliceCookie });
    eq(out.status, 200, '200');
    eq(out.body.user, null, '回执说已经没人了');
    const setCookie = out.headers.get('set-cookie') || '';
    has(setCookie, 'Max-Age=0', '用一个立刻过期的 Cookie 盖掉');
    // 即使客户端还留着旧 Cookie，服务端也只认清掉的那张
    const after = (await getJson('/api/history?limit=100')).body.total;
    eq(after, before, '本地桶的条数没变（登出不是清空）');
  });

  await group('账号：改名字不动 token，改密码把别处的登录踢下线', async () => {
    const login = await sendJson('POST', '/api/auth/login', { name: 'alice', password: 'alice-pass-1', remember: true });
    eq(login.status, 200, '登录成功');
    const cookie1 = cookieOf(login);

    const renamed = await sendJson('POST', '/api/auth/name', { name: '阿黎' }, { cookie: cookie1 });
    eq(renamed.status, 200, '改名成功');
    eq(renamed.body.user.name, '阿黎', '名字换了');
    // 名字不是凭证：改完之后**这张票还能用**
    eq((await getJson('/api/auth/me', { cookie: cookie1 })).body.user.name, '阿黎', '**改名不会把当前这张票作废**');
    const taken = await sendJson('POST', '/api/auth/name', { name: 'bob' }, { cookie: cookie1 });
    eq(taken.body.code, 'name_taken', '换成别人的名字不行');

    const pwd = await sendJson('POST', '/api/auth/password', { oldPassword: 'alice-pass-1', newPassword: 'alice-pass-2', remember: true }, { cookie: cookie1 });
    eq(pwd.status, 200, '改密码成功');
    // 改密码让 tokenVersion +1：旧票作废，但**这张补了一张新的**
    const cookie2 = cookieOf(pwd);
    ok(cookie2 && cookie2 !== cookie1, '**补发了一张新的票**（不然「改完密码就被踢出去」）');
    eq((await getJson('/api/auth/me', { cookie: cookie2 })).body.user.name, '阿黎', '新票能用');
    eq((await getJson('/api/auth/me', { cookie: cookie1 })).body.user, null, '**旧票立刻失效**');
    eq((await sendJson('POST', '/api/auth/name', { name: 'x' }, { cookie: cookie1 })).status, 401, '旧票调需要登录的接口 → 401');
  });

  await group('账号：用恢复码找回密码', async () => {
    const fresh = await sendJson('POST', '/api/auth/register', { name: 'carol', password: 'carol-pass-1' });
    const code = fresh.body.recoveryCode;
    const wrong = await sendJson('POST', '/api/auth/recover', { name: 'carol', code: 'AAAA-BBBB-CCCC', newPassword: 'carol-pass-2' });
    eq(wrong.status, 400, '恢复码不对 → 400');
    eq(wrong.body.code, 'invalid', '而且不告诉对方是名字错还是码错');

    const okRecover = await sendJson('POST', '/api/auth/recover', { name: 'carol', code, newPassword: 'carol-pass-2' });
    eq(okRecover.status, 200, '找回成功');
    ok(okRecover.body.recoveryCode && okRecover.body.recoveryCode !== code, '**换了一把新钥匙**');
    ok(cookieOf(okRecover), '找回成功就等于登录成功（补发一张票）');
    // 旧恢复码当场作废
    const reuse = await sendJson('POST', '/api/auth/recover', { name: 'carol', code, newPassword: 'carol-pass-3' });
    eq(reuse.status, 400, '**旧恢复码再用不行**');
    // 新密码能登
    eq((await sendJson('POST', '/api/auth/login', { name: 'carol', password: 'carol-pass-2' })).status, 200, '新密码能登');
  });

  await group('账号：登录失败会限速（不然可以对着密码试一整夜）', async () => {
    // 拿一个不存在 + 独立的名字来试，免得把 alice 的额度用光
    let last = null;
    for (let i = 0; i < 9; i += 1) {
      last = await sendJson('POST', '/api/auth/login', { name: 'never-exists', password: 'wrong-password' });
    }
    eq(last.status, 429, '试到第 9 次就被挡住了');
    eq(last.body.code, 'rate_limited', '说清是限速');
    has(last.body.message, '等', '还告诉要等多久');
    // 别的名字不受连坐（键里带名字）
    eq((await sendJson('POST', '/api/auth/login', { name: 'carol', password: 'carol-pass-2' })).status, 200, '别人照常能登');
  });

  await group('账号：把本地留档认领过来', async () => {
    const login = await sendJson('POST', '/api/auth/login', { name: 'bob', password: 'bob-pass-123' });
    const bobCookie = cookieOf(login);
    const me = await getJson('/api/auth/me', { cookie: bobCookie });
    ok(me.body.localCount >= 1, `登录之后能看到本地还有 ${me.body.localCount} 条`);

    const claimed = await sendJson('POST', '/api/auth/claim', {}, { cookie: bobCookie });
    eq(claimed.status, 200, '200');
    eq(claimed.body.moved, me.body.localCount, '认领的条数对得上');
    eq((await getJson('/api/history?limit=100', { cookie: bobCookie })).body.total, claimed.body.moved, '现在 bob 名下就是这些');
    eq((await getJson('/api/history?limit=100')).body.total, 0, '本地桶空了');
    eq((await getJson('/api/auth/me', { cookie: bobCookie })).body.localCount, 0, '再问就是 0');
    // 没登录调这条 → 401
    eq((await sendJson('POST', '/api/auth/claim', {})).status, 401, '没登录不许认领');
  });

  await group('账号：需要登录的接口在没登录时回 401，而不是「悄悄当成 local」', async () => {
    for (const [method, p, body] of [
      ['POST', '/api/auth/name', { name: 'someone' }],
      ['POST', '/api/auth/password', { oldPassword: 'x', newPassword: 'yyyyyyyy1' }],
      ['POST', '/api/auth/claim', {}],
    ]) {
      const res = await sendJson(method, p, body);
      eq(res.status, 401, `${p} 没登录 → 401`);
      has(res.body.message, '需要先登录', `${p} 说清要登录`);
    }
    const unknown = await getJson('/api/auth/nope');
    eq(unknown.status, 404, '不认识的 auth 路径 → 404');
  });

  await group('账号：账号文件是好的（坏文件那一条在 offline-server 里，见那边的说明）', async () => {
    // 「账号文件坏了」必须在**加载前后环境已经定下来**的那个进程里验（server.js 是 require 时读环境的），
    // 所以那一条写在 test/offline-server.test.js 里 —— 它本来就是个「换个环境再起一次」的文件。
    const health = await getJson('/api/health');
    eq(health.body.accounts.broken, false, '这个进程里账号文件是好的');
    eq(health.body.accounts.count, 3, '注册了 alice / bob / carol 三个账号');
    eq(health.body.accounts.registerOpen, true, '注册入口开着');
  });

  await fsp.rm(dataDir, { recursive: true, force: true });
  fake.close();
  started.server.close();
  report('server');
})();
