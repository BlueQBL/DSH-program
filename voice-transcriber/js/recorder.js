/*!
 * 拾音 · 语音转写台 —— 浏览器录音（js/recorder.js）
 *
 * 录音这件事**全在浏览器里做**，用的是浏览器自带的 MediaRecorder，不装任何库。
 * 这个文件负责这几件事：
 *
 *   1. 把「浏览器支持吗 / 为什么不能用」讲清楚（checkSupport）
 *   2. 起停一段录音，顺手把麦克风的音量算出来给界面画波形（createRecorder）
 *   3. 「边说边识别」要的**没压缩过的采样**（createRecorder 里的 PCM 那一路）
 *   4. 万一上游不认浏览器给的格式，把它在本地转成 16kHz 单声道 WAV（blobToWav）
 *
 * 第 4 条不是多余的：Chrome / Firefox 给的是 audio/webm;codecs=opus，
 * Safari 给的是 audio/mp4。whisper 官方两种都收，但中转平台的透传千奇百怪，
 * 真撞上「不认 webm」的时候，总不能让用户重录一遍 —— 本地解码一下转成 WAV 再发，
 * 代价只是一次 decodeAudioData 和几行字节搬运。
 *
 * ── 第 3 条为什么要另开一路 ──────────────────────────────────
 *
 * MediaRecorder 只吐「已经压好的块」（webm / mp4），拿到手是没法往中间切的 ——
 * 想每 2 秒把刚说的那段发去转写，就必须有**能随便切片**的采样。
 * 所以再从同一个麦克风流上挂一个 ScriptProcessor，攒 16kHz 单声道的 Float32。
 *
 * 用 ScriptProcessor 而不是 AudioWorklet：AudioWorklet 要多加载一个模块文件、
 * 而且是异步的（addModule 完才知道成不成），在「点一下立刻开始录音」这条路上
 * 多一个会失败的异步步骤不划算。ScriptProcessor 虽然被标了 deprecated，
 * 但所有浏览器都还在支持它，而且这个场景（本地自用工具、单声道、几秒切一次）
 * 完全不需要 Worklet 的实时性。将来它真被删了，换 Worklet 也只是把
 * makeDownsampler 那段搬进去。
 */

/**
 * 一段录音最长多久。到点自动停。
 *
 * 这个数字是算出来的，不是拍的：录音统一转成 16kHz 单声道 16bit WAV（见 blobToWav），
 * 也就是 32000 字节/秒 = 1.92MB/分钟。上游上限 25MB，所以
 *   12 分钟 × 1.92MB ≈ 23MB，还在上限以内；13 分钟就顶到了。
 * 定 12 分钟，留 2MB 余量给「其实没到上限但已经很接近」的情况。
 */
export const MAX_SECONDS = 12 * 60;

/**
 * 为什么录音要先在本地转成 WAV 再传，而不是把 MediaRecorder 的原样发出去。
 *
 * 这是实测出来的，不是猜的：在 OpenAI-HK 上把同一个浏览器录的两种格式各发 6 次 ——
 *   audio/webm;codecs=opus（Chrome / Edge / Firefox 的默认格式）→ **0/6 成功**
 *     6 次全是 500 "multipart: NextPart: EOF"，而且每次都很快（约 690ms，
 *     是干脆的拒绝，不是超时），说明那个网关的解析器压根不吃 webm。
 *   audio/mp4（Safari 的默认格式）→ 6/6 成功。
 *
 * 也就是说：如果直接把 Chrome 的原生录音发出去，**每一个 Chrome 用户每次都会失败**。
 * 而 WAV 是通用格式 —— 1 秒静音的 wav 探针在同一个网关上反复发了几十次，形形色色的
 * 模型（whisper-1 / gpt-4o-transcribe / gpt-4o-mini-transcribe）全都 200。
 *
 * 所以这里的策略是：**统一转 WAV 再传**（解码在本机做，用浏览器自己的 decodeAudioData，
 * 不装任何库）。代价是体积大一些（1.92MB/分钟，见 MAX_SECONDS 的算法），
 * 换来的是「任何浏览器、任何录音格式都能转」。
 */
export const UPLOAD_FORMAT = 'wav';
const WAV_SAMPLE_RATE = 16000;

/** 实时识别那一路的采样率：和上传的 WAV 一样 16kHz，省得再转一手 */
export const PCM_RATE = WAV_SAMPLE_RATE;

