/*!
 * 拾音 · 语音转写台 —— 上游接入（upstream.js，仅服务端）
 *
 * 只认 OpenAI 兼容协议，所以 OpenAI-HK 这类聚合平台可以直接接：
 *   · 转写：POST {base}/audio/transcriptions   （whisper / gpt-4o-transcribe 同一套形状）
 *   · 列模型：GET  {base}/models
 *
 * Key 只从环境变量读，**代码里不留任何 key 字面量**；没有 Key 时不报错，
 * 由 server.js 切到离线演示引擎，界面上如实说明。
 *
 * ── 这个网关的脾气（全部是实测出来的，不是猜的） ────────────────────
 *
 * 1. 这句 500 是**两种完全不同的情况**共用同一个返回值，必须一起处理：
 *      { "error": { "message": "multipart: NextPart: EOF (request id: …)" } }
 *
 *    情况 A —— 模型 / 参数不被接受，**永远**是这句：
 *      whisper-large-v3 / sensevoice / funasr / paraformer-v2 / tts-1 拿来当转写模型，
 *      以及 response_format=text|srt|vtt，全是这一句，试一百次也一样。
 *
 *    情况 B —— 网关自己抽风，**间歇性**出现：连 whisper-1 都会三次里挂一次
 *      （2026-12 实测：whisper-1 3 次中 1 次 500、gpt-4o-transcribe 3 次中 1 次 500，
 *      同一秒内重发就是 200）。这一条最要命：如果不重试，
 *      用户会看到「明明配好了却时好时坏」，而探针只要撞上这一次，
 *      一个好模型就会被永久标成不可用。
 *
 *    所以这里的处理顺序是：**先老老实实重试**（默认同格式最多 3 次，退避 400ms / 1s），
 *    重试完了还是这句，才当作「模型或参数不被接受」报给用户，并且在报错里
 *    把「重试过几次」说出来 —— 让人知道我们不是在敷衍。
 *
 * 2. `response_format` 只认 json / verbose_json：
 *      text / srt / vtt 一律 500 + 同样的 EOF；而且 verbose_json 只有 whisper 系认，
 *      gpt-4o-transcribe 加它就是 500。所以：
 *      · 默认只发 json（最稳）；
 *      · 要 verbose_json 时先试，失败**自动退回 json** 再来一次（这次的额度已经花了，
 *        不能让用户白花）；
 *      · text / srt / vtt 从入口就挡掉，不发出去。
 *
 * 3. 有些模型是「在站里但没定价」的，回 400：
 *      { "error": { "message": "模型 whisper 的价格尚未由管理员配置，暂时无法使用…" } }
 *    `whisper`（不带 -1）就是这种。这类要做成「这个模型不可用」，而不是「请求有问题」。
 *
 * 4. 账号的 /models 列表里**根本没有音频模型**（199 个里只有 tts-1 / tts-1-hd 这类
 *    文字转语音的）。所以「能语音转文字的模型」不能只从列表里筛 —— 要退到平台文档
 *    + 实测（见 models.js 的 KNOWN_TRANSCRIBE_MODELS 与探针）。
 */
'use strict';

const DEFAULTS = {
  baseUrl: 'https://api.openai-hk.com/v1',
  transcribeModel: 'whisper-1',
  stallMs: 60000,
  transcribeTimeoutMs: 180000,
  listTimeoutMs: 15000,
  /** 同一次转写最多试几次（含第一次）：那句 EOF 是间歇性的、还会连着来好几句，重试很值 */
  transcribeTries: 4,
};

/** Key 从这几个变量里找，先找到先用。名字列在这里，值永远不进代码。 */
const KEY_ENVS = ['OPENAI_HK_API_KEY', 'OPENAI_API_KEY', 'DEEPSEEK_API_KEY'];

/** 上游认的 response_format。text / srt / vtt 在这个网关是 500，压根别发 */
const ALLOWED_FORMATS = ['json', 'verbose_json'];

function truthy(value) {
  return ['1', 'true', 'yes', 'on'].includes(String(value == null ? '' : value).trim().toLowerCase());
}

