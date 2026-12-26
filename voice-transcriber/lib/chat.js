/*!
 * 拾音 · 语音转写台 —— 对话模型客户端（chat.js，仅服务端）
 *
 * 为什么一个「语音转写台」需要对话模型：
 *
 *   翻译和关键词提取这两件事，**没有对应的专用接口可用**。实测（2026-12）：
 *     · POST /audio/translations —— 404 "Cannot POST /v1/audio/translations"。
 *       OpenAI 官方那个「把音频直接翻成英文」的老接口，这个网关根本没有。
 *       就算有，它也只能翻成英文，用户要「翻成日语」照样做不到。
 *     · POST /audio/transcriptions 的 prompt 里写「顺便翻译成英文」—— 不靠谱，
 *       那是给 whisper 的上下文提示，不是指令开关，模型会照样只输出原语言。
 *   所以「先转文字、再用对话模型翻译」是这里**唯一**走得通的路。
 *   关键词提取同理：抽取是语言理解活，只有对话模型做得了。
 *
 * ── 这个网关在 /chat/completions 上的脾气（同样是实测的） ──────────────
 *
 * 1. `response_format: { type: 'json_object' }` **别用**。这个网关会回 400：
 *      "Response input messages must contain the word 'json' in some form
 *       to use '<…>.format' of type 'json_object'"
 *    而且同一台网关对同一个请求的反应并不稳定（先两次是连接被掐，
 *    第三次才给出上面那句）。所以这里一律**不用** response_format，
 *    改成在提示词里把 JSON 形状写死，回来之后自己宽松解析（见 enrich.js 的 parseJsonLoose）。
 *    少一个会失败的开关，就少一类「时好时坏」。
 *
 * 2. 有些模型「在列表里但没渠道」：`deepseek-v3.2` → 503
 *      {"error":{"message":"分组 DeepSeek 下模型 … 无可用渠道（distributor）"}}
 *    这是**账号侧的分组问题**，不是我们写错了。所以选模型不能只看 /models 列表 ——
 *    要按偏好顺序试，遇到「没渠道 / 不存在」就换下一个（见 chatWithFallback）。
 *
 * 3. 连接会被掐：探针里 6 次请求有 3 次直接 `TypeError: fetch failed`
 *    （不是 HTTP 错误，是 TCP 层就断了）。这种必须重试 —— 对 fetch failed
 *    一视同仁地重试，和 upstream.js 里对那句 EOF 的处理是同一个道理。
 *
 * 4. Key 仍然只从环境变量读（upstream.readConfig），本文件不留任何字面量。
 */
'use strict';

const Upstream = require('./upstream.js');

const DEFAULTS = {
  chatModel: 'gpt-4o-mini',
  timeoutMs: 120000,
  tries: 3,
};

/** 列表里带这些的**不是**对话模型，选模型时先排掉 */
const NOT_CHAT = [
  /whisper|transcrib|speech|audio|tts([-_]|$)|text[-_]?to[-_]?speech/i,
  /embed|moderation|rerank/i,
  /dall-?e|gpt-image|image|vision|sora|veo|kling|video|music|suno/i,
  /realtime/i,
];

/**
 * 选对话模型的偏好顺序。
 *
 * 为什么 gpt-4o-mini 排第一：翻译 / 提关键词这种活它完全够用，
 * 而且每次请求只花几百 token（实测一次翻译 579 token），是这台网关上
 * 「便宜 + 稳 + 不慢」三项都占的那个。实测 8.6 秒返回整段译文。
 */
const CHAT_PREFERRED = [
  /^gpt-4o-mini$/i,
  /^gpt-4o-mini-\d/i,
  /^gpt-4\.1-mini$/i,
  /^gpt-4o$/i,
  /^gpt-4\.1$/i,
  /^gpt-4o/i,
  /^gpt-4/i,
  /deer|deepseek/i,
  /claude-.*haiku/i,
  /gemini-.*flash/i,
];

function rankOf(id) {
  for (let i = 0; i < CHAT_PREFERRED.length; i += 1) {
    if (CHAT_PREFERRED[i].test(id)) return i;
  }
  return CHAT_PREFERRED.length + 1;
}