/**
 * 把麦克风采样（AudioContext 的采样率，常见 44.1k / 48k）压到 16kHz。
 *
 * 用「盒式平均」而不是取样点跳跃：直接每 3 个点取 1 个会把高频折回来变成噪声
 * （混叠），平均一下相当于一个最简陋的低通，对人声够用。
 *
 * 它是有状态的（留着上一次没用完的尾巴），所以同一个块序列必须喂给同一个实例 ——
 * 否则每块都会差一点点，几十块之后时间轴就歪了。
 */
function makeDownsampler(fromRate, toRate) {
  if (!fromRate || fromRate === toRate) return (block) => block;
  const ratio = fromRate / toRate;
  let carry = new Float32Array(0);
  return (block) => {
    const input = carry.length ? concatFloat(carry, block) : block;
    const outLen = Math.floor(input.length / ratio);
    const out = new Float32Array(outLen);
    for (let i = 0; i < outLen; i += 1) {
      const start = Math.floor(i * ratio);
      const end = Math.min(input.length, Math.floor((i + 1) * ratio));
      let sum = 0;
      let n = 0;
      for (let j = start; j < end; j += 1) {
        sum += input[j];
        n += 1;
      }
      out[i] = n ? sum / n : 0;
    }
    carry = input.slice(Math.floor(outLen * ratio));
    return out;
  };
}

function concatFloat(a, b) {
  const out = new Float32Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/** 一段采样的均方根 —— 判「这段里到底有没有人在说话」 */
export function rmsOf(samples) {
  if (!samples || !samples.length) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) sum += samples[i] * samples[i];
  return Math.sqrt(sum / samples.length);
}

/** 是不是 webm（EBML 头 1A 45 DF A3）—— 网关唯一明确不吃的那个格式 */
export async function looksLikeWebm(blob) {
  try {
    const head = new Uint8Array(await blob.slice(0, 4).arrayBuffer());
    return head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3;
  } catch {
    return false;
  }
}

/** 浏览器是否支持
 *  注意安全上下文：getUserMedia 只在 https 或 localhost 下可用，
 *  用局域网 IP 直接访问页面时它会是 undefined —— 这个原因必须说出来，
 *  不然用户只会看到「点不动」。 */
/** 本机地址 —— 拼给用户看的那句提示里用；端口跟着当前页面走，不写死（写死过 5280，和考试台撞了） */
function localUrl() {
  try {
    const { port, protocol } = window.location;
    return `${protocol === 'https:' ? 'https' : 'http'}://127.0.0.1:${port || '5290'}/`;
  } catch {
    return 'http://127.0.0.1:5290/';
  }
}

export function checkSupport() {
  if (typeof window === 'undefined') return { ok: false, reason: '不在浏览器环境里' };
  const secure = window.isSecureContext !== false;
  const hasGum = Boolean(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  const hasRec = typeof window.MediaRecorder !== 'undefined';
  if (!hasRec) {
    return { ok: false, reason: '这个浏览器没有 MediaRecorder，录不了音。Chrome / Edge / Firefox / Safari 的较新版本都可以。' };
  }
  if (!hasGum) {
    return {
      ok: false,
      reason: secure
        ? '这个浏览器拿不到麦克风接口（navigator.mediaDevices 不存在）。'
        : `现在不是安全上下文：浏览器只允许 https 或 localhost 用麦克风。换成 ${localUrl()} 打开就能录。`,
    };
  }
  if (!secure) {
    return { ok: false, reason: `现在不是安全上下文：浏览器只允许 https 或 localhost 用麦克风。换成 ${localUrl()} 打开就能录。` };
  }
  return { ok: true, reason: '' };
}

/** 挑一个浏览器支持的录音格式：opus 优先（体积最小，whisper 也认） */
export function pickMime() {
  if (typeof window === 'undefined' || !window.MediaRecorder) return '';
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/ogg;codecs=opus',
    'audio/mp4',
  ];
  for (const mime of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(mime)) return mime;
    } catch {
      /* 有些浏览器 isTypeSupported 会抛 */
    }
  }
  return '';
}

/**
 * 创建一个录音会话。
 *
 * onLevel  每帧一次，给 0..1 的音量（界面拿它画波形）
 * onError  出错时给一句话
 * onAutoStop 到点了自动停（调用方据此走正常停止流程）
 */
