/*!
 * 拾音 · 语音转写台 —— 字幕（subtitle.js，纯函数，服务端与测试共用）
 *
 * 为什么这个文件存在，而不是让上游直接给 srt：
 *   实测（2026-12）`response_format=srt|vtt` 在这个网关上是 **500 + "multipart: NextPart: EOF"**
 *   —— 和「模型不认」是同一句话，试几次都一样。上游唯一给得出来的带时间戳的形状是
 *   `verbose_json` 的 `segments`（实测 whisper-1 对 57 秒音频回了 29 段，
 *   每段都有 start / end）。所以字幕**自己拼**。
 *
 * ── 拼的时候有三件事必须做，不然播出来是垃圾 ──────────────────────
 *
 * 1. **修重叠。** whisper 的 segments 会互相压一点（上一段 end 比下一段 start 大）。
 *    SRT 里两条字幕时间重叠，播放器要么闪要么丢。
 * 2. **切长句。** 一个 segment 可能有 60 个字、占 15 秒 —— 那不是字幕，那是一段话。
 *    切成「一行不超过 42 个字符宽度、最多两行」的小块，时间按字数比例分。
 * 3. **中文按两个宽度算。** 「42 个字符」是拉丁字母的标准，中文一个字占两个宽度，
 *    照 42 个汉字一行切出来会长到糊出屏幕。
 *
 * 还有一条是「没有 segments 怎么办」：gpt-4o-transcribe / gpt-4o-mini-transcribe
 * 不返回 segments（实测加 verbose_json 直接 500）。这时候只能把正文按句号切，
 * 时间**平均分**——那不是真时间戳，所以在结果里如实标出来（guessed），
 * 界面上会写「时间轴是估的」。宁可说清楚，也不要让人以为对得准。
 */
'use strict';

const LIMITS = {
  /** 一行最多多少「字符宽度」（拉丁 1，中日韩 2）。SRT 的通行标准是 42 */
  maxLineUnits: 42,
  /** 一条字幕最多几行 */
  maxLines: 2,
  /** 一条字幕最短显示多久（秒）—— 再短人眼来不及读 */
  minDur: 0.9,
  /** 一条字幕最长显示多久（秒）—— 20 字 / 7 秒是通的，超过就该切 */
  maxDur: 8,
  /** 没有时间戳时，假设每句话大概说多久 */
  guessCueSec: 2.4,
};

/** 一个字符占几个宽度：CJK / 全角算 2，其余算 1 */
function visualLength(text) {
  let units = 0;
  for (const ch of String(text == null ? '' : text)) {
    const code = ch.codePointAt(0);
    units += code >= 0x1100 && (code <= 0x115f || (code >= 0x2e80 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3) || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe30 && code <= 0xfe6f) || (code >= 0xff00 && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6)) ? 2 : 1;
  }
  return units;
}

function pad(n, width) {
  return String(Math.max(0, Math.floor(n))).padStart(width, '0');
}

/** SRT 的时间格式：HH:MM:SS,mmm */
function srtTime(seconds) {
  const total = Math.max(0, Number(seconds) || 0);
  const ms = Math.round(total * 1000);
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const milli = ms % 1000;
  return `${pad(h, 2)}:${pad(m, 2)}:${pad(s, 2)},${pad(milli, 3)}`;
}

/** WebVTT 的时间格式：HH:MM:SS.mmm（就是逗号换点） */
function vttTime(seconds) {
  return srtTime(seconds).replace(',', '.');
}

/** 把一段文本按宽度折成最多 maxLines 行 */
function wrapLines(text, maxUnits) {
  const max = Number(maxUnits) > 0 ? Number(maxUnits) : LIMITS.maxLineUnits;
  const source = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  if (!source) return [];
  const lines = [];
  let line = '';
  let units = 0;
  for (const ch of source) {
    const w = visualLength(ch);
    if (units + w > max && line) {
      // 拉丁文尽量在空格处断，别把单词劈成两半
      const space = ch === ' ' ? -1 : line.lastIndexOf(' ');
      if (space > 0 && visualLength(line.slice(0, space)) > max * 0.5) {
        const rest = line.slice(space + 1);
        lines.push(line.slice(0, space).trim());
        line = rest + ch;
        units = visualLength(line);
      } else {
        lines.push(line.trim());
        line = ch;
        units = w;
      }
      continue;
    }
    line += ch;
    units += w;
  }
  if (line.trim()) lines.push(line.trim());
  return lines;
}