function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** 上游多久没有新内容就算卡住；可用 AI_STALL_TIMEOUT_MS 覆盖 */
function stallMsOf(options) {
  if (options && options.stallMs) return Number(options.stallMs);
  return num(process.env.AI_STALL_TIMEOUT_MS, DEFAULTS.stallMs);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 同一个请求最多试几次（含第一次）。可用 AI_TRANSCRIBE_TRIES 覆盖 */
function triesOf() {
  const raw = Number(process.env.AI_TRANSCRIBE_TRIES);
  if (Number.isFinite(raw) && raw >= 1) return Math.min(6, Math.floor(raw));
  return DEFAULTS.transcribeTries;
}

/** 转写一次的超时：长音频本来就慢，可用 AI_TRANSCRIBE_TIMEOUT_MS 覆盖 */
function transcribeTimeoutMsOf(options) {
  const fromOptions = Number(options && options.timeoutMs);
  if (Number.isFinite(fromOptions) && fromOptions > 0) return fromOptions;
  return num(process.env.AI_TRANSCRIBE_TIMEOUT_MS, DEFAULTS.transcribeTimeoutMs);
}

/**
 * 读取接入配置；live=false 表示走离线演示引擎。
 * @param {object} [env] 默认 process.env（测试里可以喂假的）
 */
function readConfig(env) {
  const e = env || process.env;
  let apiKey = '';
  let keyFrom = '';
  for (const name of KEY_ENVS) {
    const value = String(e[name] || '').trim();
    if (value) {
      apiKey = value;
      keyFrom = name;
      break;
    }
  }
  const baseUrl = String(e.AI_BASE_URL || e.OPENAI_BASE_URL || DEFAULTS.baseUrl).replace(/\/+$/, '');
  const forced = truthy(e.AI_FORCE_OFFLINE) || truthy(e.AI_FORCE_MOCK);
  const live = Boolean(apiKey) && !forced;
  const model = String(
    e.AI_TRANSCRIBE_MODEL || e.OPENAI_TRANSCRIBE_MODEL || e.AI_MODEL || e.OPENAI_MODEL || DEFAULTS.transcribeModel
  ).trim();
  return {
    apiKey,
    keyFrom,
    baseUrl,
    transcribeModel: model || DEFAULTS.transcribeModel,
    live,
    reason: live
      ? '已接入上游模型'
      : forced
        ? '已按 AI_FORCE_OFFLINE 强制走离线演示引擎（去掉这个环境变量、配好 API Key 就能真转写）'
        : '未检测到 API Key，当前由离线演示引擎给出示例结果',
  };
}

const ERRORS = [
  {
    test: (s) => s === 401 || s === 403,
    text:
      'API Key 无效或没有该模型的权限。请检查 OPENAI_HK_API_KEY；' +
      '如果用的是别家平台（中转、聚合）发的 Key，还要把 AI_BASE_URL 设成那家的地址，否则请求会打到默认上游',
  },
  { test: (s) => s === 402, text: '账户余额不足，请先充值' },
  {
    test: (s) => s === 404,
    text: '模型名或接口地址不对：确认这个模型在当前账号下存在，并检查 AI_BASE_URL 是否指向了你以为的那家平台',
  },
  { test: (s) => s === 413, text: '音频太大了（上游上限 25MB），把这一段剪短再传' },
  { test: (s) => s === 429, text: '请求过于频繁或已超出配额，稍后再试' },
];

/**
 * 这个网关特有的两句话，得排在通用错误码前面认。
 * 顺序有讲究：它们都是 400 / 500，套通用映射会给出「参数错误」「上游炸了」这类误导。
 */
function specialMessage(status, bodyText) {
  const body = String(bodyText || '');
  // 「在站里但还没定价」：这个模型现在用不了，换一个就好
  if (/价格尚未|has not been priced|not been priced by the administrator/i.test(body)) {
    return '这个模型在平台上还没定价，暂时用不了 —— 换一个检测通过的模型再试';
  }
  // 这个网关表达「模型 / 参数不被接受」的方式，长得像上游崩了，其实不是
  if (/multipart:\s*NextPart:\s*EOF/i.test(body)) {
    return (
      '网关连着好几次回「multipart: NextPart: EOF」。这句有两种意思：' +
      '要么它不认这个模型 / 这组参数（模型名不存在、response_format 不支持），' +
      '要么它自己抽风了（这句是间歇性的，同一个请求隔一秒重发常常就好）。' +
      '已经自动重试过了还是这样 —— 换一个检测通过的模型再试'
    );
  }
  return '';
}

/**
 * 把文本里的凭据抹掉。
 *
 * 为什么需要：上游的错误正文会被原样带进提示、日志和界面（这是必要的，否则排查无从下手）。
 * 但中转平台把请求头回带进错误体是真实存在的情况 —— 一旦发生，Key 就会出现在页面上和日志里。
 * 所以任何来自上游的文本在出口处统一脱敏。
 */
function redact(text, apiKey) {
  let out = String(text == null ? '' : text);
  if (apiKey && apiKey.length >= 6) out = out.split(apiKey).join('***');
  return out
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/-]{6,}=*/gi, '$1 ***')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, '***')
    .replace(/\b(sk|hk|rk|pk|sk-ant|glpat)-[A-Za-z0-9_-]{6,}/g, '$1-***')
    .replace(/\bAKIA[0-9A-Z]{12,}\b/g, '***')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '***');
}