export function createRecorder({ onLevel = () => {}, onError = () => {}, onAutoStop = () => {} } = {}) {
  let stream = null;
  let recorder = null;
  let chunks = [];
  let audioCtx = null;
  let analyser = null;
  let rafId = 0;
  let startedAt = 0;
  let stoppedAt = 0;
  let mime = '';
  let autoStopTimer = null;
  let discardNext = false;

  /* ── 实时识别那一路：不给「压好的块」，给能随便切的采样 ── */
  let wantPcm = false;
  let pcmNode = null;
  let pcmSink = null;
  let downsampler = null;
  let pcmBlocks = []; // { start, data } —— start 是「第几个采样」，不是时间
  let pcmTotal = 0;

  function pushPcm(block) {
    if (!block || !block.length) return;
    pcmBlocks.push({ start: pcmTotal, data: block });
    pcmTotal += block.length;
  }

  /** 取 [fromSample, toSample) 这一段采样 —— 一个块一个块抄出来 */
  function pcmRange(fromSample, toSample) {
    const from = Math.max(0, Math.floor(fromSample || 0));
    const to = Math.min(pcmTotal, Math.floor(toSample == null ? pcmTotal : toSample));
    if (to <= from) return new Float32Array(0);
    const out = new Float32Array(to - from);
    for (const block of pcmBlocks) {
      const end = block.start + block.data.length;
      if (end <= from || block.start >= to) continue;
      const s = Math.max(from, block.start);
      const e = Math.min(to, end);
      out.set(block.data.subarray(s - block.start, e - block.start), s - from);
    }
    return out;
  }

  function clearPcm() {
    pcmBlocks = [];
    pcmTotal = 0;
    downsampler = null;
  }

  /** 麦克风电平（RMS）→ 0..1 */
  function readLevel() {
    if (!analyser) return 0;
    const buf = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(buf);
    let sum = 0;
    for (let i = 0; i < buf.length; i += 1) sum += buf[i] * buf[i];
    const rms = Math.sqrt(sum / buf.length);
    // 讲话的 RMS 一般在 0.02~0.3；乘个系数再夹到 0..1，波形才好看
    return Math.min(1, rms * 4.2);
  }

  function loop() {
    onLevel(readLevel());
    rafId = requestAnimationFrame(loop);
  }

  function teardown() {
    if (rafId) cancelAnimationFrame(rafId);
    rafId = 0;
    if (autoStopTimer) clearTimeout(autoStopTimer);
    autoStopTimer = null;
    if (pcmNode) {
      try {
        pcmNode.onaudioprocess = null;
        pcmNode.disconnect();
      } catch {
        /* 已经断了 */
      }
    }
    if (pcmSink) {
      try {
        pcmSink.disconnect();
      } catch {
        /* 已经断了 */
      }
    }
    pcmNode = null;
    pcmSink = null;
    if (stream) {
      stream.getTracks().forEach((t) => {
        try {
          t.stop();
        } catch {
          /* 已经停了 */
        }
      });
    }
    stream = null;
    if (audioCtx) {
      try {
        audioCtx.close();
      } catch {
        /* 已经关了 */
      }
    }
    audioCtx = null;
    analyser = null;
  }

  function mapError(err) {
    const name = (err && err.name) || '';
    if (name === 'NotAllowedError' || name === 'SecurityError') {
      return '麦克风权限被拒绝了。点地址栏左边那个小锁 / 麦克风图标，把权限改成「允许」，再按一次。';
    }
    if (name === 'NotFoundError' || name === 'OverconstrainedError') {
      return '找不到可用的麦克风。检查一下设备是不是插好了、有没有被别的程序独占。';
    }
    if (name === 'NotReadableError') {
      return '麦克风被别的程序占用了（会议软件、录音软件最常见）。关掉那个程序再试。';
    }
    return `录音出错：${(err && err.message) || name || '未知原因'}`;
  }

  return {
    get recording() {
      return Boolean(recorder && recorder.state === 'recording');
    },

    get elapsedMs() {
      if (!startedAt) return 0;
      return (stoppedAt || Date.now()) - startedAt;
    },

    get mime() {
      return mime;
    },

    /** 要不要准备「边说边识别」那一路采样（要在 start 之前设） */
    setStreaming(flag) {
      wantPcm = Boolean(flag);
    },

    /** 已经攒了多少秒的采样（实时识别靠它算「上一块发到哪了」） */
    get pcmSeconds() {
      return pcmTotal / PCM_RATE;
    },

    /** 有没有可用的采样（浏览器没给 AudioContext 时是 false） */
    get hasPcm() {
      return Boolean(pcmNode) || pcmTotal > 0;
    },

    /** 取一段采样，拿去切片做实时识别 */
    pcmRange,

    async start() {
      if (recorder && recorder.state === 'recording') return;
      const support = checkSupport();
      if (!support.ok) {
        onError(support.reason);
        return false;
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            channelCount: 1,
            // 语音识别的三个增益项：回声消除、降噪、自动增益。开会 / 外放时差别很大
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });
      } catch (err) {
        onError(mapError(err));
        return false;
      }

      // 波形：把同一个流再接到分析器上
      clearPcm();
      try {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        audioCtx = new Ctx();
        const source = audioCtx.createMediaStreamSource(stream);
        analyser = audioCtx.createAnalyser();
        analyser.fftSize = 1024;
        analyser.smoothingTimeConstant = 0.6;
        source.connect(analyser);

        // 实时识别要的那一路（只有打开了才建 —— 关着的时候不该白烧 CPU）
        if (wantPcm) {
          downsampler = makeDownsampler(audioCtx.sampleRate, PCM_RATE);
          pcmNode = audioCtx.createScriptProcessor(4096, 1, 1);
          pcmNode.onaudioprocess = (ev) => {
            const input = ev.inputBuffer.getChannelData(0);
            // 必须 copy：这个 buffer 下一帧就被浏览器复用了
            pushPcm(downsampler(new Float32Array(input)));
          };
          // 静音收尾：ScriptProcessor 只有连到 destination 才会跑，
          // 但真让它出声就成了自己放自己 —— 用一个 0 增益的增益节点当「地线」
          pcmSink = audioCtx.createGain();
          pcmSink.gain.value = 0;
          source.connect(pcmNode);
          pcmNode.connect(pcmSink);
          pcmSink.connect(audioCtx.destination);
        }
      } catch {
        // 拿不到波形 / 拿不到采样都不影响录音本身 —— 只是没有眼睛、也没法边说边识别
        analyser = null;
        pcmNode = null;
      }

      chunks = [];
      discardNext = false;
      mime = pickMime();
      try {
        recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      } catch (err) {
        teardown();
        onError(`这个浏览器起不了录音器：${(err && err.message) || err}`);
        return false;
      }

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size) chunks.push(ev.data);
      };
      recorder.onerror = (ev) => {
        onError(mapError(ev && ev.error));
      };

      startedAt = Date.now();
      stoppedAt = 0;
      recorder.start();
      loop();
      autoStopTimer = setTimeout(() => {
        if (recorder && recorder.state === 'recording') onAutoStop();
      }, MAX_SECONDS * 1000);
      return true;
    },

    /**
     * 停止录音，把音频交出来。
     * @returns {Promise<{blob: Blob, mime: string, durationMs: number}|null>}
     */
    stop() {
      return new Promise((resolve) => {
        if (!recorder || recorder.state === 'inactive') {
          teardown();
          resolve(null);
          return;
        }
        recorder.onstop = () => {
          const durationMs = (stoppedAt || Date.now()) - startedAt;
          const type = recorder.mimeType || mime || 'audio/webm';
          teardown();
          // onstop 之后 recorder 就没用了，清干净免得下次误用
          recorder = null;
          if (discardNext || !chunks.length) {
            chunks = [];
            resolve(null);
            return;
          }
          const blob = new Blob(chunks, { type });
          chunks = [];
          resolve({ blob, mime: type, durationMs });
        };
        stoppedAt = Date.now();
        try {
          recorder.stop();
        } catch {
          teardown();
          resolve(null);
        }
      });
    },

    /** 丢掉这一段（不产出 blob） */
    discard() {
      discardNext = true;
      return this.stop();
    },
  };
}