/** 按「宽度」取前缀：返回不超过 maxUnits 宽的最长前缀（**不是**按字符数取） */
function prefixByUnits(text, maxUnits) {
  let out = '';
  let units = 0;
  for (const ch of String(text || '')) {
    const w = visualLength(ch);
    if (units + w > maxUnits) break;
    out += ch;
    units += w;
  }
  if (!out) out = String(text || '').slice(0, 1);
  return out;
}

/**
 * 把一句话按标点切成若干小段（切长字幕用）。
 *
 * `minParts` 是「至少要切成几块」—— 时间太长但字不多的时候要用它：
 * 一个 15 秒的段就算只有 25 个字也得切开，不然观众要盯着同一句字幕看 15 秒。
 */
function chunkText(text, maxUnits, minParts) {
  const max = Number(maxUnits) > 0 ? Number(maxUnits) : LIMITS.maxLineUnits * LIMITS.maxLines;
  const source = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  if (!source) return [];

  const total = visualLength(source);
  const want = Math.max(1, Math.ceil(total / max), Math.floor(Number(minParts) || 1));
  if (want === 1) return [source];
  // 均分：切出来每块的目标宽度
  const budget = Math.max(2, Math.ceil(total / want));

  const marks = ['。', '！', '？', '. ', '! ', '? ', '；', '; ', '，', ', ', '、', ' '];
  const pieces = [];
  let rest = source;
  while (visualLength(rest) > budget) {
    // 注意：这里必须按**宽度**取窗口。按字符数取的话，
    // 中文会取到两倍宽（一个字占两个宽度），切出来还是超宽 —— 踩过。
    const window = prefixByUnits(rest, budget);
    let cut = window.length;
    for (const mark of marks) {
      const at = window.lastIndexOf(mark);
      if (at > window.length * 0.4) {
        cut = at + mark.length;
        break;
      }
    }
    pieces.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) pieces.push(rest);
  return pieces.filter(Boolean);
}

/**
 * 把上游的 segments 收成一条条可播的字幕。
 *
 * @param {Array<{start:number,end:number,text:string}>} segments
 * @param {object} [options] maxUnits, minDur, maxDur
 * @returns {Array<{start:number,end:number,text:string}>}
 */
function normalizeCues(segments, options) {
  const o = options || {};
  const list = (Array.isArray(segments) ? segments : [])
    .map((s) => ({
      start: Math.max(0, Number(s && s.start) || 0),
      end: Math.max(0, Number(s && s.end) || 0),
      text: String((s && s.text) || '').replace(/\s+/g, ' ').trim(),
    }))
    .filter((s) => s.text && s.end > s.start)
    .sort((a, b) => a.start - b.start);

  // ① 先修重叠：上一段的尾巴不能压到下一段的头
  for (let i = 0; i + 1 < list.length; i += 1) {
    const next = list[i + 1];
    if (list[i].end > next.start) {
      const shrunk = next.start;
      list[i].end = shrunk > list[i].start ? shrunk : list[i].start + 0.2;
      if (list[i].end > next.end) list[i].end = next.end;
    }
  }

  // ② 切长句 / 长时长：按字数比例把时间分给切出来的每一块
  const maxUnits = Number(o.maxUnits) > 0 ? Number(o.maxUnits) : LIMITS.maxLineUnits * LIMITS.maxLines;
  const maxDur = Number(o.maxDur) > 0 ? Number(o.maxDur) : LIMITS.maxDur;
  const out = [];
  for (const cue of list) {
    const dur = cue.end - cue.start;
    const parts = chunkText(cue.text, maxUnits, Math.ceil(dur / maxDur));
    if (parts.length <= 1) {
      out.push(cue);
      continue;
    }
    const pieces = parts;
    const totalUnits = pieces.reduce((sum, p) => sum + Math.max(1, visualLength(p)), 0);
    let cursor = cue.start;
    for (let i = 0; i < pieces.length; i += 1) {
      const share = Math.max(1, visualLength(pieces[i])) / totalUnits;
      const isLast = i === pieces.length - 1;
      const end = isLast ? cue.end : cursor + dur * share;
      out.push({ start: cursor, end: Math.max(cursor + 0.2, end), text: pieces[i] });
      cursor = end;
    }
  }

  // ③ 保底时长：太短的字幕人来不及读（但别把下一条压没了）
  const minDur = Number(o.minDur) > 0 ? Number(o.minDur) : LIMITS.minDur;
  for (let i = 0; i < out.length; i += 1) {
    const cue = out[i];
    if (cue.end - cue.start >= minDur) continue;
    const limit = i + 1 < out.length ? out[i + 1].start : Number.POSITIVE_INFINITY;
    cue.end = Math.min(cue.start + minDur, Number.isFinite(limit) ? limit : cue.start + minDur);
  }
  return out.filter((c) => c.text && c.end > c.start);
}

