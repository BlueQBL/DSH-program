/*!
 * 拾音 · 语音转写台 —— 区分说话人（speakers.js，仅服务端）
 *
 * ── 先说清楚这里**不是**什么 ─────────────────────────────────────
 *
 * 它不是声纹识别，也不是真正的说话人分离（diarization）。
 *
 * 这个平台上唯一能分离说话人的模型是 `gpt-4o-transcribe-diarize`，实测回
 * 400「模型 gpt-4o-transcribe-diarize 的价格尚未由管理员配置，暂时无法使用」
 * —— 账号里没这个模型，花钱也调不动。另外试过让 whisper-1 在 prompt 里
 * 按「说话人A：」「说话人B：」的格式输出，**它根本不照做**，照样只给一段纯文本。
 *
 * 所以这里做的是**推定**：拿两样真实的信号去猜谁在说话 ——
 *
 *   1. **音高（F0）**：同一个人说话的音高是稳的，男女之间差一倍很常见。
 *      这一项是**从音频上真算出来的**（自相关法，见 pitchOf），不是编的。
 *   2. **停顿**：换人说话中间通常有一段空白。segments 的 start/end 是
 *      上游给的真时间戳（whisper-1 的 verbose_json），间隔够大就当作一次换人。
 *
 * 两项加起来能把「一男一女对话」分得挺准；**同一个性别、同样音域的两个人会分不开**，
 * 也可能把一个人因为情绪起伏分成两个。这是方法的边界，所以：
 *   · 结果带 confidence，界面上如实标成「推定」；
 *   · 界面上说话人**可以改名**（把「说话人 1」改成「张工」），改完存进留档；
 *   · 一个都分不出来、或者只分出一个人的时候，直接说出来，不假装。
 *
 * ── 为什么在服务端算音高 ─────────────────────────────────────────
 *
 * 因为 WAV 已经在服务端了（转写要用的就是它），而且 Node 里算这个有现成的
 * Float32Array 和 Buffer，还能被 test/ 直接测（喂两个不同频率的正弦波进去就能验）。
 * 要在浏览器里算，就得把同一套 DSP 再写一遍、而且测不到。
 */
'use strict';

const LIMITS = {
  /** 最多分出几个人 —— 再多就不可信了（音高聚类撑不住） */
  maxSpeakers: 4,
  /** 两个音高的比值超过它，就当作「不是同一个人」 */
  pitchRatio: 1.22,
  /** 段与段之间停顿超过它（秒），当作一次换人 */
  gapSec: 0.6,
  /** 一个「候选说话人块」至少要有多长才拿来当聚类样本（秒） */
  minRunSec: 0.35,
  /** 每段最多取多少个分析帧（够用就行，别把 CPU 烧了） */
  framesPerSegment: 24,
  /** 音高搜索范围（Hz）：人声基频基本落在这里 */
  minHz: 60,
  maxHz: 400,
  /** 自相关峰值低于它就算「这一帧没有基频」（清音、噪声、静音） */
  voicedThreshold: 0.5,
};

/* ── WAV 解析（只认 16bit PCM —— 我们上传的就是这一种） ───────────── */

/**
 * 把 WAV 字节拆成 Float32 单声道采样。
 * 认不出来就返回 null（外部格式、压缩 WAV、只有头没有数据……），调用方据此降级。
 *
 * @param {Buffer|Uint8Array} buffer
 * @returns {{sampleRate:number, channels:number, samples:Float32Array, seconds:number}|null}
 */
function parseWav(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  if (buf.length < 44) return null;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;

  let offset = 12;
  let fmt = null;
  let dataStart = -1;
  let dataSize = 0;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === 'fmt ' && size >= 16 && body + 16 <= buf.length) {
      fmt = {
        audioFormat: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        bitsPerSample: buf.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      dataStart = body;
      dataSize = Math.min(size, buf.length - body);
      break;
    }
    offset = body + size + (size % 2);
  }
  if (!fmt || dataStart < 0) return null;
  if (fmt.audioFormat !== 1 || fmt.bitsPerSample !== 16) return null;
  const channels = Math.max(1, fmt.channels);
  if (!fmt.sampleRate) return null;

  const frameBytes = channels * 2;
  const frames = Math.floor(dataSize / frameBytes);
  if (frames <= 0) return null;
  const samples = new Float32Array(frames);
  for (let i = 0; i < frames; i += 1) {
    // 多声道并成单声道：分析音高只要能听清一个声音就够了
    let sum = 0;
    for (let c = 0; c < channels; c += 1) sum += buf.readInt16LE(dataStart + i * frameBytes + c * 2);
    samples[i] = sum / channels / 32768;
  }
  return { sampleRate: fmt.sampleRate, channels, samples, seconds: frames / fmt.sampleRate };
}

