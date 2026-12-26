/*!
 * 拾音 · 语音转写台 —— 模型注册表（models.js，仅服务端）
 *
 * 这个项目的模型这一块，比「聊天」「写作」「出图」那三个都更别扭，原因很具体：
 *
 *   **账号的 /models 列表里一个语音转文字模型都没有。**
 *   OpenAI-HK 这个网关列了 199 个模型，音频相关的只有 tts-1 / tts-1-1106 / tts-1-hd /
 *   tts-1-hd-1106 —— 那四个是**文字转语音**，方向相反。whisper-1 根本不在列表里，
 *   但它确实能用（平台文档写了，实测 200）。
 *
 * 所以这里的做法是（和出图那套一个思路，只是兜底的比重更大）：
 *
 *   1. 过滤：先从 /models 里按名字挑「像语音转文字的」（whisper / transcribe / asr …），
 *      把 tts / 语音合成 / 向量 / 审核 / 出图 / 视频全部排掉；
 *   2. 兜底：列表里一个都没有（就是这个平台的情况）时，用 KNOWN_TRANSCRIBE_MODELS ——
 *      平台文档里写着的 whisper-1，加上实测过能用的 gpt-4o-transcribe 系，
 *      并把来源如实标成「来自平台文档」，界面上不会假装这是账号列表；
 *   3. 可用性：**真的调一次才算可用**。语音转写的探针是 1 秒静音 wav，
 *      成本约 0.0001 美元，所以开机就在后台自动跑一遍（不像出图要花几毛钱，
 *      那种必须用户点了才敢测）；结果落盘，重启还记得；
 *   4. 选模型：界面上选了 A 就用 A —— 不偷偷换；A 已知不可用时把话说清楚，让用户自己决定。
 *
 * 探针的判定只看「有没有成功返回」：**不看文本内容**。因为 1 秒静音喂给 whisper，
 * 它会一本正经地回 "you" 或 "Thank you."（幻觉），给 gpt-4o-mini-transcribe 则回空文本。
 * 这两种都说明「调通了」。哪天有人把判据改成「文本非空」，那些模型就会被误判成不可用。
 */
'use strict';

const upstream = require('./upstream.js');
const Audio = require('./audio.js');

const MODEL_LIST_TTL = 5 * 60 * 1000;

/** 名字里带这些的，多半是「语音转文字」模型 */
const TRANSCRIBE_HINTS = [
  /whisper/i,
  /transcrib/i,
  /speech[-_]?to[-_]?text/i,
  /(^|[-_/])asr([-_/]|$)/i,
  /sensevoice/i,
  /paraformer/i,
  /funasr/i,
  /(^|[-_/])(stt|voice[-_]?to[-_]?text)([-_/]|$)/i,
];

/**
 * 名字里带这些的，不管有没有 whisper 字样都不算「语音转文字」：
 * 语音合成（tts / speech / voice）、向量、审核、出图、视频、音乐，全排掉。
 */
const NOT_TRANSCRIBE = [
  /(^|[-_/])tts([-_/]|$|\d)/i,
  /text[-_]?to[-_]?speech/i,
  /audio[-_]?speech/i,
  /speech[-_]?synth/i,
  /embed/i,
  /moderation/i,
  /rerank/i,
  /dall-?e|gpt-image/i,
  /(^|[-_])(image|images|vision)([-_/]|$)/i,
  /sora|veo|kling|hailuo|vidu|runway|video/i,
  /suno|udio|music|realtime/i,
];

/** 排序偏好：越靠前越适合拿来转写 */
const TRANSCRIBE_PREFERRED = [
  /^whisper-1$/i,
  /^gpt-4o-mini-transcribe$/i,
  /^gpt-4o-transcribe$/i,
  /^whisper/i,
  /transcribe/i,
];