function describeStatus(status, bodyText, apiKey) {
  const special = specialMessage(status, bodyText);
  const hit = ERRORS.find((e) => e.test(status));
  const detail = redact(String(bodyText || '').replace(/\s+/g, ' '), apiKey).slice(0, 220);
  const base = special || (hit ? hit.text : `上游返回 ${status}`);
  // 有专门话术时就不把原始英文再糊一遍上去（那句 EOF 只会让人更糊涂）
  if (special) return base;
  return detail ? `${base}（${detail}）` : base;
}

class UpstreamError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'UpstreamError';
    this.status = status || 0;
  }
}

/** 组合多个中止信号：外部取消 / 整体超时 / 长时间没有新内容 */
function makeGuard(signal, stallMs, timeoutMs) {
  const ctrl = new AbortController();
  let stallTimer = null;
  let killed = null;

  const onAbort = () => {
    killed = 'cancel';
    ctrl.abort();
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const hardTimer = setTimeout(() => {
    killed = 'timeout';
    ctrl.abort();
  }, timeoutMs);
  if (typeof hardTimer.unref === 'function') hardTimer.unref();

  const bump = (ms) => {
    if (!stallMs) return;
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      killed = 'stall';
      ctrl.abort();
    }, ms || stallMs);
    if (typeof stallTimer.unref === 'function') stallTimer.unref();
  };
  bump();

  return {
    signal: ctrl.signal,
    stallMs,
    bump,
    killed: () => killed,
    dispose() {
      if (stallTimer) clearTimeout(stallTimer);
      clearTimeout(hardTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
    },
  };
}

function toError(err, guard, label, apiKey) {
  if (err && err.name === 'AbortError') {
    const why = guard ? guard.killed() : null;
    if (why === 'timeout') return new UpstreamError(`${label}超时，稍后再试或者把音频剪短一点`, 0);
    if (why === 'stall') {
      const seconds = Math.max(1, Math.round(((guard && guard.stallMs) || DEFAULTS.stallMs) / 1000));
      return new UpstreamError(`${label}卡住了：${seconds} 秒没有新内容`, 0);
    }
    return new UpstreamError(`${label}已取消`, 0);
  }
  if (err instanceof UpstreamError) return err;
  return new UpstreamError(`${label}失败：${redact((err && err.message) || err, apiKey)}`, 0);
}

function authHeaders(apiKey) {
  return { authorization: `Bearer ${apiKey}` };
}