/** 一段采样里的均方根（判「这一帧有没有声音」）；from / to 省略就是整段 */
function rmsOf(samples, from, to) {
  if (!samples || !samples.length) return 0;
  const a = Number.isFinite(from) ? Math.max(0, Math.floor(from)) : 0;
  const b = Number.isFinite(to) ? Math.min(samples.length, Math.floor(to)) : samples.length;
  if (b <= a) return 0;
  let sum = 0;
  for (let i = a; i < b; i += 1) sum += samples[i] * samples[i];
  return Math.sqrt(sum / (b - a));
}

/**
 * 一帧的基频（自相关法）。
 *
 * 做法：把这一帧和它自己的各个延迟版本做相关，延迟 = 一个周期时相关最大；
 * 那个延迟的倒数就是频率。取不到（清音 / 太轻 / 周期性不够）就回 0。
 *
 * ── 这里有一个**必须**这么写的细节：取「第一个够高的峰」，不是「最高的那个」 ──
 *
 * 一个周期信号在 1 倍周期、2 倍周期、3 倍周期……上相关都接近 1（整数倍周期的延迟
 * 同样对齐）。如果取全局最大值，几乎总是落在**最长**的那个延迟上 ——
 * 于是量出来的频率是真实基频的 1/2 或 1/3。实测就是这样：220Hz 的正弦波量出 73.4Hz
 * （正好是 220/3），300Hz 量出 100Hz（300/3）。
 *
 * 所以改成：先算出所有延迟的相关值，取一个「够高」的门槛（全局最高值的 86%），
 * 然后从**最短**的延迟开始往上找第一个局部峰，那个才是基音周期。
 * 用 86% 而不是 100%，是因为真实语音的浊音不是理想周期信号，
 * 基音峰常常比某个两倍周期的峰略低一点。
 *
 * @returns {number} Hz；0 表示这一帧没有基频
 */
function framePitch(samples, offset, length, sampleRate) {
  const minLag = Math.max(2, Math.floor(sampleRate / LIMITS.maxHz));
  const maxLag = Math.min(length - 2, Math.floor(sampleRate / LIMITS.minHz));
  if (maxLag <= minLag) return 0;

  // 先看有没有声音：静音帧做自相关只会得到噪声
  let energy = 0;
  for (let i = 0; i < length; i += 1) energy += samples[offset + i] * samples[offset + i];
  if (energy / length < 1e-5) return 0;

  const corr = new Float64Array(maxLag - minLag + 1);
  let top = 0;
  for (let lag = minLag; lag <= maxLag; lag += 1) {
    let sum = 0;
    let norm = 0;
    for (let i = 0; i + lag < length; i += 1) {
      const a = samples[offset + i];
      const b = samples[offset + i + lag];
      sum += a * b;
      norm += a * a + b * b;
    }
    if (norm <= 0) continue;
    // 归一化互相关：不归一化的话，能量大的帧永远赢
    const value = (2 * sum) / norm;
    corr[lag - minLag] = value;
    if (value > top) top = value;
  }
  if (top < LIMITS.voicedThreshold) return 0;

  const need = Math.max(LIMITS.voicedThreshold, top * 0.86);
  for (let lag = minLag; lag <= maxLag; lag += 1) {
    const value = corr[lag - minLag];
    if (value < need) continue;
    const prev = lag > minLag ? corr[lag - minLag - 1] : -1;
    const next = lag < maxLag ? corr[lag - minLag + 1] : -1;
    // 局部峰：比左右两边都高（或相等）。第一个够高的局部峰就是基音周期
    if (value >= prev && value >= next) return sampleRate / lag;
  }
  return 0;
}

/**
 * 一段音频的基频（取所有有声帧的中位数）。
 *
 * 用中位数而不是平均数：一个段里混进几帧噪声或爆破音，平均会被拖走，中位数不会。
 */
function pitchOf(samples, sampleRate, startSec, endSec, options) {
  const o = options || {};
  const frameLen = Math.round(sampleRate * 0.03); // 30ms
  const from = Math.max(0, Math.round(startSec * sampleRate));
  const to = Math.min(samples.length, Math.round(endSec * sampleRate));
  const span = to - from;
  if (span < frameLen) return 0;

  const maxFrames = Number(o.maxFrames) > 0 ? Number(o.maxFrames) : LIMITS.framesPerSegment;
  const room = Math.floor(span / frameLen);
  const frames = Math.min(room, maxFrames);
  const step = frames > 1 ? Math.floor((span - frameLen) / (frames - 1)) : 0;

  const values = [];
  for (let f = 0; f < frames; f += 1) {
    const offset = from + f * step;
    const hz = framePitch(samples, offset, frameLen, sampleRate);
    if (hz > 0) values.push(hz);
  }
  if (!values.length) return 0;
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  const median = values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
  return Math.round(median * 10) / 10;
}