/**
 * 列表里认不出语音模型时用的兜底清单。
 *
 *   · whisper-1 —— 平台文档《whisper tts 语音-文字互转》里明确写着：
 *                  「whisper 语音转文字，相关模型有 whisper-1」，
 *                  示例就是 POST /v1/audio/transcriptions，键名 hk- 开头。
 *   · gpt-4o-transcribe / gpt-4o-mini-transcribe —— 文档没写，但同一套
 *                  /audio/transcriptions 接口，实测 200。放进来是因为它们确实能用，
 *                  而列表里又看不见它们 —— 只认文档的话，用户会少两个更好的选择。
 *
 * 不在列表里但试过的（都不可用，所以不写进来）：
 *   whisper（不带 -1）→ 400「价格尚未由管理员配置」
 *   gpt-4o-transcribe-diarize → 同一个 400
 *   whisper-large-v3 / sensevoice / funasr / paraformer-v2 / tts-1 当转写模型用
 *     → 500 + "multipart: NextPart: EOF"（网关不认）
 * 这一串都是真金白银试出来的，别再一个个试了。
 */
const KNOWN_TRANSCRIBE_MODELS = ['whisper-1', 'gpt-4o-mini-transcribe', 'gpt-4o-transcribe'];

/**
 * 哪些转写模型会返回「分句 + 时间戳」（字幕、说话人划分的原料）。
 * 实测只有 whisper 系认 verbose_json；gpt-4o-transcribe / gpt-4o-mini-transcribe
 * 加 verbose_json 是 500 + EOF。所以一律按名字判断，别拿型号列表猜。
 */
const HAS_TIMESTAMPS = /^whisper/i;

function isTranscribeModel(id) {
  if (typeof id !== 'string' || !id.trim()) return false;
  const name = id.trim();
  if (NOT_TRANSCRIBE.some((re) => re.test(name))) return false;
  return TRANSCRIBE_HINTS.some((re) => re.test(name));
}

function filterTranscribeModels(list) {
  return Array.from(new Set((list || []).filter(isTranscribeModel)));
}

function rankTranscribeModel(id, preferred) {
  if (preferred && id === preferred) return -1;
  for (let i = 0; i < TRANSCRIBE_PREFERRED.length; i += 1) {
    if (TRANSCRIBE_PREFERRED[i].test(id)) return i;
  }
  return TRANSCRIBE_PREFERRED.length + 1;
}

function sortTranscribeCandidates(list, preferred) {
  return (list || [])
    .slice()
    .sort((a, b) => {
      const ra = rankTranscribeModel(a, preferred);
      const rb = rankTranscribeModel(b, preferred);
      if (ra !== rb) return ra - rb;
      return a.localeCompare(b);
    });
}

/** 账号级的问题：换模型也救不回来，扫模型时遇到就别再往下试了 */
const GLOBAL_FAILURES = new Set([401, 402, 403, 405, 429]);

/**
 * 建一个模型注册表。一个进程一个。
 *
 * @param {object} config readConfig() 的结果
 * @param {object} [options]
 *   log             日志函数
 *   ttl             列表缓存时长
 *   statusStore     可用性记忆（store.createModelStatusStore()），重启后还在
 *   probeTranscribe 自定义「实测一个模型能不能转写」的实现（测试注入）
 */