function cueText(text, options) {
  const o = options || {};
  const maxLines = Number(o.maxLines) > 0 ? Number(o.maxLines) : LIMITS.maxLines;
  const lines = wrapLines(text, o.maxUnits);
  if (lines.length <= maxLines) return lines;
  // 超过 maxLines：多的那部分挤进最后一行（宁可长一行，也别丢字）
  const head = lines.slice(0, maxLines - 1);
  head.push(lines.slice(maxLines - 1).join(' '));
  return head;
}

/** 生成 .srt */
function toSrt(segments, options) {
  const o = options || {};
  const cues = normalizeCues(segments, o);
  if (!cues.length) return '';
  return cues
    .map((cue, i) => {
      const lines = cueText(cue.text, o);
      return `${i + 1}\n${srtTime(cue.start)} --> ${srtTime(cue.end)}\n${lines.join('\n')}\n`;
    })
    .join('\n');
}

/** 生成 .vtt */
function toVtt(segments, options) {
  const o = options || {};
  const cues = normalizeCues(segments, o);
  if (!cues.length) return '';
  const body = cues
    .map((cue) => {
      const lines = cueText(cue.text, o);
      return `${vttTime(cue.start)} --> ${vttTime(cue.end)}\n${lines.join('\n')}\n`;
    })
    .join('\n');
  return `WEBVTT\n\n${body}`;
}

/**
 * 没有 segments 时的兜底：把正文切成句子，时间平均分。
 *
 * **这不是真时间戳** —— 返回的 guessed 会是 true，调用方必须把它说出来。
 * 什么时候会走到这里：模型是 gpt-4o-transcribe / gpt-4o-mini-transcribe（不给 segments），
 * 或者这条留档是离线演示引擎生成的。
 */
function fromText(text, durationSec, options) {
  const o = options || {};
  const source = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  if (!source) return [];
  const maxDur = Number(o.maxDur) > 0 ? Number(o.maxDur) : LIMITS.maxDur;
  const seconds = Number(durationSec) > 0 ? Number(durationSec) : 0;
  const pieces = chunkText(
    source,
    Number(o.maxUnits) > 0 ? Number(o.maxUnits) : LIMITS.maxLineUnits * LIMITS.maxLines,
    // 时长太长的时候，就算字不多也要切开 —— 一句字幕挂 12 秒没人看得下去
    seconds ? Math.ceil(seconds / maxDur) : 1
  );
  const total = seconds > 0 ? seconds : pieces.length * LIMITS.guessCueSec;
  const totalUnits = pieces.reduce((sum, p) => sum + Math.max(1, visualLength(p)), 0);
  const cues = [];
  let cursor = 0;
  for (let i = 0; i < pieces.length; i += 1) {
    const share = Math.max(1, visualLength(pieces[i])) / totalUnits;
    const isLast = i === pieces.length - 1;
    const end = isLast ? total : cursor + total * share;
    cues.push({ start: cursor, end: Math.max(cursor + 0.2, end), text: pieces[i] });
    cursor = end;
  }
  return cues;
}

/**
 * 统一入口：有真时间戳就用真的，没有就估，并如实说明。
 *
 * @param {object} options segments, text, durationSec, format('srt'|'vtt')
 * @returns {{format:string, ext:string, mime:string, body:string, cues:number, guessed:boolean, note:string}}
 */
function build(options) {
  const o = options || {};
  const format = o.format === 'vtt' ? 'vtt' : 'srt';
  const mime = format === 'vtt' ? 'text/vtt; charset=utf-8' : 'application/x-subrip; charset=utf-8';
  const real = normalizeCues(o.segments, o);
  let cues = real;
  let guessed = false;
  let note = '';
  if (!real.length) {
    cues = fromText(o.text, o.durationSec, o);
    guessed = true;
    note = cues.length
      ? '这条记录没有时间戳（只有 whisper-1 会返回），时间轴是按字数平均估的 —— 能看，但别拿它对帧'
      : '没有可做成字幕的内容';
  }
  const body = format === 'vtt' ? toVtt(cues, o) : toSrt(cues, o);
  return { format, ext: format, mime, body, cues: cues.length, guessed, note };
}

module.exports = {
  LIMITS,
  visualLength,
  srtTime,
  vttTime,
  wrapLines,
  chunkText,
  normalizeCues,
  cueText,
  toSrt,
  toVtt,
  fromText,
  build,
};