/**
 * 给每个 segment 算两个特征：音高和响度。
 * 拿不到音频（不是 WAV）时，features 里每项的 f0 都是 0 —— 分组会退化成「只看停顿」。
 */
function featuresFor(pcm, segments) {
  const list = Array.isArray(segments) ? segments : [];
  return list.map((seg, index) => {
    const start = Math.max(0, Number(seg && seg.start) || 0);
    const end = Math.max(start, Number(seg && seg.end) || 0);
    if (!pcm || !pcm.samples || !end) return { index, f0: 0, rms: 0 };
    return {
      index,
      f0: pitchOf(pcm.samples, pcm.sampleRate, start, end),
      rms: Math.round(rmsOf(pcm.samples, Math.round(start * pcm.sampleRate), Math.round(end * pcm.sampleRate)) * 1000) / 1000,
    };
  });
}

/* ── 分组 ─────────────────────────────────────────────────────── */

function median(list) {
  const values = (list || []).filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (!values.length) return 0;
  const mid = Math.floor(values.length / 2);
  const m = values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
  return Math.round(m * 10) / 10;
}

function ratioOf(a, b) {
  if (!a || !b) return 1;
  return a > b ? a / b : b / a;
}

/**
 * 把 segments 按「音高 + 停顿」推成若干说话人。
 *
 * @param {object} options
 *   segments: [{start,end,text}]          上游给的分句时间戳
 *   features: [{f0,rms}]                  和 segments 一一对应（可以没有）
 *   maxSpeakers                           最多几个人
 * @returns {{ok:boolean, speakers:Array, turns:Array, confidence:string, note:string, message:string}}
 */
function groupSpeakers(options) {
  const o = options || {};
  const segments = (Array.isArray(o.segments) ? o.segments : [])
    .map((s, index) => ({
      index,
      start: Math.max(0, Number(s && s.start) || 0),
      end: Math.max(0, Number(s && s.end) || 0),
      text: String((s && s.text) || '').trim(),
    }))
    .filter((s) => s.text);
  const maxSpeakers = Math.max(2, Math.min(LIMITS.maxSpeakers, Number(o.maxSpeakers) || 3));

  if (!segments.length) {
    return {
      ok: false,
      speakers: [],
      turns: [],
      confidence: 'none',
      note: '',
      message: '没有分句时间戳，区分不了说话人 —— 只有 whisper-1 会返回分句，换它转写一次就有',
    };
  }

  const features = Array.isArray(o.features) ? o.features : [];
  const f0Of = (seg) => {
    const hit = features.find((f) => f && f.index === seg.index);
    return hit ? Number(hit.f0) || 0 : 0;
  };
  const voicedCount = segments.filter((s) => f0Of(s) > 0).length;

  // ① 先按停顿 / 音高突变切成「候选说话人块」
  const runs = [];
  let current = null;
  for (const seg of segments) {
    const f0 = f0Of(seg);
    const prev = current ? current.segments[current.segments.length - 1] : null;
    let split = !prev;
    if (prev) {
      const gap = seg.start - prev.end;
      if (gap >= LIMITS.gapSec) split = true;
      const prevF0 = median(current.segments.map(f0Of));
      if (f0 > 0 && prevF0 > 0 && ratioOf(f0, prevF0) > LIMITS.pitchRatio) split = true;
    }
    if (split) {
      current = { segments: [] };
      runs.push(current);
    }
    current.segments.push(seg);
  }

  // ② 把这些块按音高归并成说话人（音高接近的块是同一个人）
  //
  // 注意最后那个分支的前提：**只有全程压根没算出任何音高时**，停顿才是唯一的证据，
  // 这时候每个块就该各算一个人（不然「按停顿分」这件事就白做了 —— 所有块会被并成一个人）。
  // 反过来，如果有些段算出了音高、只是这一块没算出来（清音 / 太短），
  // 那才应该跟着上一块走，别因为「没测出来」就凭空造出一个新人。
  const speakers = []; // { f0s: [], runs: [] }
  let lastSpeaker = null;
  for (const run of runs) {
    const runF0 = median(run.segments.map(f0Of));
    let target = null;
    if (runF0 > 0) {
      let bestRatio = Number.POSITIVE_INFINITY;
      for (const sp of speakers) {
        const center = median(sp.f0s);
        const ratio = ratioOf(runF0, center);
        if (ratio <= LIMITS.pitchRatio && ratio < bestRatio) {
          bestRatio = ratio;
          target = sp;
        }
      }
    } else if (lastSpeaker && voicedCount > 0) {
      target = lastSpeaker;
    }
    if (!target) {
      if (speakers.length >= maxSpeakers) {
        // 已经满了：并给音高最近的，实在没有就给第一个
        const ranked = speakers
          .map((sp) => ({ sp, ratio: runF0 > 0 ? ratioOf(runF0, median(sp.f0s)) : Number.POSITIVE_INFINITY }))
          .sort((a, b) => a.ratio - b.ratio);
        target = ranked[0].sp;
      } else {
        target = { f0s: [], runs: [] };
        speakers.push(target);
      }
    }
    target.runs.push(run);
    if (runF0 > 0) target.f0s.push(runF0);
    lastSpeaker = target;
  }

  // ③ 编号：按第一次开口的先后（S1 一定是先说话的那个）
  const ordered = speakers
    .map((sp) => {
      const segs = sp.runs.flatMap((r) => r.segments);
      return {
        id: '',
        f0: median(sp.f0s),
        firstAt: Math.min(...segs.map((s) => s.start)),
        lastAt: Math.max(...segs.map((s) => s.end)),
        seconds: Math.round(segs.reduce((sum, s) => sum + (s.end - s.start), 0) * 10) / 10,
        chars: segs.reduce((sum, s) => sum + s.text.length, 0),
        segments: segs.map((s) => s.index),
      };
    })
    .sort((a, b) => a.firstAt - b.firstAt)
    .map((sp, i) => Object.assign(sp, { id: `S${i + 1}`, label: `说话人 ${i + 1}` }));

  // ④ 转成一条条「谁说了什么」，连续同一人的合成一条（界面上读起来才顺）
  const speakerOfSeg = new Map();
  for (const sp of ordered) for (const idx of sp.segments) speakerOfSeg.set(idx, sp.id);
  const turns = [];
  for (const seg of segments) {
    const id = speakerOfSeg.get(seg.index) || 'S1';
    const last = turns[turns.length - 1];
    if (last && last.speaker === id) {
      last.end = Math.max(last.end, seg.end);
      last.text = `${last.text}${joinGap(last.text, seg.text)}${seg.text}`;
      continue;
    }
    turns.push({ speaker: id, start: seg.start, end: seg.end, text: seg.text });
  }

  // ⑤ 这个结论有多可信 —— 说实话，别一律标「准」
  let confidence = 'weak';
  if (!voicedCount) confidence = 'none';
  else if (ordered.length > 1) {
    const centers = ordered.map((sp) => sp.f0).filter((v) => v > 0).sort((a, b) => a - b);
    const separated = centers.length > 1 && ratioOf(centers[centers.length - 1], centers[0]) >= LIMITS.pitchRatio;
    confidence = separated ? 'good' : 'weak';
  }

  let note = '';
  if (!voicedCount) note = '没算出音高（音频不是 WAV，或者全程没有清楚的嗓音），只能按停顿猜';
  else if (ordered.length === 1) note = '只分出一个说话人 —— 要么真的只有一个人在说，要么两个人的音高太接近';
  else if (confidence === 'weak') note = '分出的人之间音高差别不大，可能分错 —— 同性别、音域接近的两个人最容易混';
  else note = '按音高和停顿推的，不是声纹识别 —— 同性别的人可能被并成一个';

  return {
    ok: true,
    speakers: ordered,
    turns,
    confidence,
    note,
    message: '',
    voicing: voicedCount,
  };
}

