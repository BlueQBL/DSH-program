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
/** 列表里真实存在的（故意不含任何语音转文字模型，跟 OpenAI-HK 一样） */
const LISTED_MODELS = [
  'gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'gpt-3.5-turbo',
  'deepseek-chat', 'deepseek-v3', 'claude-sonnet-4-5', 'gemini-2.5-flash',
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
    const text =
      process.env.FAKE_TEXT_MODE === 'echo'
        ? `收到 ${file.buffer.length} 字节 ${sniffed.kind} 音频，语种 ${language || '自动'}`
        : '今天天气不错，我们一起去公园散步吧。';
    if (format === 'verbose_json') {
      return send(res, 200, {
        task: 'transcribe',
        language: language === 'en' ? 'english' : 'chinese',
        duration: Audio.wavDuration(file.buffer) || 1,
        text,
        usage: { type: 'duration', seconds: 1 },
      });
    }
    return send(res, 200, {
      text,
      usage: /^whisper/i.test(model) ? { type: 'duration', seconds: 1 } : { type: 'tokens', total_tokens: 12 },
    });
  }

  return send(res, 404, { error: { message: '假上游没有这个接口：' + url.pathname } });
});

server.listen(PORT, HOST, () => {
  console.log(`假上游已启动：http://${HOST}:${PORT}/v1（能转写的模型：${Array.from(GOOD_MODELS).join(' / ')}）`);
});
