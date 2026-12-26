'use strict';

/**
 * 上游接入：这一层要钉住的都是**真金白银试出来的**事实，
 * 换一个网关、或者上游改了脾气，这些测试就该红。
 *
 * 尤其是这两条：
 *   · 那句 "multipart: NextPart: EOF" 是间歇性的 —— 要先重试，重试完才报价；
 *   · text / srt / vtt 在这个网关是 500 —— 一开始就别发出去。
 */

const http = require('node:http');
const { eq, ok, not, has, group, report, rejects } = require('./harness.js');
const Upstream = require('../lib/upstream.js');
const Audio = require('../lib/audio.js');
const Multipart = require('../lib/multipart.js');

const WAV = Audio.silentWav(1);

/* ── 一个可以随时换行为的假上游 ─────────────────────────── */
let handler = null;
let seen = [];

const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  seen.push({ method: req.method, url: req.url, headers: req.headers, body });
  handler(req, res, body);
});

const send = (res, status, payload) => {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(text);
};

/** 那句 EOF：真网关用它表达「模型/参数不被接受」 */
const eof = (res) =>
  send(res, 500, {
    error: { message: 'multipart: NextPart: EOF (request id: MAfake123) (request id: fake456)', type: 'new_api_error' },
  });

/** 从收到的 multipart 里把字段读出来，方便断言「我们到底发了什么」 */
function fieldsOf(entry) {
  try {
    return Multipart.parse(entry.body, String(entry.headers['content-type'] || '')).fields;
  } catch {
    return {};
  }
}