/* ── 本地转 WAV：上游不认 webm / mp4 时的兜底 ───────────────── */

/** 把 base 采样率线性插值到 target（whisper 要 16k 就够了） */
function resample(input, fromRate, toRate) {
  if (fromRate === toRate) return input;
  const ratio = fromRate / toRate;
  const outLength = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i += 1) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = input[idx] || 0;
    const b = input[Math.min(idx + 1, input.length - 1)] || 0;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

/** Float32 → 16bit PCM 的 WAV 文件（44 字节头 + 数据） */
function encodeWav(samples, rate) {
  const dataBytes = samples.length * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const writeStr = (offset, text) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // 单声道
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);
  let offset = 44;
  for (let i = 0; i < samples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }
  return buf;
}

/**
 * 把任意浏览器录出来的音频转成 16kHz 单声道 WAV。
 * 解码失败（比如浏览器根本不认自己的录音格式）时抛出，由调用方决定怎么办。
 *
 * @param {Blob} blob
 * @param {{sampleRate?: number}} [options]
 * @returns {Promise<{blob: Blob, seconds: number}>}
 */
export async function blobToWav(blob, options = {}) {
  const target = options.sampleRate || WAV_SAMPLE_RATE;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  const ctx = new Ctx();
  let decoded;
  try {
    const bytes = await blob.arrayBuffer();
    decoded = await ctx.decodeAudioData(bytes.slice(0));
  } finally {
    try {
      ctx.close();
    } catch {
      /* ignore */
    }
  }
  // 多声道并成单声道
  const channels = decoded.numberOfChannels;
  const length = decoded.length;
  const mono = new Float32Array(length);
  for (let c = 0; c < channels; c += 1) {
    const data = decoded.getChannelData(c);
    for (let i = 0; i < length; i += 1) mono[i] += data[i] / channels;
  }
  const resampled = resample(mono, decoded.sampleRate, target);
  const wav = encodeWav(resampled, target);
  return {
    blob: new Blob([wav], { type: 'audio/wav' }),
    seconds: resampled.length / target,
  };
}