/**
 * 从上游响应里把「分句 + 时间戳」抠出来（字幕和说话人划分都靠它）。
 *
 * 只有 whisper 系认 verbose_json，实测 whisper-1 对 57 秒音频回了 29 段，
 * 每段带 start / end（单位秒）。gpt-4o-transcribe / gpt-4o-mini-transcribe
 * 加 verbose_json 是 500 + EOF，所以它们没有 segments —— 这时候返回空数组，
 * 由调用方如实说明，而不是编一份时间轴出来。
 *
 * 顺手把没用的字段（tokens / avg_logprob / seek / temperature）扔掉：
 * 一条留档里存 29 段 × 10 个字段没有意义，而且 tokens 数组很长。
 */
function collectSegments(data) {
  const body = data && typeof data === 'object' ? data : {};
  const raw = Array.isArray(body.segments)
    ? body.segments
    : body.data && Array.isArray(body.data.segments)
      ? body.data.segments
      : body.result && Array.isArray(body.result.segments)
        ? body.result.segments
        : [];
  const round = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
  return raw
    .map((s) => ({
      start: Math.max(0, round(s && s.start)),
      end: Math.max(0, round(s && s.end)),
      text: String((s && s.text) || '').replace(/\s+/g, ' ').trim(),
    }))
    .filter((s) => s.text && s.end > s.start);
}

/**
 * 取上游模型列表（只负责取，不负责筛）。拿不到不抛错，返回 ok:false 让上层决定。
 */
async function listModels(config, options) {
  const opt = options || {};
  const guard = makeGuard(opt.signal, 15000, num(opt.timeoutMs, DEFAULTS.listTimeoutMs));
  try {
    const res = await fetch(`${config.baseUrl}/models`, {
      headers: Object.assign({ accept: 'application/json' }, authHeaders(config.apiKey)),
      signal: guard.signal,
    });
    const bodyText = await res.text().catch(() => '');
    if (!res.ok) {
      return { ok: false, ids: [], error: describeStatus(res.status, bodyText, config.apiKey) };
    }
    let data;
    try {
      data = JSON.parse(bodyText);
    } catch {
      return { ok: false, ids: [], error: '上游返回的模型列表不是合法 JSON' };
    }
    const rows = Array.isArray(data) ? data : data.data || [];
    const ids = rows
      .map((m) => (m && (m.id || m.model || m.name)) || '')
      .filter((id) => typeof id === 'string' && id.trim())
      .map((id) => id.trim());
    return { ok: true, ids: Array.from(new Set(ids)), error: '' };
  } catch (err) {
    return { ok: false, ids: [], error: toError(err, guard, '取模型列表', config.apiKey).message };
  } finally {
    guard.dispose();
  }
}

/* ── 从响应里把文字抠出来 ────────────────────────────────────
 *
 * 正常是 { "text": "…", "usage": {…} }。但「OpenAI 兼容」的聚合平台返回的形状
 * 并不统一，见过这些：
 *
 *   { text: "…" }                                        → 标准
 *   { text: "…", language: "chinese", duration: 3.8 }    → verbose_json
 *   { data: { text: "…" } } / { result: { text: "…" } }  → 套了一层
 *   { choices: [{ message: { content: "…" } }] }         → 被当成聊天请求转发
 *   纯文本（response_format=text 时）                      → 整个 body 就是文本
 *
 * 只认第一种的后果很实际：**上游已经把音频转完了、额度已经扣了，我们却报「没有返回文字」**。
 * 认不出来时把「到底返回了什么形状」写进错误里，别让人靠猜。
 */
function collectText(data) {
  if (data == null) return { text: '', language: '', duration: 0, extras: null };
  if (typeof data === 'string') return { text: data, language: '', duration: 0, extras: null };

  const root = typeof data === 'object' ? data : {};
  const body = root.data && typeof root.data === 'object' ? root.data : root.result && typeof root.result === 'object' ? root.result : root;

  const pickText = (o) => {
    if (!o || typeof o !== 'object') return '';
    for (const field of [o.text, o.transcript, o.result_text, o.content]) {
      if (typeof field === 'string' && field.trim()) return field;
    }
    return '';
  };

  let text = pickText(body) || pickText(root);
  if (!text && Array.isArray(body.segments)) {
    text = body.segments.map((s) => (s && (s.text || '')) || '').join('');
  }
  if (!text && Array.isArray(root.choices)) {
    for (const choice of root.choices) {
      const content = choice && choice.message && choice.message.content;
      if (typeof content === 'string' && content.trim()) {
        text = content;
        break;
      }
    }
  }

  const language = String(body.language || root.language || '');
  const duration = Number(body.duration || root.duration || 0);
  return { text: String(text === undefined || text === null ? '' : text), language, duration, extras: body };
}

