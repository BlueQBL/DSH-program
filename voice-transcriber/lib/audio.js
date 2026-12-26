/*!
 * 拾音 · 语音转写台 —— 音频小工具（audio.js，仅服务端）
 *
 * 这里只干四件事，都是被真实情况逼出来的：
 *
 *   1. sniff()      从**文件头**认出这是什么音频。别看扩展名、也别信客户端报的 mime：
 *                   浏览器给的 blob.type 在 Safari 和 Chrome 上同一个录音都不一样，
 *                   而上传给上游的 filename 一旦和内容对不上，上游会回一句
 *                   莫名其妙的 500（这个网关就是这样，见 upstream.js 里的说明）。
 *   2. silentWav()  「检测一个模型能不能转写」用的探针音频：1 秒 16kHz 单声道静音 wav。
 *                   为什么不放一段真语音：静音只要 1 秒的钱（约 0.0001 美元），
 *                   而且**不需要仓库里存一个二进制音频文件**。
 *                   代价是 whisper 会对静音产生幻觉（常常回 "you" / "Thank you."），
 *                   所以判定「调得通」只看 HTTP 200 + 响应里有 text 字段，不看文本内容 ——
 *                   这一条写在 models.js 里，很容易被后来的维护者改回去，先记在这儿。
 *   3. wavDuration() 数一下 wav 有多长（探针回执、测试断言、界面显示都用到）。
 *   4. limits       上游的硬限制：一次最多 25MB。
 */
'use strict';

const LIMITS = {
  /** OpenAI 系的 /audio/transcriptions 上限：25MB */
  maxBytes: 25 * 1024 * 1024,
  /** 探针音频长度（秒）。1 秒足够触发一次真实调用，再短有些模型会直接空响应 */
  probeSeconds: 1,
};

/** 探针音频的采样率：16k 单声道是语音识别的标准输入，1 秒只有 32KB */
const PROBE_RATE = 16000;

/**
 * 生成一段静音 wav（PCM 16bit 单声道）。
 * 纯手写 44 字节头 + 静音数据，不依赖任何库，也不需要仓库里放二进制文件。
 *
 * @param {number} [seconds] 时长，默认 1 秒
 * @param {number} [rate] 采样率，默认 16kHz
 * @returns {Buffer}
 */
function silentWav(seconds, rate) {
  const secs = Number.isFinite(seconds) && seconds > 0 ? Number(seconds) : LIMITS.probeSeconds;
  const hz = Number.isFinite(rate) && rate > 0 ? Math.floor(Number(rate)) : PROBE_RATE;
  const samples = Math.max(1, Math.floor(secs * hz));
  const dataBytes = samples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16); // fmt 块长度
  buf.writeUInt16LE(1, 20); // 1 = PCM
  buf.writeUInt16LE(1, 22); // 单声道
  buf.writeUInt32LE(hz, 24);
  buf.writeUInt32LE(hz * 2, 28); // 每秒字节数
  buf.writeUInt16LE(2, 32); // 块对齐
  buf.writeUInt16LE(16, 34); // 位深
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  // 静音：后面全是 0，不用填
  return buf;
}

/** 从 wav 头算出时长（秒）；不是 wav 或头不完整时返回 0 */
function wavDuration(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  if (buf.length < 44) return 0;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return 0;
  const byteRate = buf.readUInt32LE(28);
  if (!byteRate) return 0;
  // data 块不一定正好在 36：正常就在，但保险起见找一下
  let offset = 12;
  let dataBytes = 0;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (id === 'data') {
      dataBytes = Math.min(size, buf.length - offset - 8);
      break;
    }
    offset += 8 + size + (size % 2);
  }
  if (!dataBytes) dataBytes = Math.max(0, buf.length - 44);
  return dataBytes / byteRate;
}

/**
 * 从文件头认格式。
 *
 * 顺序有讲究：wav 要先判（RIFF），因为 mp4 的 'ftyp' 在第 4 个字节、
 * 而 webm 的 EBML 头是 1A 45 DF A3 —— 这几个互不重叠，但 mp3 的
 * 0xFF 0xFB 太宽松，必须放最后兜底。
 *
 * @returns {{kind: string, mime: string, ext: string, label: string, accepted: boolean}}
 */
function sniff(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input || []);
  const head = buf.subarray(0, 16);
  const ascii = (from, to) => head.toString('ascii', from, to);

  if (buf.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') {
    return { kind: 'wav', mime: 'audio/wav', ext: 'wav', label: 'WAV', accepted: true };
  }
  if (buf.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) {
    // EBML：Chrome / Edge / Firefox 的 MediaRecorder 默认就是 audio/webm;codecs=opus
    return { kind: 'webm', mime: 'audio/webm', ext: 'webm', label: 'WebM / Opus', accepted: true };
  }
  if (buf.length >= 4 && ascii(0, 4) === 'OggS') {
    return { kind: 'ogg', mime: 'audio/ogg', ext: 'ogg', label: 'Ogg', accepted: true };
  }
  if (buf.length >= 4 && ascii(0, 4) === 'fLaC') {
    return { kind: 'flac', mime: 'audio/flac', ext: 'flac', label: 'FLAC', accepted: true };
  }
  if (buf.length >= 8 && ascii(4, 8) === 'ftyp') {
    // Safari 的 MediaRecorder 给的是 audio/mp4（m4a）
    return { kind: 'mp4', mime: 'audio/mp4', ext: 'm4a', label: 'MP4 / M4A', accepted: true };
  }
  if (buf.length >= 3 && ascii(0, 3) === 'ID3') {
    return { kind: 'mp3', mime: 'audio/mpeg', ext: 'mp3', label: 'MP3', accepted: true };
  }
  if (buf.length >= 2 && head[0] === 0xff && (head[1] & 0xe0) === 0xe0) {
    return { kind: 'mp3', mime: 'audio/mpeg', ext: 'mp3', label: 'MP3', accepted: true };
  }
  if (buf.length >= 5 && ascii(0, 5) === '#!AMR') {
    return { kind: 'amr', mime: 'audio/amr', ext: 'amr', label: 'AMR', accepted: false };
  }
  return { kind: 'unknown', mime: 'application/octet-stream', ext: 'bin', label: '认不出的格式', accepted: false };
}

/** 上传时给上游的文件名：让**内容**决定扩展名，别让客户端报的 mime 决定 */
function filenameFor(buffer, fallbackExt) {
  const hit = sniff(buffer);
  const ext = hit.kind === 'unknown' ? String(fallbackExt || 'bin').replace(/[^a-z0-9]/gi, '') || 'bin' : hit.ext;
  return `recording.${ext}`;
}

module.exports = { LIMITS, PROBE_RATE, silentWav, wavDuration, sniff, filenameFor };
