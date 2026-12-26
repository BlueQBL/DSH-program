/*!
 * 拾音 · 语音转写台 —— 假上游（scripts/fake-upstream.js）
 *
 * 一个本地小服务，把 OpenAI-HK 那个网关**摸清了的脾气**照着学了一遍，专门给测试和演示用：
 *
 *   GET  /v1/models                 列表里**没有**语音转文字模型（只有 tts-1 那几个）——
 *                                   这正是真实平台的情况，也是「能转写的模型得靠文档 + 实测」的由来
 *   POST /v1/audio/transcriptions   只认白名单里的模型；其它一律 500 + "multipart: NextPart: EOF"
 *                                   （和真网关一模一样，包括那句会误导人的英文）
 *                                   `whisper`（不带 -1）→ 400「价格尚未由管理员配置」
 *                                   response_format=text/srt/vtt → 500 + EOF
 *                                   verbose_json 只有 whisper 系认，其它 → 500 + EOF
 *                                   verbose_json 会带 segments（分句 + 时间戳）—— 真网关就是给的
 *   POST /v1/chat/completions       翻译 / 提关键词走这个。
 *                                   response_format=json_object → 400（真网关那句一模一样的话），
 *                                   用来钉住「产品代码绝不发这个字段」
 *                                   没渠道的模型（deepseek-v3.2）→ 503「无可用渠道」
 *   POST /v1/audio/translations     404 —— 真网关根本没有这个接口（实测「Cannot POST」）
 *   FAKE_FLAKY=1                    让它间歇性抽风：每隔一次请求挂一次，用来验证重试
 *
 * 用法：node scripts/fake-upstream.js [端口]
 *       默认端口 5390；FAKE_TEXT_MODE=echo 时把「收到多少字节、什么语言」写进返回文本，
 *       测试靠它断言音频真的完整传到了上游。
 */
'use strict';

const http = require('node:http');
const path = require('node:path');

const Multipart = require(path.join(__dirname, '..', 'lib', 'multipart.js'));
const Audio = require(path.join(__dirname, '..', 'lib', 'audio.js'));

const PORT = Number(process.argv[2] || process.env.VT_FAKE_PORT || 5390);
const HOST = '127.0.0.1';