function createModelRegistry(config, options) {
  const opt = options || {};
  const log = typeof opt.log === 'function' ? opt.log : () => {};
  const ttl = Number(opt.ttl || MODEL_LIST_TTL);
  const statusStore = opt.statusStore || null;

  let cache = { at: 0, all: [], transcribe: [], source: 'upstream', error: '', note: '' };
  let inflight = null;
  /**
   * 正在检测的模型 → 那个检测的 Promise。
   *
   * 为什么是 Map 而不是一个 Set：开机后台会把候选模型挨个探一遍，用户很可能此时
   * 正好点「检测」同一个模型。以前这里直接回「正在检测中」当成失败 —— 用户看到的就是
   * 「点击检测 → 没通过」，非常冤。现在改成**一起等同一个结果**。
   */
  const probePromises = new Map();
  let warmupDone = false;
  let warmupPromise = null;

  const memoryStatus = new Map();
  let sessionVerified = '';

  /** 可用性：落盘的优先，其次是本次进程里记下的 */
  function statusOf(model) {
    if (!model) return null;
    const saved = statusStore && typeof statusStore.get === 'function' ? statusStore.get(model) : null;
    if (saved) return saved;
    return memoryStatus.get(model) || null;
  }

  function rememberStatus(model, entry) {
    const value = Object.assign({ at: Date.now() }, entry);
    memoryStatus.set(model, value);
    if (statusStore && typeof statusStore.set === 'function') {
      try {
        statusStore.set(model, value);
      } catch (err) {
        log(`⚠ 可用性记录没写成：${err.message}`);
      }
    }
    return value;
  }

  /**
   * 取列表。
   * 拿不到列表不算错误：退回平台文档里的已知模型，并如实标注来源，
   * 界面上会说「列表里没有语音模型，这几个来自平台文档，检测一下才知道能不能用」。
   */
  async function list(force) {
    if (!config.live) {
      return {
        ok: false,
        live: false,
        all: [],
        transcribe: [],
        source: 'offline',
        error: config.reason,
        note: config.reason,
      };
    }
    if (!force && cache.all.length && Date.now() - cache.at < ttl) {
      return {
        ok: true,
        cached: true,
        live: true,
        all: cache.all,
        transcribe: cache.transcribe,
        source: cache.source,
        error: '',
        note: cache.note,
      };
    }
    if (inflight && !force) return inflight;

    inflight = (async () => {
      const out = await upstream.listModels(config);
      if (!out.ok) {
        const transcribe = sortTranscribeCandidates(KNOWN_TRANSCRIBE_MODELS, config.transcribeModel);
        cache = {
          at: Date.now(),
          all: [],
          transcribe,
          source: 'known',
          error: out.error,
          note: `取不到账号模型列表（${out.error}），先按平台文档里能转写的 ${transcribe.length} 个模型显示`,
        };
        return { ok: false, live: true, all: [], transcribe, source: 'known', error: out.error, note: cache.note };
      }
      const found = sortTranscribeCandidates(filterTranscribeModels(out.ids), config.transcribeModel);
      // 这个平台的关键事实：列表里一个语音转文字模型都没有（只有 tts-*）。
      // 这时候**不能**把下拉框留空 —— 要退到文档 + 实测过的那几个。
      const source = found.length ? 'upstream' : 'known';
      const shown = found.length ? found : sortTranscribeCandidates(KNOWN_TRANSCRIBE_MODELS, config.transcribeModel);
      const note = found.length
        ? ''
        : `账号模型列表（${out.ids.length} 个）里没有语音转文字模型，改用平台文档 + 实测确认的 ${shown.length} 个；检测通过才算可用`;
      cache = { at: Date.now(), all: out.ids, transcribe: shown, source, error: '', note };
      return { ok: true, live: true, all: out.ids, transcribe: shown, source, error: '', note };
    })();

    try {
      return await inflight;
    } finally {
      inflight = null;
    }
  }

  /** 默认要用的模型：检测通过的优先，其次配置里的，其次排序最前的 */
  function pickModel() {
    if (!cache.transcribe.length) return config.transcribeModel;
    const verified = cache.transcribe.find((id) => {
      const st = statusOf(id);
      return st && st.ok;
    });
    if (verified) return verified;
    if (config.transcribeModel && cache.transcribe.includes(config.transcribeModel)) return config.transcribeModel;
    return cache.transcribe[0];
  }

  /**
   * 实测一个模型能不能语音转文字。
   *
   * 探针是 1 秒静音 wav：按秒计费的模型这一次大约 0.0001 美元，几乎不花钱，
   * 所以开机就会在后台自动扫一遍（见 warmup）。这一点和出图那个项目不同 ——
   * 那边一次检测要花几毛钱，必须用户点头才行。
   */
  async function verify(model) {
    const id = String(model || '').trim();
    if (!config.live) {
      return { ok: false, live: false, model: id, message: config.reason, offline: true };
    }
    if (!id) {
      return { ok: false, live: true, model: '', message: '先选一个模型再检测' };
    }
    // 同一个模型正在被探（多半是开机那次后台扫描）：等它，别另起一份，也别报「正在检测中」
    if (probePromises.has(id)) return probePromises.get(id);

    const running = runVerify(id).finally(() => probePromises.delete(id));
    probePromises.set(id, running);
    return running;
  }

  async function runVerify(id) {
    const listed = await list();
    const ids = listed.transcribe.slice();
    if (ids.length && !ids.includes(id)) {
      return { ok: false, live: true, model: id, message: `${id} 不在候选清单里（${ids.join(' / ')}），没法检测` };
    }

    const probe =
      typeof opt.probeTranscribe === 'function'
        ? opt.probeTranscribe
        : async (name) => {
            const wav = Audio.silentWav(Audio.LIMITS.probeSeconds);
            const out = await upstream.transcribe({
              apiKey: config.apiKey,
              baseUrl: config.baseUrl,
              model: name,
              buffer: wav,
              filename: 'probe.wav',
              mime: 'audio/wav',
              // 探活用：静音回空文本（或一句幻觉）都算调通，别被 upstream 的「空结果」拦下
              allowEmpty: true,
              timeoutMs: 45000,
            });
            return {
              ok: true,
              message: `调通了（${Audio.LIMITS.probeSeconds} 秒静音探针，回 ${out.text.length} 字）`,
              seconds: Audio.wavDuration(wav),
            };
          };

    try {
      const out = await probe(id);
      if (out && out.ok) {
        sessionVerified = id;
        rememberStatus(id, { ok: true, message: out.message || '调通了，这个模型可以语音转文字' });
        return { ok: true, live: true, model: id, message: out.message || '调通了，这个模型可以语音转文字' };
      }
      const message = (out && out.message) || '调不通';
      rememberStatus(id, { ok: false, message });
      return { ok: false, live: true, model: id, message };
    } catch (err) {
      const message = upstream.redact((err && err.message) || String(err), config.apiKey);
      // 「上游抽风」和「这个模型不行」要分开记：
      //   · 抽风（err.flaky，那句 EOF 重试完还是失败）—— 只记在内存里、不落盘。
      //     不然一次坏窗口就能把一个好模型永久标成不可用，用户下次打开页面还看见红的。
      //   · 其它（未定价 400、Key 无效 401、模型名不存在 404）—— 这是确定的结论，落盘。
      if (err && err.flaky) {
        memoryStatus.set(id, { at: Date.now(), ok: false, flaky: true, message, status: (err && err.status) || 0 });
        return { ok: false, live: true, model: id, message, status: (err && err.status) || 0, flaky: true };
      }
      rememberStatus(id, { ok: false, message, status: (err && err.status) || 0 });
      return { ok: false, live: true, model: id, message, status: (err && err.status) || 0 };
    }
  }

  /**
   * 把候选模型挨个探一遍。开机在后台跑（不挡启动），也可以由 /api/models?refresh=1 触发。
   * 遇到账号级失败（Key 无效 / 余额不足）就停 —— 换模型也救不回来，接着试只是白挨几次 401。
   */
  async function probeAll(options) {
    const opt2 = options || {};
    if (!config.live) return { ok: false, live: false, models: [], note: config.reason };
    const listed = await list(opt2.force);
    const ids = listed.transcribe.slice();
    const results = [];
    for (const id of ids) {
      if (!opt2.force) {
        const st = statusOf(id);
        // 抽风留下的结论不算结论：下次扫的时候要重测它
        if (st && typeof st.ok === 'boolean' && !st.flaky) {
          results.push({ model: id, ok: st.ok, message: st.message || '', cached: true });
          continue;
        }
      }
      const out = await verify(id);
      results.push({ model: id, ok: out.ok, message: out.message, cached: false });
      if (!out.ok && out.status && GLOBAL_FAILURES.has(out.status)) {
        log(`账号级失败（${out.status}），停止继续检测模型`);
        break;
      }
    }
    return { ok: true, live: true, models: results };
  }

  /** 开机后台探一遍（不阻塞启动，失败也不吵人） */
  function warmup() {
    if (warmupPromise) return warmupPromise;
    if (!config.live) {
      warmupDone = true;
      return Promise.resolve({ ok: false, live: false, models: [], note: config.reason });
    }
    warmupPromise = probeAll()
      .then((out) => {
        warmupDone = true;
        const good = out.models.filter((m) => m.ok).map((m) => m.model);
        log(good.length ? `可用的转写模型：${good.join(' / ')}` : '没有检测通过的转写模型 —— 页面上会说明');
        return out;
      })
      .catch((err) => {
        warmupDone = true;
        log(`模型检测没跑完：${(err && err.message) || err}`);
        return { ok: false, live: true, models: [], note: (err && err.message) || String(err) };
      });
    return warmupPromise;
  }

  /**
   * 这次请求用哪个模型。
   * 界面上选了 A 就用 A —— 不偷偷换；A 已知不可用时把话说清楚，让用户自己决定。
   */
  function resolveModel(requested) {
    if (!config.live) {
      return { model: '', note: '当前是离线演示引擎，模型选择不生效', offline: true };
    }
    const want = typeof requested === 'string' ? requested.trim() : '';
    const fallback = pickModel();
    if (!want) return { model: fallback, note: '' };
    if (want.length > 80) return { model: fallback, note: '模型名过长，已改用默认模型' };
    const ids = cache.transcribe.slice();
    if (ids.length && !ids.includes(want)) {
      return { model: fallback, note: `${want} 不在可转写的模型里，已改用 ${fallback || config.transcribeModel}` };
    }
    const st = statusOf(want);
    if (st && st.ok === false) {
      return { model: want, note: `${want} 最近一次检测没通过：${st.message || '调不通'}`, unavailable: true };
    }
    return { model: want, note: '' };
  }

  /** 界面下拉框要的清单：带可用性标记 */
  function modelsForUi() {
    const picked = pickModel();
    return cache.transcribe.map((id) => {
      const st = statusOf(id);
      // flaky：检测时撞上上游坏窗口了 —— 不是这个模型的错，界面上标成「待重测」而不是红的
      const state = probePromises.has(id) ? 'probing' : !st ? 'untested' : st.ok ? 'verified' : st.flaky ? 'flaky' : 'unavailable';
      return {
        id,
        state,
        note: (st && st.message) || '',
        at: (st && st.at) || 0,
        current: id === picked,
        // 这个模型会不会返回分句时间戳 —— 字幕和说话人划分都要它。
        // 实测只有 whisper 系认 verbose_json（gpt-4o-transcribe 加 verbose_json 直接 500）。
        // 界面上据此提醒「挑了这个模型就没有字幕 / 说话人」，而不是等用户点了才说做不了。
        timestamps: HAS_TIMESTAMPS.test(id),
      };
    });
  }

  return {
    list,
    verify,
    probeAll,
    warmup,
    resolveModel,
    statusOf,
    rememberStatus,
    modelsForUi,
    pickModel,
    get cache() {
      return cache;
    },
    get model() {
      return pickModel();
    },
    get source() {
      return cache.source;
    },
    get warmupDone() {
      return warmupDone;
    },
    get sessionVerified() {
      return sessionVerified;
    },
  };
}

module.exports = {
  MODEL_LIST_TTL,
  KNOWN_TRANSCRIBE_MODELS,
  HAS_TIMESTAMPS,
  TRANSCRIBE_HINTS,
  NOT_TRANSCRIBE,
  TRANSCRIBE_PREFERRED,
  GLOBAL_FAILURES,
  isTranscribeModel,
  filterTranscribeModels,
  sortTranscribeCandidates,
  rankTranscribeModel,
  createModelRegistry,
};