/** 认不出来时，把「上游到底返回了什么形状」写进报错里 */
function describeShape(data) {
  if (data == null) return '响应体是空的';
  if (typeof data !== 'object') return `响应体不是对象（${typeof data}）`;
  const keys = Object.keys(data).slice(0, 8).join(' / ') || '(没有字段)';
  return `响应字段：${keys}`;
}

/**
 * 语音转文字。
 *
 * @param {object} options
 *   apiKey, baseUrl, model, buffer（音频字节）, filename, mime,
 *   language（'' = 自动）, prompt, responseFormat（json | verbose_json）,
 *   allowEmpty（探活用：空文本也算成功）, tries（最多试几次）, signal, timeoutMs, log
 * @returns {Promise<{text:string, language:string, duration:number, usage:object|null, model:string, raw:object, format:string}>}
 */
async function transcribe(options) {
  const o = options || {};
  const buf = Buffer.isBuffer(o.buffer) ? o.buffer : Buffer.from(o.buffer || []);
  if (!buf.length) throw new UpstreamError('没有可转写的音频', 0);

  // text / srt / vtt 在这个网关是 500（见文件头第 2 条），一开始就别发
  const wanted = ALLOWED_FORMATS.includes(String(o.responseFormat || '')) ? String(o.responseFormat) : 'json';

  const buildForm = (format) => {
    const form = new FormData();
    form.append('file', new Blob([buf], { type: o.mime || 'application/octet-stream' }), o.filename || 'recording.wav');
    form.append('model', String(o.model || ''));
    if (o.language) form.append('language', String(o.language));
    if (o.prompt) form.append('prompt', String(o.prompt));
    if (format && format !== 'json') form.append('response_format', format);
    return form;
  };

  const attempt = async (format) => {
    const guard = makeGuard(o.signal, 0, transcribeTimeoutMsOf(o));
    try {
      const res = await fetch(`${o.baseUrl}/audio/transcriptions`, {
        method: 'POST',
        // multipart 的 content-type（含 boundary）由 fetch 自己填，别手动设
        headers: Object.assign({ accept: 'application/json' }, authHeaders(o.apiKey)),
        body: buildForm(format),
        signal: guard.signal,
      });
      const bodyText = await res.text().catch(() => '');
      return { res, bodyText, guard, format };
    } catch (err) {
      guard.dispose();
      throw toError(err, guard, '请求上游转写', o.apiKey);
    }
  };

  /** 那句 EOF：模型不被接受、网关抽风，两种都可能 */
  const isGatewayNoise = (status, bodyText) =>
    (status === 400 || status === 422 || status === 500) && /multipart:\s*NextPart:\s*EOF/i.test(String(bodyText || ''));

  /** 值得重发的失败：那句 EOF、以及 5xx（501 是「没实现」，重发也没用） */
  const retryable = (status, bodyText) => isGatewayNoise(status, bodyText) || (status >= 500 && status !== 501);

  /**
   * 同一个格式最多试 `tries` 次，退避 500ms → 1.5s → 3.5s（一共最多多等 5.5 秒）。
   *
   * 为什么退避要拉这么长：实测这波 EOF 是**连着来**的 ——
   * 连续 16 次同样请求里，头 7 次全挂（每 1.7 秒一次），第 8 次开始才陆续通。
   * 也就是说坏窗口有十几秒长，退 400ms 再发等于还在窗口里，白试。
   * 5.5 秒的等待换来「绝大多数情况下用户最终能拿到文字」，值。
   *
   * 关于钱：这句 EOF 是网关**解析 multipart 就失败**了，通常根本没进到模型，
   * 也就不计费。就算偶发计费，拿不到结果的重试也是必须的 ——
   * 一个「时好时坏」的转写功能比多花一次钱糟糕得多。
   */
  const request = async (format) => {
    const tries = Math.max(1, Number(o.tries) > 0 ? Number(o.tries) : triesOf());
    const waits = [500, 1500, 3500];
    let out = null;
    for (let i = 0; i < tries; i += 1) {
      if (i > 0) await sleep(waits[Math.min(i - 1, waits.length - 1)]);
      out = await attempt(format);
      if (out.res.ok) return out;
      if (!retryable(out.res.status, out.bodyText)) return out;
      out.guard.dispose();
      if (i + 1 < tries && typeof o.log === 'function') {
        o.log(`上游回 ${out.res.status}（${isGatewayNoise(out.res.status, out.bodyText) ? 'multipart EOF' : '服务端错误'}），第 ${i + 1} 次重试`);
      }
    }
    return out;
  };

  let out = await request(wanted);
  // verbose_json 只有 whisper 系认：被拒就退回 json 再来一遍（这次的钱已经花了）
  if (!out.res.ok && wanted !== 'json' && isGatewayNoise(out.res.status, out.bodyText)) {
    out.guard.dispose();
    out = await request('json');
  }

  const { res, bodyText, guard, format } = out;
  try {
    if (!res.ok) {
      const err = new UpstreamError(describeStatus(res.status, bodyText, o.apiKey), res.status);
      // 那句 EOF 重试完了还是失败：这**不一定**是模型不能用（可能是网关坏窗口太长）。
      // 上层据此决定「别急着下结论说这个模型不可用」（见 models.verify）。
      err.flaky = isGatewayNoise(res.status, bodyText);
      throw err;
    }
    let data;
    try {
      data = JSON.parse(bodyText);
    } catch {
      // 不是 JSON：有的网关在 response_format=text 时直接吐纯文本，这不算错
      if (bodyText && bodyText.trim()) {
        return { text: bodyText.trim(), language: '', duration: 0, usage: null, model: o.model, raw: null, format };
      }
      throw new UpstreamError('上游返回的不是合法 JSON', 0);
    }
    if (data && data.error) {
      throw new UpstreamError(redact(data.error.message || '上游返回错误', o.apiKey), 0);
    }
    const got = collectText(data);
    // allowEmpty：探活专用。拿 1 秒静音去试模型时，正常模型也会回空文本或一句幻觉，
    // 这时候「空文本」恰恰说明它调通了 —— 所以探针要能拿到这个空结果而不是被当成失败。
    if (!got.text.trim() && !o.allowEmpty) {
      if (process.env.VT_DEBUG === '1') {
        console.error('[上游原始返回]', redact(bodyText, o.apiKey).slice(0, 600));
      }
      throw new UpstreamError(
        `上游返回成功，但里面找不到文字（${describeShape(data)}）。可能这段音频里没有人声 —— ` +
          '这一次的额度可能已经扣了；把这段贴出来就能定位是哪种返回形状没认出来。也别把空结果当成成功',
        0
      );
    }
    if (typeof o.log === 'function') {
      o.log(`上游转写 → ${got.text.length} 字（${format}${got.language ? `，语种 ${got.language}` : ''}）`);
    }
    return {
      text: got.text,
      language: got.language,
      duration: got.duration || 0,
      usage: (data && data.usage) || null,
      model: o.model,
      raw: data,
      // 分句时间戳：有就给（字幕 / 说话人划分全靠它），没有就是空数组
      segments: collectSegments(data),
      format,
    };
  } finally {
    guard.dispose();
  }
}

module.exports = {
  DEFAULTS,
  KEY_ENVS,
  ALLOWED_FORMATS,
  UpstreamError,
  readConfig,
  describeStatus,
  specialMessage,
  redact,
  authHeaders,
  listModels,
  transcribe,
  collectText,
  collectSegments,
  describeShape,
  makeGuard,
  sleep,
  stallMsOf,
  transcribeTimeoutMsOf,
  triesOf,
};