/** 能转写的模型（和真网关实测一致） */
const GOOD_MODELS = new Set(['whisper-1', 'gpt-4o-transcribe', 'gpt-4o-mini-transcribe']);
/** 「在站里但没定价」的模型 */
const UNPRICED_MODELS = new Set(['whisper', 'gpt-4o-transcribe-diarize']);
/** 能对话的模型（真网关列表里的一大半都是，这里只留几个常用的） */
const CHAT_MODELS = new Set(['gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'gpt-4.1-mini', 'gpt-3.5-turbo']);
/** 「在列表里但没渠道」的模型 —— 真网关回 503「分组 … 无可用渠道（distributor）」 */
const NO_CHANNEL_MODELS = new Set(['deepseek-v3.2']);
/** 列表里真实存在的（故意不含任何语音转文字模型，跟 OpenAI-HK 一样） */
const LISTED_MODELS = [
  'gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'gpt-4.1-mini', 'gpt-3.5-turbo',
  'deepseek-chat', 'deepseek-v3', 'deepseek-v3.2', 'claude-sonnet-4-5', 'gemini-2.5-flash',
  'dall-e-3', 'gpt-image-1', 'gpt-image-2',
  'tts-1', 'tts-1-1106', 'tts-1-hd', 'tts-1-hd-1106',
  'text-embedding-3-large', 'text-embedding-3-small', 'text-moderation-latest',
];

let counter = 0;

function send(res, status, payload, contentType) {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': contentType || 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

/** 那句会误导人的 EOF —— 真网关就是用这个表达「模型 / 参数不被接受」的 */
function eof(res) {
  return send(res, 500, {
    error: {
      message: `multipart: NextPart: EOF (request id: MAfake${Date.now()}fake) (request id: fake${counter}raYAKkFz)`,
      type: 'new_api_error',
      param: '',
      code: 'invalid_request',
    },
  });
}

function readAll(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * 造一份「分句 + 时间戳」（verbose_json 的 segments）。
 *
 * 真网关的 whisper-1 会给这个东西（57 秒音频回了 29 段）。字幕和说话人划分全靠它，
 * 所以假网关也必须给 —— 否则那两条链路在离线测试里就是「永远走不到」的代码。
 * 时间按字数比例分，故意让相邻两段重叠 0.1 秒：真 whisper 就是这么给的，
 * 字幕那边必须能修掉重叠（见 lib/subtitle.js 的第 1 条）。
 */
function fakeSegments(text, durationSec) {
  const source = String(text || '').trim();
  const total = Number(durationSec) > 0 ? Number(durationSec) : Math.max(2, source.length / 8);
  let pieces = source.split(/(?<=[，。！？,!.?;；])/).map((s) => s.trim()).filter(Boolean);
  if (pieces.length < 2) {
    const mid = Math.max(1, Math.floor(source.length / 2));
    pieces = [source.slice(0, mid).trim(), source.slice(mid).trim()].filter(Boolean);
  }
  const units = pieces.map((p) => Math.max(1, p.length));
  const sum = units.reduce((a, b) => a + b, 0);
  const out = [];
  let cursor = 0;
  for (let i = 0; i < pieces.length; i += 1) {
    const share = (units[i] / sum) * total;
    const start = Math.round(cursor * 100) / 100;
    // 故意让相邻两段重叠 0.08 秒：真 whisper 就是这么给的，
    // 字幕那边必须把重叠修掉（见 lib/subtitle.js 文件头第 1 条）
    const isLast = i === pieces.length - 1;
    const end = Math.round((cursor + share + (isLast ? 0 : 0.08)) * 100) / 100;
    out.push({ id: i, start, end, text: pieces[i] });
    cursor += share;
  }
  return out;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${HOST}`);
  const method = (req.method || 'GET').toUpperCase();
  counter += 1;

  if (url.pathname === '/v1/models' && method === 'GET') {
    return send(res, 200, { object: 'list', data: LISTED_MODELS.map((id) => ({ id, object: 'model' })) });
  }

  if (url.pathname === '/v1/audio/transcriptions' && method === 'POST') {
    const body = await readAll(req);

    // FAKE_FLAKY=1：每隔一次请求就抽风一次（真网关是成串地抽，这里够测重试了）
    if (process.env.FAKE_FLAKY === '1' && counter % 2 === 0) return eof(res);

    let parsed;
    try {
      parsed = Multipart.parse(body, String(req.headers['content-type'] || ''), { maxBytes: 64 * 1024 * 1024 });
    } catch {
      return eof(res);
    }
    const model = String(parsed.fields.model || '');
    const format = String(parsed.fields.response_format || 'json');
    const file = parsed.files.file || parsed.files.audio || Object.values(parsed.files)[0];

    if (!model) return eof(res);
    if (UNPRICED_MODELS.has(model)) {
      return send(res, 400, {
        error: {
          message: `模型 ${model} 的价格尚未由管理员配置，暂时无法使用，请联系站点管理员开启该模型；Model ${model} has not been priced by the administrator yet.`,
          type: 'new_api_error',
        },
      });
    }
    // 不认识的模型 → 那句 EOF（真网关就是这样）
    if (!GOOD_MODELS.has(model) && !/^whisper/i.test(model)) return eof(res);
    if (!file || !file.buffer.length) return eof(res);
    // 只认 json / verbose_json；text / srt / vtt 一律 EOF
    if (!['json', 'verbose_json'].includes(format)) return eof(res);
    // verbose_json 只有 whisper 系认
    if (format === 'verbose_json' && !/^whisper/i.test(model)) return eof(res);

    const sniffed = Audio.sniff(file.buffer);
    const language = String(parsed.fields.language || '');
    const seconds = Audio.wavDuration(file.buffer) || 0;
    const text =
      process.env.FAKE_TEXT_MODE === 'echo'
        ? `收到 ${file.buffer.length} 字节 ${sniffed.kind} 音频，语种 ${language || '自动'}`
        : '今天天气不错，我们一起去公园散步吧。今天天气不错，我们一起去公园散步吧。';
    if (format === 'verbose_json') {
      return send(res, 200, {
        task: 'transcribe',
        language: language === 'en' ? 'english' : 'chinese',
        duration: seconds || 1,
        text,
        segments: fakeSegments(text, seconds),
        usage: { type: 'duration', seconds: 1 },
      });
    }
    return send(res, 200, {
      text,
      usage: /^whisper/i.test(model) ? { type: 'duration', seconds: 1 } : { type: 'tokens', total_tokens: 12 },
    });
  }

  // 真网关没有这个接口（实测 404 "Cannot POST /v1/audio/translations"）。
  // 「音频直接翻成英文」那条路走不通，所以翻译必须走对话模型 —— 这里照着学。
  if (url.pathname === '/v1/audio/translations') {
    return send(res, 404, 'Cannot POST /v1/audio/translations', 'text/html; charset=utf-8');
  }

  if (url.pathname === '/v1/chat/completions' && method === 'POST') {
    if (process.env.FAKE_FLAKY === '1' && counter % 2 === 0) return eof(res);
    const body = JSON.parse((await readAll(req)).toString('utf8') || '{}');
    const model = String(body.model || '');
    if (NO_CHANNEL_MODELS.has(model)) {
      return send(res, 503, {
        error: {
          message: `分组 DeepSeek 下模型 ${model} 无可用渠道（distributor）`,
          type: 'new_api_error',
          code: 'model_not_found',
        },
      });
    }
    if (!CHAT_MODELS.has(model)) {
      return send(res, 404, { error: { message: `模型 ${model} 不存在`, type: 'new_api_error' } });
    }
    // 真网关对 response_format=json_object 的反应：要求消息里出现 json 这个词。
    // 我们一律不用它（见 lib/chat.js 第 1 条），这条分支就是用来钉住这件事的。
    if (body.response_format) {
      return send(res, 400, {
        error: {
          message:
            "Response input messages must contain the word 'json' in some form to use 'response_format' of type 'json_object'",
          type: 'invalid_request_error',
        },
      });
    }
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const system = String((messages.find((m) => m.role === 'system') || {}).content || '');
    const user = String((messages.find((m) => m.role === 'user') || {}).content || '');

    let content;
    if (/翻译/.test(system)) {
      // 目标语言写在 system 里：「翻译成英语」→ 抽出「英语」当标签
      const to = (system.match(/翻译成(.{1,12}?)。/) || [])[1] || '译文';
      content = `【${to}】${user.slice(0, 400)}`;
    } else if (/关键词/.test(system)) {
      content = JSON.stringify({
        keywords: [
          { word: '转写', weight: 9 },
          { word: '录音', weight: 7 },
          { word: '语音', weight: 6 },
        ],
      });
    } else {
      content = '（假上游：没有对应的指令）';
    }

    return send(res, 200, {
      id: `fake-${counter}`,
      object: 'chat.completion',
      model,
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: user.length, completion_tokens: content.length, total_tokens: user.length + content.length },
    });
  }

  return send(res, 404, { error: { message: '假上游没有这个接口：' + url.pathname } });
});

server.listen(PORT, HOST, () => {
  console.log(`假上游已启动：http://${HOST}:${PORT}/v1（能转写的模型：${Array.from(GOOD_MODELS).join(' / ')}）`);
});