/** 两个相邻段拼到一起时，中文不加空格，英文加一个（不然读起来黏在一起） */
function joinGap(prevText, nextText) {
  const a = String(prevText || '').slice(-1);
  const b = String(nextText || '').slice(0, 1);
  if (!a || !b) return '';
  const latin = /[A-Za-z0-9,.;:!?']/;
  return latin.test(a) && latin.test(b) ? ' ' : '';
}

/** 把推定结果拼成带说话人前缀的对白（复制 / 导出用） */
function transcriptOf(turns, names) {
  const alias = names && typeof names === 'object' ? names : {};
  return (Array.isArray(turns) ? turns : [])
    .map((turn) => `${alias[turn.speaker] || turn.speaker}：${turn.text}`)
    .join('\n');
}

/**
 * 一步到位：给音频 + segments，返回说话人推定结果。
 * 音频认不出来（不是 16bit PCM WAV）也能跑，只是退化成「只看停顿」。
 */
function analyse(options) {
  const o = options || {};
  const segments = Array.isArray(o.segments) ? o.segments : [];
  let pcm = null;
  if (o.buffer) pcm = parseWav(o.buffer);
  const features = pcm ? featuresFor(pcm, segments) : [];
  const out = groupSpeakers({ segments, features, maxSpeakers: o.maxSpeakers });
  return Object.assign(out, {
    features,
    audioUsable: Boolean(pcm),
    audioSeconds: pcm ? Math.round(pcm.seconds * 10) / 10 : 0,
  });
}

module.exports = {
  LIMITS,
  parseWav,
  rmsOf,
  framePitch,
  pitchOf,
  featuresFor,
  groupSpeakers,
  transcriptOf,
  analyse,
  joinGap,
};