(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  const config = { apiKey: 'hk-testkey-123456', baseUrl };

  const call = (extra) =>
    Upstream.transcribe(
      Object.assign(
        {
          apiKey: config.apiKey,
          baseUrl,
          model: 'whisper-1',
          buffer: WAV,
          filename: 'probe.wav',
          mime: 'audio/wav',
          tries: 1,
        },
        extra || {}
      )
    );

  await group('读配置：Key 只从环境变量来', async () => {
    const live = Upstream.readConfig({
      OPENAI_HK_API_KEY: 'hk-abcdef123456',
      OPENAI_API_KEY: 'sk-should-not-win',
    });
    eq(live.live, true, '有 Key 就是 live');
    eq(live.keyFrom, 'OPENAI_HK_API_KEY', 'OPENAI_HK_API_KEY 优先');
    eq(live.baseUrl, 'https://api.openai-hk.com/v1', '默认上游是 OpenAI-HK');
    not(live.apiKey.includes('sk-'), '没拿错成第二个变量');

    const withUrl = Upstream.readConfig({
      OPENAI_HK_API_KEY: 'hk-abcdef123456',
      AI_BASE_URL: 'https://other.example/v1/',
    });
    eq(withUrl.baseUrl, 'https://other.example/v1', 'AI_BASE_URL 覆盖上游地址，并去掉尾部斜杠');

    const none = Upstream.readConfig({});
    eq(none.live, false, '没 Key 就离线');
    has(none.reason, 'API Key', '离线原因说清楚了');

    const forced = Upstream.readConfig({ OPENAI_HK_API_KEY: 'hk-abcdef123456', AI_FORCE_OFFLINE: '1' });
    eq(forced.live, false, 'AI_FORCE_OFFLINE 强制离线');
    has(forced.reason, 'AI_FORCE_OFFLINE', '强制离线的原因也说得出来');

    eq(Upstream.readConfig({ OPENAI_HK_API_KEY: 'hk-x', AI_TRANSCRIBE_MODEL: 'gpt-4o-transcribe' }).transcribeModel,
      'gpt-4o-transcribe', 'AI_TRANSCRIBE_MODEL 能换模型');
    eq(Upstream.readConfig({ OPENAI_HK_API_KEY: 'hk-x' }).transcribeModel, 'whisper-1', '默认 whisper-1');
  });

  await group('转写成功：形状和字段都对', async () => {
    seen = [];
    handler = (req, res) => send(res, 200, { text: '今天天气不错。', usage: { type: 'duration', seconds: 4 } });
    const out = await call({ model: 'whisper-1' });
    eq(out.text, '今天天气不错。', '拿到文字');
    eq(out.model, 'whisper-1', '回执里带模型名');
    eq(seen.length, 1, '只发了一次请求');
    eq(seen[0].url, '/v1/audio/transcriptions', '打对了端点');
    eq(seen[0].method, 'POST', 'POST');
    eq(seen[0].headers.authorization, 'Bearer hk-testkey-123456', 'Bearer 带上 Key');
    has(seen[0].headers['content-type'], 'multipart/form-data', 'multipart 上传');
    const fields = fieldsOf(seen[0]);
    eq(fields.model, 'whisper-1', '发出去的 model 对');
    eq(fields.file, undefined, 'file 是文件段，不是字段');
  });

  await group('语言 / 提示词 / 模型 都真的发出去了', async () => {
    seen = [];
    handler = (req, res) => send(res, 200, { text: 'hi' });
    await call({ model: 'gpt-4o-transcribe', language: 'en', prompt: '以下是普通话的句子。' });
    const fields = fieldsOf(seen[0]);
    eq(fields.model, 'gpt-4o-transcribe', 'model 发出去了');
    eq(fields.language, 'en', 'language 发出去了');
    eq(fields.prompt, '以下是普通话的句子。', 'prompt 发出去了');
    eq(fields.response_format, undefined, 'gpt-4o-transcribe 不发 response_format（它认不得 verbose_json）');
  });

  await group('默认只发 json；verbose_json 只对 whisper 系发', async () => {
    seen = [];
    handler = (req, res) => send(res, 200, { text: 'ok' });
    await call({ model: 'whisper-1', responseFormat: 'verbose_json' });
    eq(fieldsOf(seen[0]).response_format, 'verbose_json', 'whisper-1 要 verbose_json 就发');
  });

  await group('text / srt / vtt 一开始就别发（这个网关是 500）', async () => {
    for (const bad of ['text', 'srt', 'vtt']) {
      seen = [];
      handler = (req, res) => send(res, 200, { text: 'ok' });
      await call({ model: 'whisper-1', responseFormat: bad });
      eq(fieldsOf(seen[0]).response_format, undefined, `${bad} 被挡在本地，没发出去`);
      eq(seen.length, 1, `${bad} 只发了一次`);
    }
  });

  await group('间歇性 EOF：先重试，再报价', async () => {
    // 第 1 次挂、第 2 次挂、第 3 次通 —— 真网关就是成串地挂
    let n = 0;
    handler = (req, res) => {
      n += 1;
      if (n < 3) return eof(res);
      return send(res, 200, { text: '重试之后拿到了' });
    };
    seen = [];
    const out = await call({ tries: 3 });
    eq(out.text, '重试之后拿到了', '重试之后成功');
    eq(seen.length, 3, '试了 3 次');
  });

  await group('重试完了还是 EOF：说清是两种可能，并打上 flaky 标记', async () => {
    handler = (req, res) => eof(res);
    seen = [];
    let err = null;
    try {
      await call({ tries: 2 });
    } catch (e) {
      err = e;
    }
    ok(err, '要抛错');
    eq(seen.length, 2, '按 tries 试了 2 次');
    eq(err.flaky, true, '打上 flaky 标记（上层据此不把模型判死）');
    eq(err.status, 500, '状态码是 500');
    has(err.message, 'multipart', '报错里带上了那句原始的话');
    has(err.message, '抽风', '并且解释了它可能是上游抽风');
    has(err.message, '换一个', '给出下一步动作');
  });

  await group('「模型没定价」是 400，不是抽风', async () => {
    handler = (req, res) =>
      send(res, 400, {
        error: { message: '模型 whisper 的价格尚未由管理员配置，暂时无法使用；Model whisper has not been priced by the administrator yet.' },
      });
    let err = null;
    try {
      await call({ model: 'whisper' });
    } catch (e) {
      err = e;
    }
    eq(err.status, 400, '400');
    not(err.flaky, '不算抽风（这是个确定的结论，不会被当成偶发）');
    has(err.message, '还没定价', '翻译成了人话');
    has(err.message, '换一个', '给出下一步');
  });

  await group('Key 无效 / 余额不足 / 太快了', async () => {
    handler = (req, res) => send(res, 401, { error: { message: 'invalid api key' } });
    let err = null;
    try {
      await call();
    } catch (e) {
      err = e;
    }
    eq(err.status, 401, '401');
    has(err.message, 'API Key', '说 Key 有问题');
    has(err.message, 'AI_BASE_URL', '提醒聚合平台的 Key 要配地址');

    handler = (req, res) => send(res, 402, { error: { message: 'insufficient quota' } });
    err = null;
    try {
      await call();
    } catch (e) {
      err = e;
    }
    has(err.message, '余额', '402 说余额');

    handler = (req, res) => send(res, 429, { error: { message: 'rate limit' } });
    err = null;
    try {
      await call();
    } catch (e) {
      err = e;
    }
    has(err.message, '频繁', '429 说频率/配额');
  });

  await group('报错里的 Key 一定要被抹掉', async () => {
    eq(Upstream.redact('Bearer hk-testkey-123456 出错了', 'hk-testkey-123456'), 'Bearer *** 出错了', '整串 Key 被换掉');
    has(Upstream.redact('这是 key hk-secret987654 内嵌', ''), 'hk-***', '没传 Key 也知道抹 hk- 开头的');
    has(Upstream.redact('authorization: Bearer abcdef123456789', ''), 'Bearer ***', 'Bearer 后面的也抹');
    eq(Upstream.redact('普通的话', 'hk-x'), '普通的话', '没凭据就原样');

    // 走一遍真实错误路径：上游把 Key 塞进错误体里
    handler = (req, res) => send(res, 401, { error: { message: 'bad key hk-leak123456 for you' } });
    let err = null;
    try {
      await call({ apiKey: 'hk-leak123456' });
    } catch (e) {
      err = e;
    }
    not(err.message.includes('hk-leak123456'), '错误信息里不能出现 Key');
  });

  await group('响应形状不统一也认', async () => {
    const shapes = [
      [{ text: 'A' }, 'A', '标准 {text}'],
      [{ data: { text: 'B' } }, 'B', '套一层 data'],
      [{ result: { text: 'C' } }, 'C', '套一层 result'],
      [{ choices: [{ message: { content: 'D' } }] }, 'D', '被当成聊天返回'],
      [{ transcript: 'E' }, 'E', '字段名叫 transcript'],
      [{ segments: [{ text: 'F' }, { text: 'G' }] }, 'FG', '只有 segments 时拼起来'],
    ];
    for (const [payload, want, label] of shapes) {
      handler = (req, res) => send(res, 200, payload);
      const out = await call();
      eq(out.text, want, label);
    }
  });

  await group('verbose_json 的额外信息', async () => {
    handler = (req, res) =>
      send(res, 200, { task: 'transcribe', language: 'chinese', duration: 3.84, text: '识别内容' });
    const out = await call({ model: 'whisper-1', responseFormat: 'verbose_json' });
    eq(out.text, '识别内容', '文字');
    eq(out.language, 'chinese', '自动检测出的语种');
    eq(out.duration, 3.84, '时长');
  });

  await group('空结果是失败，除非是探活', async () => {
    handler = (req, res) => send(res, 200, { text: '' });
    await rejects(() => call(), '空文本要当成失败（别把空结果当成功）');
    const probe = await call({ allowEmpty: true });
    eq(probe.text, '', '探活时允许空文本 —— 1 秒静音本来就该是空的');
  });

  await group('不是 JSON 的响应', async () => {
    handler = (req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('这行就是纯文本');
    };
    const out = await call();
    eq(out.text, '这行就是纯文本', '纯文本也认（有的网关 response_format=text 就这样）');
  });

  await group('verbose_json 被拒时退回 json 再试一次', async () => {
    // 模拟「verbose_json 不认」：只有不带 response_format 的请求才成功
    let attempts = [];
    handler = (req, res, body) => {
      const fields = (() => {
        try {
          return Multipart.parse(body, String(req.headers['content-type'] || '')).fields;
        } catch {
          return {};
        }
      })();
      attempts.push(fields.response_format || 'json');
      if (fields.response_format === 'verbose_json') return eof(res);
      return send(res, 200, { text: '退回 json 之后拿到了' });
    };
    const out = await call({ model: 'gpt-4o-transcribe', responseFormat: 'verbose_json', tries: 1 });
    eq(out.text, '退回 json 之后拿到了', '最终拿到了文字');
    eq(attempts, ['verbose_json', 'json'], '先试 verbose_json，被拒后退回 json');
  });

  await group('列模型', async () => {
    handler = (req, res) =>
      send(res, 200, { object: 'list', data: [{ id: 'gpt-4o' }, { id: 'tts-1' }, { id: '  ' }, { id: 'dall-e-3' }] });
    const out = await Upstream.listModels(config);
    eq(out.ok, true, '拿到列表');
    eq(out.ids, ['gpt-4o', 'tts-1', 'dall-e-3'], '去空去重之后');
    eq(seen[seen.length - 1].url, '/v1/models', '打对了端点');

    handler = (req, res) => send(res, 401, { error: { message: 'bad key' } });
    const bad = await Upstream.listModels(config);
    eq(bad.ok, false, '拿不到不抛错');
    has(bad.error, 'API Key', '错误说清楚了');
  });

  await group('地址不对 / 连不上', async () => {
    let err = null;
    try {
      await Upstream.transcribe({
        apiKey: 'hk-x',
        baseUrl: 'http://127.0.0.1:1/v1',
        model: 'whisper-1',
        buffer: WAV,
        filename: 'probe.wav',
        mime: 'audio/wav',
        tries: 1,
        timeoutMs: 4000,
      });
    } catch (e) {
      err = e;
    }
    ok(err, '连不上要抛错');
    has(err.message, '转写', '错误里说明是哪一步');
  });

  await group('空音频不发请求', async () => {
    seen = [];
    await rejects(() => call({ buffer: Buffer.alloc(0) }), '空音频要直接拒绝');
    eq(seen.length, 0, '一次请求都没发出去');
  });

  await group('超时', async () => {
    handler = (req, res) => {
      /* 故意不回 */
    };
    let err = null;
    try {
      await call({ tries: 1, timeoutMs: 300 });
    } catch (e) {
      err = e;
    }
    ok(err, '超时要抛错');
    has(err.message, '超时', '说清是超时');
  });

  server.close();
  report('upstream');
})();