function isChatModel(id) {
  const name = String(id || '').trim();
  if (!name) return false;
  if (NOT_CHAT.some((re) => re.test(name))) return false;
  // 列表里还混着 thinking / -all / -low 这类变体，它们也是对话模型，保留
  return true;
}

/**
 * 排出一串「可以拿来试」的对话模型。
 *
 * @param {string[]} listed 账号 /models 里的 id
 * @param {string}   [override] 环境变量指名的（AI_CHAT_MODEL）
 * @returns {string[]} 从最想用到最不想用的顺序；override 永远排第一
 */
function pickChatModels(listed, override) {
  const out = [];
  const push = (id) => {
    const name = String(id || '').trim();
    if (name && !out.includes(name)) out.push(name);
  };
  const forced = String(override || '').trim();
  if (forced) push(forced);

  const candidates = (listed || []).filter(isChatModel).sort((a, b) => {
    const ra = rankOf(a);
    const rb = rankOf(b);
    if (ra !== rb) return ra - rb;
    // 同档里短的优先（gpt-4o 比 gpt-4o-2024-11-20 更省心：不会被下架）
    if (a.length !== b.length) return a.length - b.length;
    return a.localeCompare(b);
  });
  for (const id of candidates) push(id);
  // 列表拿不到（或列表里一个都没命中）时的兜底：实测能用的那个
  push(DEFAULTS.chatModel);
  return out.slice(0, 6);
}

/** 这个模型的失败是「它不行，换一个」还是「整个账号不行」 */
function isModelProblem(err) {
  const status = (err && err.status) || 0;
  const message = String((err && err.message) || '');
  if (/无可用渠道|distributor|model_not_found|不存在|无此模型/i.test(message)) return true;
  if (status === 404) return true;
  // 501 没实现、429 配额、401/402/403 账号问题 —— 换模型没用
  if ([401, 402, 403, 429, 501].includes(status)) return false;
  if (status === 400 && /模型|model/i.test(message)) return true;
  return false;
}

/**
 * 发一次对话请求。
 *
 * @param {object} options
 *   apiKey, baseUrl, model, messages（[{role, content}]）,
 *   temperature, maxTokens, tries, timeoutMs, signal, log
 * @returns {Promise<{text:string, model:string, usage:object|null, finishReason:string, ms:number}>}
 */