/**
 * 从文件头认出这是什么音频（和 lib/audio.js 里服务端那份是同一套判据）。
 * 不看扩展名、不看 blob.type：浏览器报的 type 不可靠，而格式错了上游的报错极其难懂。
 */
export async function sniffBlob(blob) {
  try {
    const head = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
    const text = (from, to) => String.fromCharCode(...head.slice(from, to));
    if (head.length >= 12 && text(0, 4) === 'RIFF' && text(8, 12) === 'WAVE') return 'wav';
    if (head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return 'webm';
    if (head.length >= 4 && text(0, 4) === 'OggS') return 'ogg';
    if (head.length >= 4 && text(0, 4) === 'fLaC') return 'flac';
    if (head.length >= 8 && text(4, 8) === 'ftyp') return 'mp4';
    if (head.length >= 3 && text(0, 3) === 'ID3') return 'mp3';
    if (head.length >= 2 && head[0] === 0xff && (head[1] & 0xe0) === 0xe0) return 'mp3';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

/** 这个网关实测收的格式，可以原样发（省一次转码，也省几倍体积） */
const SEND_AS_IS = new Set(['wav', 'mp3', 'mp4']);

const EXT_OF = { wav: 'wav', mp3: 'mp3', mp4: 'm4a', webm: 'webm', ogg: 'ogg', flac: 'flac' };

/**
 * 上传前的唯一决策点：这个音频该原样发，还是先转成 WAV。
 *
 *   wav / mp3 / mp4（m4a）→ 原样发（都在这个网关上实测过能转写）
 *   webm / ogg / flac / 认不出的 → 转成 16kHz 单声道 WAV 再发
 *
 * webm 一定要转：Chrome / Edge / Firefox 的 MediaRecorder 默认就给 webm，
 * 而这个网关对 webm 是 0/6 全挂（见 UPLOAD_FORMAT 上面的说明）。
 *
 * @returns {Promise<{blob: Blob, mime: string, filename: string, kind: string, converted: boolean, note: string}>}
 */
export async function prepareAudio(blob, options = {}) {
  const kind = await sniffBlob(blob);
  const asIs = { converted: false, note: '' };
  if (!options.forceWav && SEND_AS_IS.has(kind)) {
    const ext = EXT_OF[kind] || 'bin';
    return Object.assign({ blob, mime: blob.type || 'application/octet-stream', filename: `recording.${ext}`, kind }, asIs);
  }
  try {
    const out = await blobToWav(blob);
    return { blob: out.blob, mime: 'audio/wav', filename: 'recording.wav', kind: 'wav', converted: true, seconds: out.seconds, note: '' };
  } catch (err) {
    // 转不出来（极罕见：浏览器的解码器不认自己的录音）—— 那就原样发，并且把话说清楚
    const ext = EXT_OF[kind] || 'bin';
    return {
      blob,
      mime: blob.type || 'application/octet-stream',
      filename: `recording.${ext}`,
      kind,
      converted: false,
      note: `没能在本地转成 WAV（${(err && err.message) || err}），按原格式发出去试试`,
    };
  }
}

/**
 * 把一段 16kHz 单声道采样包成 WAV Blob —— 实时识别的分块用这个。
 *
 * 为什么分块也要包 WAV，而不是把 MediaRecorder 的 webm 块直接发：
 * 那个网关对 webm 是 0/6 全挂（见 UPLOAD_FORMAT 上面的实测说明），
 * 而我们手上的采样本来就是 16k 单声道，包个 44 字节的头就是 WAV，几乎不要钱。
 */
export function wavFromPcm(samples, rate = PCM_RATE) {
  return new Blob([encodeWav(samples, rate || PCM_RATE)], { type: 'audio/wav' });
}

/* ── 显示用的小格式化 ─────────────────────────────────────── */
export function formatTime(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