async function chat(options) {
  const o = options || {};
  const messages = Array.isArray(o.messages) ? o.messages : [];
  if (!messages.length) throw new Upstream.UpstreamError('没有要给模型的内容', 0);
  if (!String(o.model || '').trim()) throw new Upstream.UpstreamError('没有指定对话模型', 0);

  const body = {
    model: String(o.model),
    messages,
    temperature: Number.isFinite(Number(o.temperature)) ? Number(o.temperature) : 0.2,
  };
  if (Number(o.maxTokens) > 0) body.max_tokens = Math.floor(Number(o.maxTokens));
  // 注意：这里**故意不设** response_format，原因见文件头第 1 条

  const tries = Math.max(1, Math.min(5, Number(o.tries) > 0 ? Number(o.tries) : Number(process.env.AI_CHAT_TRIES) || DEFAULTS.tries));
  const timeoutMs = Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : Number(process.env.AI_CHAT_TIMEOUT_MS) || DEFAULTS.timeoutMs;
  const waits = [600, 1600, 3200];
  const startedAt = Date.now();

  const once = async () => {
    const guard = Upstream.makeGuard(o.signal, 0, timeoutMs);
    try {
      const res = await fetch(`${String(o.baseUrl || '').replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers: Object.assign(
          { 'content-type': 'application/json', accept: 'application/json' },
          Upstream.authHeaders(o.apiKey)
        ),
        body: JSON.stringify(body),
        signal: guard.signal,
      });
      const bodyText = await res.text().catch(() => '');
      return { res, bodyText, guard };
    } catch (err) {
      guard.dispose();
      // fetch failed / 连接被掐：不是 HTTP 错误，也要能重试
      const message = Upstream.redact((err && err.message) || String(err), o.apiKey);
      const wrapped = new Upstream.UpstreamError(`请求对话模型失败：${message}`, 0);
      wrapped.network = err && err.name !== 'AbortError';
      const why = guard.killed();
      if (why === 'timeout') throw new Upstream.UpstreamError(`对话模型超时（${Math.round(timeoutMs / 1000)} 秒没回），稍后再试`, 0);
      if (why === 'cancel') throw new Upstream.UpstreamError('对话请求已取消', 0);
      throw wrapped;
    }
  };

  let last = null;
  for (let i = 0; i < tries; i += 1) {
    if (i > 0) await Upstream.sleep(waits[Math.min(i - 1, waits.length - 1)]);
    let out;
    try {
      out = await once();
    } catch (err) {
      last = err;
      // 网络层断了值得重试；超时 / 取消不重试（重试只会让用户多等一轮）
      if (err && err.network && i + 1 < tries) {
        if (typeof o.log === 'function') o.log(`连接被掐（${err.message}），第 ${i + 1} 次重试`);
        continue;
      }
      throw err;
    }
    if (out.res.ok) {
      const data = safeJson(out.bodyText);
      out.guard.dispose();
      if (!data) throw new Upstream.UpstreamError('对话模型返回的不是合法 JSON', 0);
      if (data.error) {
        throw new Upstream.UpstreamError(Upstream.redact(data.error.message || '对话模型返回错误', o.apiKey), 0);
      }
      const pick = data.choices && data.choices[0];
      const text = String((pick && pick.message && pick.message.content) || '').trim();
      if (!text) {
        throw new Upstream.UpstreamError(
          `对话模型返回成功，但没有内容（响应字段：${Object.keys(data).slice(0, 8).join(' / ') || '(空)'}）`,
          0
        );
      }
      return {
        text,
        model: String(data.model || o.model),
        usage: data.usage || null,
        finishReason: String((pick && pick.finish_reason) || ''),
        ms: Date.now() - startedAt,
      };
    }
    out.guard.dispose();
    const err = new Upstream.UpstreamError(Upstream.describeStatus(out.res.status, out.bodyText, o.apiKey), out.res.status);
    last = err;
    const retriable = out.res.status >= 500 && out.res.status !== 501;
    if (!retriable) throw err;
    if (typeof o.log === 'function' && i + 1 < tries) {
      o.log(`对话模型回 ${out.res.status}，第 ${i + 1} 次重试`);
    }
  }
  throw last || new Upstream.UpstreamError('对话模型没给出结果', 0);
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * 按偏好顺序试模型，遇到「这个模型没渠道 / 不存在」就换下一个。
 *
 * 为什么需要它而不是「选定一个用到底」：这台网关上 deepseek-v3.2 明明在 /models 里，
 * 请求却回 503「分组 DeepSeek 下模型…无可用渠道」—— 账号侧的分组和列表是两套账。
 * 用户不该为了这个去猜哪个模型能用。
 *
 * @returns {Promise<{text, model, usage, finishReason, ms, tried: string[]}>}
 */
async function chatWithFallback(options) {
  const o = options || {};
  const candidates = (o.candidates && o.candidates.length ? o.candidates : pickChatModels([], o.model)).slice(0, 4);
  const tried = [];
  let lastErr = null;
  for (const model of candidates) {
    tried.push(model);
    try {
      const out = await chat(Object.assign({}, o, { model, candidates: undefined }));
      return Object.assign({}, out, { tried });
    } catch (err) {
      lastErr = err;
      if (!isModelProblem(err)) throw err;
      if (typeof o.log === 'function') o.log(`${model} 用不了（${err.message.slice(0, 60)}），换下一个模型`);
    }
  }
  const err = lastErr || new Upstream.UpstreamError('没有可用的对话模型', 0);
  err.tried = tried;
  throw err;
}

module.exports = {
  DEFAULTS,
  NOT_CHAT,
  CHAT_PREFERRED,
  isChatModel,
  rankOf,
  pickChatModels,
  isModelProblem,
  chat,
  chatWithFallback,
};
