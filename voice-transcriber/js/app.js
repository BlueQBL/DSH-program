/*!
 * 拾音 · 语音转写台 —— 页面装配（js/app.js）
 *
 * 整个页面的状态机只有一条线：
 *
 *   待机 ──按录音键──> 录音中 ──按停止──> 转写中 ──成功──> 有稿子（可编辑、已自动存进留档）
 *     ↑                    │                  │失败
 *     └────丢弃 / 开新的────┴──────错误（可重试，不用重录）
 *
 * 两个和别处不一样的取舍，写在最前面免得后来人当成 bug：
 *
 *   1. **转写完不等用户点保存，直接写进留档。** 好不容易录的、好不容易转出来的，
 *      绝不能因为「忘了点保存」而丢。之后编辑就是对同一条记录 PATCH，
 *      浏览器这边输入停顿 0.9 秒就自动存一次（界面上会亮「已保存」）。
 *   2. **失败之后录音还留着。** 上一次的音频 blob 存在内存里，转写失败不用重录，
 *      点「重试转写」再发一遍就是了 —— 这个网关的 500 是间歇性的，
 *      重试是个日常动作，不是异常。
 *
 * ── 转写之后还有四件事 ────────────────────────────────────────
 *
 *   边说边识别（录音时每两秒发一小段去转写，字滚在录音台上）
 *   翻译（识别完自动翻 / 也能按语言重翻）
 *   关键词（对话模型抽）
 *   说话人（按音高 + 停顿推，**不是**声纹）/ 字幕（真时间戳拼 SRT / VTT）
 *
 * 这四件事有一条共同的规矩：**它们都不是「不做就转不了」的东西**。
 * 所以每一个都自己带 ok / 失败原因，任何一个挂了，稿子和留档照常能用。
 * 界面上写「没做成」的那句话必须具体到原因 —— 别让用户对着一个
 * 灰掉的按钮猜是没配 Key、没选语言、还是模型不支持。
 */
import { api } from './api.js';
import {
  checkSupport,
  createRecorder,
  prepareAudio,
  formatTime,
  formatBytes,
  wavFromPcm,
  rmsOf,
  PCM_RATE,
  MAX_SECONDS,
} from './recorder.js';

const $ = (id) => document.getElementById(id);
const STORE_KEY = { lang: 'vt.lang', model: 'vt.model', stream: 'vt.stream', autoTranslate: 'vt.autoTranslate', translateTo: 'vt.translateTo' };

const el = {};
const state = {
  phase: 'idle', // idle | starting | recording | transcribing | done | error
  rawBlob: null, // 刚录下 / 刚选进来的原始音频
  rawMime: '',
  blob: null, // 准备发出去的那份（可能是转好的 WAV）
  filename: 'recording.wav',
  mime: '',
  kind: 'wav',
  durationMs: 0,
  source: 'mic',
  recordId: '',
  dirty: false,
  live: false,
  models: [],
  model: '',
  language: '',
  levels: [],
  tickHandle: 0,
  saveTimer: 0,
  searchTimer: 0,
  pollHandle: 0,
  historyOpen: false,
  support: { ok: true, reason: '' },
  // ── 转写之后长出来的那几样（和留档里的字段一一对应） ──
  segments: [], // 分句 + 时间戳（只有 whisper 系给）
  speakers: null, // 说话人推定结果
  speakerNames: {}, // 用户改的名字
  keywords: [], // [{word, weight}]
  keywordsNote: '',
  keywordsTone: '',
  translateNote: '',
  translateTone: '',
  translation: null, // {text, to, toName, model, sourceChars, at}
  sourceLanguage: '', // 稿子本身是什么语言（翻译时的「从」）
  editorChars: 0,
  tab: 'text',
  // ── 边说边识别 ──
  streamOn: false,
  stream: null, // 这一次录音的分段队列（见 startStreaming）
  liveText: '',
  autoTranslate: true,
  translateTo: 'en',
  targets: [], // 可选的翻译目标语言
};

/* ── 小工具 ─────────────────────────────────────────────── */
let toastTimer = 0;
function toast(message, tone = '', ms = 2600) {
  const node = el.toast;
  node.textContent = message;
  node.dataset.tone = tone;
  node.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    node.hidden = true;
  }, ms);
}

function notice(message, tone = '') {
  el.recHint.textContent = message || '';
  el.recHint.dataset.tone = tone;
}

function noticeMain(message, tone = '') {
  el.notice.textContent = message || '';
  el.notice.dataset.tone = tone;
}

function whenText(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (sameDay) return `今天 ${hh}:${mm}`;
  return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
}

function charsOf(text) {
  return String(text || '').replace(/\s/g, '').length;
}

/* ── 波形：磁带窗里的那根线 ─────────────────────────────────
 *
 * 它不是装饰：录的时候每帧拿一次麦克风音量，画成一根会跳的线 ——
 * 用户据此确认「麦克风真的在听见我」。所以它必须**真的**跟着声音动，
 * 不能拿随机数糊一份。
 */
const WAVE = { bars: 96, min: 2, max: 46 };

function fitCanvas() {
  const canvas = el.wave;
  const rect = canvas.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.max(1, Math.round(rect.width * dpr));
  const h = Math.max(1, Math.round(rect.height * dpr));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  return { ctx: canvas.getContext('2d'), w, h, dpr };
}

function drawWave() {
  const { ctx, w, h } = fitCanvas();
  ctx.clearRect(0, 0, w, h);
  const levels = state.levels;
  const recording = state.phase === 'recording';
  const mid = h / 2;
  const step = w / WAVE.bars;
  const barW = Math.max(1, step * 0.36);

  // 底噪线：待机时也要有东西，不然窗里是空的，看着像坏了
  ctx.fillStyle = recording ? '#e0684a' : '#3a4a55';
  for (let i = 0; i < WAVE.bars; i += 1) {
    const level = levels[i] || 0;
    const amp = recording ? WAVE.min + level * (WAVE.max - WAVE.min) : WAVE.min;
    const x = i * step + (step - barW) / 2;
    const barH = Math.max(1, (amp / 100) * h * 0.86);
    ctx.fillRect(x, mid - barH / 2, barW, barH);
  }
}

let rafDraw = 0;
function scheduleDraw() {
  if (rafDraw) return;
  rafDraw = requestAnimationFrame(() => {
    rafDraw = 0;
    drawWave();
  });
}

function pushLevel(level) {
  // 取一小段窗口的平均，避免一卷一卷地跳
  const avg = state.levels.length ? (state.levels[state.levels.length - 1] * 0.55 + level * 0.45) : level;
  state.levels.push(avg);
  while (state.levels.length > WAVE.bars) state.levels.shift();
  scheduleDraw();
}

/* ── 录音器 ─────────────────────────────────────────────── */
const recorder = createRecorder({
  onLevel: (level) => {
    if (state.phase === 'recording') pushLevel(level);
  },
  onError: (message) => {
    stopTicker();
    setPhase('error');
    notice(message, 'error');
    toast(message, 'error', 5200);
  },
  onAutoStop: async () => {
    toast(`录到 ${Math.round(MAX_SECONDS / 60)} 分钟上限了，自动停下开始转写`, '', 3600);
    await stopRecording();
  },
});

/* ── 边说边识别 ───────────────────────────────────────────────
 *
 * 这个网关**没有流式接口**（没有 websocket、没有 realtime，只有一次性 POST），
 * 所以「边说边出字」只能这么做：录音的时候一边攒没压缩过的采样，
 * 一边每两秒左右把「刚说的那一段」切出来包成 WAV 发去转写，把字滚到录音台上。
 *
 * 三条和「别把预览当定稿」有关的规矩：
 *
 *   1. **预览不是最终稿。** 切块的音频没有上下文，开头几个字经常丢，句子也会断在
 *      半截。所以停下来之后**仍然用整段音频重转一次**，那一份才进稿子、进留档。
 *      代价是这段音频被转了两遍（大约多花一份钱）—— 换来的是「说到一半就能看见
 *      自己说了什么」和「最终稿和没有这个功能时一样准」。值。
 *   2. **分块只试一次，失败了就当没发生。** 这个网关的 500 是间歇性的，正常转写
 *      我们会退避重试 4 次（最多多等 5.5 秒）。预览不行 —— 一重试队列就堵了。
 *      掉了的块最终稿会补回来，所以失败只是少显示一句，不是错。
 *   3. **全是静音的块直接扔掉，不发。** 用户在想事情的那几秒不该花钱，
 *      更不该让 whisper 对着静音编出一句「谢谢观看」来（它真会）。
 */
const STREAM = {
  tickMs: 700, // 多久看一次「够不够发一段」
  minMs: 1600, // 攒够这么久才发（太短没有上下文，准头太差）
  maxMs: 5200, // 全是静音攒到这么久就整段丢掉
  minRms: 0.006, // 低于这个当「这会儿没人说话」
  promptChars: 200, // 把上一段的尾巴喂回去当上下文（流式 ASR 的老办法）
};

/** 把上一段实时文字的尾巴当 prompt：让下一块知道前文说到哪了 */
function liveTail() {
  const text = state.liveText || '';
  if (!text) return '';
  return text.length > STREAM.promptChars ? text.slice(-STREAM.promptChars) : text;
}

function appendLive(text) {
  const piece = String(text || '').trim();
  if (!piece) return;
  const needsSpace = /[A-Za-z0-9.,;:!?]$/.test(state.liveText) && /^[A-Za-z0-9]/.test(piece);
  state.liveText = `${state.liveText}${state.liveText && needsSpace ? ' ' : ''}${piece}`;
  el.liveText.textContent = state.liveText;
}

function startStreaming() {
  stopStreaming();
  if (!state.streamOn) return;
  const st = { busy: false, lastSent: 0, chunks: 0, failed: 0, dropped: 0 };
  state.stream = st;
  state.liveText = '';
  el.liveText.textContent = '';
  el.livebar.hidden = false;
  el.livebar.dataset.tone = 'listening';
  el.livebarTag.textContent = '实时';
  st.timer = setInterval(() => {
    streamTick(st);
  }, STREAM.tickMs);
}

function stopStreaming() {
  const st = state.stream;
  if (st && st.timer) clearInterval(st.timer);
  state.stream = null;
}

/** 把「还没发出去的那段」发掉；返回有没有真的发 */
async function streamTick(st) {
  if (!st || st !== state.stream || st.busy || state.phase !== 'recording') return;
  if (!recorder.hasPcm) return;
  const totalSec = recorder.pcmSeconds;
  const pendingMs = (totalSec - st.lastSent) * 1000;
  if (pendingMs < STREAM.minMs) return;

  const from = Math.round(st.lastSent * PCM_RATE);
  const to = Math.round(totalSec * PCM_RATE);
  const slice = recorder.pcmRange(from, to);
  if (!slice.length) return;

  if (rmsOf(slice) < STREAM.minRms) {
    // 这一段没人在说话。攒一会儿就可以整段扔掉，省一次请求
    if (pendingMs >= STREAM.maxMs) {
      st.lastSent = totalSec;
      st.dropped += 1;
    }
    return;
  }

  st.busy = true;
  st.lastSent = totalSec;
  const session = st;
  try {
    const out = await api.transcribe({
      blob: wavFromPcm(slice, PCM_RATE),
      filename: 'chunk.wav',
      model: state.model,
      language: state.language,
      prompt: liveTail(),
      stream: true,
    });
    // 换了一轮录音之后，这一段迟到的结果不能滚进新的那轮去
    if (state.stream === session) {
      appendLive(out.text);
      session.chunks += 1;
    }
  } catch {
    // 预览失败不吵人：掉了的那句最终稿会补回来（见文件头第 2 条）
    session.failed += 1;
  } finally {
    session.busy = false;
  }
}

/* ── 状态机 ─────────────────────────────────────────────── */
function setPhase(phase) {
  state.phase = phase;
  el.tape.dataset.phase = phase;
  const key = el.recKey;
  const label = el.recLabel;
  const stateText = el.recState;

  if (phase === 'recording') {
    key.dataset.mode = 'recording';
    key.disabled = false;
    label.textContent = '停止录音';
    stateText.textContent = 'REC';
  } else if (phase === 'transcribing') {
    key.dataset.mode = 'transcribing';
    key.disabled = true;
    label.textContent = '正在转写…';
    stateText.textContent = 'TRANSCRIBING';
  } else if (phase === 'starting') {
    key.dataset.mode = 'idle';
    key.disabled = true;
    label.textContent = '正在开麦克风…';
    stateText.textContent = 'ARMING';
  } else if (phase === 'error') {
    key.dataset.mode = 'idle';
    key.disabled = !state.support.ok;
    label.textContent = '按下录音';
    stateText.textContent = 'ERROR';
  } else {
    key.dataset.mode = 'idle';
    key.disabled = !state.support.ok;
    label.textContent = '按下录音';
    stateText.textContent = 'STANDBY';
  }
  el.discardAudio.hidden = !(state.blob && (phase === 'done' || phase === 'error'));
  el.retryTranscribe.hidden = !(state.blob && phase === 'error');

  // 同一个位置，按状态说真话（这条规矩是被一个真困惑逼出来的）：
  //   · 转写没成功 → 留档里本来就没有它，这个键只是把手里这段音频扔掉 → 「丢弃这段录音」
  //   · 转写已经落档 → 它真的在留档里躺着，这时按下去应该删得掉那条 → 「删掉这条」
  // 以前两种情况都叫「丢弃这段录音」，可它只清了内存 —— 于是用户点完发现留档里还在，
  // 会问「既然丢弃了为啥还在留档里」。按钮的名字 = 点下去真的发生的事，别骗人。
  const canDelete = phase === 'done' && Boolean(state.recordId);
  el.discardAudio.textContent = canDelete ? '删掉这条' : '丢弃这段录音';
  el.discardAudio.title = canDelete
    ? '把这一条从留档里删掉：记录、磁盘上的录音、右边改过的文字一起清（删了找不回来）'
    : '只清空录音台 —— 转写没成功，留档里本来也没有它';
  scheduleDraw();
}

/**
 * 把录音台恢复到干净状态：计时归零、波形清空、手上那段音频丢掉、状态回待机。
 *
 * 「丢弃这段录音」和「开一条新的」共用这一个函数。
 * 为什么抽出来：这两件事都要「把录音台清干净」，而各写一遍的后果已经出现过一次 ——
 * 「开一条新的」只清了稿子那一侧，忘了计时器和波形，于是点了之后录音台还挂着上一次的
 * 时间和波形，看着像没生效。一个入口一种清法，迟早会漏。
 *
 * 只管**音频这一侧**（对应磁带窗和「这段录音」那一格）。
 * 稿子（编辑器）、「谁转的」「写进留档」是另一侧，由调用方决定动不动 ——
 * 它们跟着的是编辑器里那段文字，不是刚录的音频。
 */
function resetDesk() {
  stopTicker();
  stopStreaming();
  hideLivebar();
  state.levels = [];
  state.durationMs = 0;
  state.blob = null;
  state.rawBlob = null;
  state.rawMime = '';
  state.mime = '';
  state.kind = 'wav';
  state.filename = 'recording.wav';
  el.timer.textContent = formatTime(0);
  el.factAudio.textContent = '还没有录音';
  // blob 已经清掉了，setPhase 里那两行（丢弃 / 重试要不要显示）才会算出「不显示」
  setPhase('idle');
  scheduleDraw();
}

function startTicker() {
  stopTicker();
  state.tickHandle = setInterval(() => {
    el.timer.textContent = formatTime(recorder.elapsedMs);
  }, 200);
  el.timer.textContent = formatTime(0);
}

function stopTicker() {
  if (state.tickHandle) clearInterval(state.tickHandle);
  state.tickHandle = 0;
}

/**
 * 把稿子那一侧恢复成空的：解绑记录、清空编辑器、恢复角标与按钮。
 *
 * 「开一条新的」和「删掉这条」共用 —— 两条路都必须把 recordId 解绑。
 * 这条不是洁癖：如果删掉留档却把稿子留着，用户接着改一个字，自动保存就会走
 * 「PATCH 404 → 重新建一条」的兜底，把刚删掉的那条又原样存回来（见 saveDraft）。
 * 那是最诡异的一种 bug：你明明删了，改个字它自己回来了。
 */
function resetDraft() {
  state.recordId = '';
  state.originalText = undefined;
  state.dirty = false;
  // 转写之后长出来的那几样也要跟着清 —— 否则上一段的译文 / 关键词 / 说话人会
  // 挂在新录的空白稿子上，看着像「这段的翻译」，其实对的是上一段
  state.segments = [];
  state.speakers = null;
  state.speakerNames = {};
  state.keywords = [];
  state.translation = null;
  state.keywordsNote = '';
  state.keywordsTone = '';
  state.translateNote = '';
  state.translateTone = '';
  state.sourceLanguage = '';
  el.editor.value = '';
  el.draftBadge.hidden = true;
  el.savedState.textContent = '';
  el.factModel.textContent = '—';
  el.factSaved.textContent = '—';
  updateCharCount();
  // 「开一条新的」由 updateDraftButtons 统一管（稿子空了它就自己藏起来）——
  // 这里不要再单独设一次，两处各管一半就会再次出现「某个状态下按钮不见了」
  updateDraftButtons();
  renderAllPanes();
  switchTab('text');
}

/**
 * 删掉当前这一条（留档记录 + 磁盘上的录音 + 右边的稿子）。
 *
 * 只有确定会永久丢东西时才问一句（这是第 3 条规矩：会丢东西的才问）。
 * 转写失败那条路不进这里 —— 那种情况留档里本来什么都没有，没什么可删的。
 */
async function deleteCurrentRecord() {
  const id = state.recordId;
  if (!id) return;
  const touched = state.dirty || hasTextDiff();
  const ask = touched
    ? '删掉这一条？\n\n留档里的记录、磁盘上的录音、右边改过的文字，一起没。\n删了就找不回来。'
    : '删掉这一条？\n\n留档里的记录和磁盘上的录音都会删掉。\n删了就找不回来。';
  if (!confirm(ask)) return;

  el.discardAudio.disabled = true;
  try {
    await api.deleteHistory(id);
  } catch (err) {
    // 已经被别处删掉了（比如在留档抽屉里删过）：这不是失败，接着把本地清干净就行
    if (err.status !== 404) {
      el.discardAudio.disabled = false;
      notice(`没删掉：${err.message}`, 'error');
      toast('没删掉 —— 看上面那句话', 'error', 4200);
      return;
    }
  }
  resetDraft();
  resetDesk();
  el.discardAudio.disabled = false;
  notice('这一条删掉了：留档里的记录和磁盘上的录音都清了。', '');
  noticeMain('');
  toast('已删掉这条');
  refreshHistoryCount();
  if (state.historyOpen) loadHistory();
  el.recKey.focus();
}

async function startRecording() {
  if (!state.support.ok) {
    notice(state.support.reason, 'error');
    return;
  }
  state.levels = [];
  // 先把「要不要边说边识别」告诉录音器 —— 它要在拿到麦克风那一刻就决定挂不挂那一路采样
  recorder.setStreaming(state.streamOn && state.live);
  setPhase('starting');
  notice('正在开麦克风……浏览器会在地址栏附近问你要权限，点「允许」。');
  const ok = await recorder.start();
  if (!ok) {
    setPhase('error');
    return;
  }
  setPhase('recording');
  startTicker();
  startStreaming();
  el.factAudio.textContent = '正在录…';
  notice(
    state.streamOn && state.live
      ? '正在录音，边说边出字（预览）。说完按一次那颗键停止，停下会用整段音频再转一遍得到最终稿。'
      : '正在录音。说完再按一次那颗键停止 —— 停下来的那一刻就开始转写。',
    ''
  );
}

async function stopRecording() {
  if (state.phase !== 'recording') return;
  stopTicker();
  // 先停掉实时预览（它的分段请求可能还有一段在飞，结果会被丢掉，无所谓）
  const live = state.stream;
  stopStreaming();
  const out = await recorder.stop();
  if (!out || !out.blob.size) {
    el.livebar.hidden = true;
    setPhase('error');
    notice('这一段没录到声音（0 字节）。检查麦克风是不是静音了，再试一次。', 'error');
    return;
  }
  el.timer.textContent = formatTime(out.durationMs);
  state.durationMs = out.durationMs;
  state.source = 'mic';
  state.rawBlob = out.blob;
  state.rawMime = out.mime || out.blob.type || 'audio/webm';
  const streamNote = live && (live.chunks || live.failed)
    ? `实时预览出了 ${live.chunks} 段${live.failed ? `（${live.failed} 段没成）` : ''}，现在用整段音频生成最终稿`
    : '';
  await prepareAndTranscribe(streamNote);
}

/**
 * 上传前的准备：该转 WAV 的转 WAV，然后发出去。
 *
 * 为什么这一步是必须的，而不是「失败了再兜底」：Chrome / Edge / Firefox 的录音是
 * webm/opus，而这个网关对 webm 是 0/6 全挂（见 js/recorder.js 里 UPLOAD_FORMAT 的说明）。
 * 所以转换放在**发请求之前**，不能让每个 Chrome 用户都先失败一次再重试。
 */
async function prepareAndTranscribe(streamNote = '') {
  if (!state.rawBlob) return;
  setPhase('transcribing');
  notice('正在把录音转成 16kHz WAV……');
  noticeMain('');

  // 实时预览那一条先别藏：让它挂着，用户知道「刚才听到的字还在，只是要出定稿了」
  if (!el.livebar.hidden) {
    el.livebarTag.textContent = '定稿中';
    el.livebar.dataset.tone = 'final';
    el.liveText.dataset.tone = 'final';
  }
  if (streamNote) noticeMain(streamNote + '……', '');

  const prepared = await prepareAudio(state.rawBlob);
  state.blob = prepared.blob;
  state.mime = prepared.mime;
  state.filename = prepared.filename;
  state.kind = prepared.kind;
  if (prepared.note) {
    noticeMain(prepared.note, 'warn');
  } else if (prepared.converted) {
    noticeMain(`浏览器录的是 ${state.rawMime.split(';')[0]}，这个网关不认 webm —— 已在本地转成 WAV（${formatBytes(prepared.blob.size)}）。`, '');
  }
  await runTranscribe();
}

/* ── 转写 ───────────────────────────────────────────────── */
async function runTranscribe() {
  if (!state.blob) return;
  setPhase('transcribing');
  notice('正在转写……这一步最慢，通常几秒；上游不稳的时候会自动重试几次。');
  try {
    const result = await api.transcribe({
      blob: state.blob,
      filename: state.filename,
      model: state.model,
      language: state.language,
      durationSec: Math.round(state.durationMs / 1000),
      source: state.source,
    });
    await applyTranscript(result);
  } catch (err) {
    handleTranscribeError(err);
  }
}

/**
 * 转写失败：把话说清楚，并且让用户不用重录。
 *
 * `retryable` 是服务端给的：true 表示这是上游抽风（那句间歇性的 500），
 * 音频还在内存里，点「重试转写」再发一次就行；false 表示是配置 / 模型 / 参数的问题，
 * 重试没用，得换模型或改配置。
 */
function handleTranscribeError(err) {
  const payload = err.payload || {};
  const retryable = Boolean(payload.retryable);
  setPhase('error');
  notice(err.message || '转写失败', 'error');
  if (retryable) {
    noticeMain('这段录音还在，点下面「重试转写」再发一次就行 —— 不用重录。', 'warn');
  } else if (payload.hint) {
    noticeMain(payload.hint, 'warn');
  } else {
    noticeMain('');
  }
}

/** 转写成功：把文字放进稿子，并且已经变成留档里的一条 */
async function applyTranscript(result) {
  const record = result.record || {};
  state.recordId = record.id || '';
  // 原稿：用来判断「改过没有」。留档里也存着这一份（record.originalText）
  state.originalText = result.text || '';
  state.langName = result.languageName || '';
  state.offline = Boolean(result.offline);
  state.dirty = false;
  el.editor.value = result.text || '';
  el.editor.disabled = false;
  el.draftBadge.hidden = true;
  updateCharCount();
  updateDraftButtons();

  // 转写一起带回来的那几样（服务端已经写进留档了，这里只是摆到界面上）
  state.segments = record.segments || result.segments || [];
  state.speakers = record.speakers || result.speakers || null;
  state.keywords = record.keywords || [];
  state.translation = record.translation || null;
  state.speakerNames = record.speakerNames || {};
  state.sourceLanguage = record.detectedLanguage || result.detectedLanguage || record.language || result.language || '';
  state.keywordsNote = '';
  state.keywordsTone = '';
  state.translateNote = '';
  state.translateTone = '';
  hideLivebar();
  renderAllPanes();

  el.factAudio.textContent = `${(state.kind || 'wav').toUpperCase()} · ${formatTime(state.durationMs)} · ${formatBytes(
    state.blob ? state.blob.size : 0
  )}`;
  el.factModel.textContent = result.offline ? '离线演示引擎（不是真识别）' : result.model || state.model || '—';
  el.factSaved.textContent = result.record ? whenText(result.record.createdAt) : '没存上';

  setPhase('done');
  el.savedState.textContent = result.record ? '已自动存进留档' : '';
  el.savedState.dataset.tone = result.record ? '' : 'warn';

  if (result.offline) {
    notice(result.note || '离线演示：没有接入模型，这段文字不是你的语音内容。', 'warn');
    noticeMain('配好 API Key 重启服务之后，这里就是真正的转写结果。', 'warn');
  } else {
    const langName = result.languageName || '自动检测';
    notice(`转写完成：${langName} · ${charsOf(result.text)} 字`, 'ok');
    if (result.note) noticeMain(result.note, 'warn');
    else noticeMain('');
  }

  if (state.phase === 'done') {
    try {
      el.editor.focus({ preventScroll: true });
    } catch {
      /* 有些环境不支持 focus 选项 */
    }
  }
  refreshHistoryCount();
  if (state.historyOpen) loadHistory();

  // 识别完自动翻译：用户开着这个开关就接着做（不去动 page 上的稿子，只换页签）
  if (state.autoTranslate && state.translateTo && state.live && !state.offline && state.recordId) {
    await runTranslate({ auto: true });
  }
}

function hideLivebar() {
  el.livebar.hidden = true;
  el.livebar.dataset.tone = '';
  el.liveText.dataset.tone = '';
  el.liveText.textContent = '';
  state.liveText = '';
}

/* ── 页签：转写稿 / 译文 / 关键词 / 说话人 / 字幕 ──────────────── */
function switchTab(name) {
  const panes = ['text', 'translation', 'keywords', 'speakers', 'subtitle'];
  const target = panes.includes(name) ? name : 'text';
  state.tab = target;
  for (const tab of el.tabs) {
    const on = tab.dataset.tab === target;
    tab.setAttribute('aria-selected', on ? 'true' : 'false');
    tab.tabIndex = on ? 0 : -1;
    const pane = $(`pane-${tab.dataset.tab}`);
    if (pane) pane.hidden = !on;
  }
}

/** 五个页签的角标一起刷新（有内容的才亮，没内容的不占地方） */
function refreshTabBadges() {
  const set = (id, text) => {
    const node = $(id);
    if (!node) return;
    node.hidden = !text;
    node.textContent = text || '';
  };
  set('tab-text-badge', state.editorChars ? `${state.editorChars}` : '');
  set('tab-translation-badge', state.translation ? state.translation.toName || state.translation.to : '');
  set('tab-keywords-badge', state.keywords.length ? `${state.keywords.length}` : '');
  set('tab-speakers-badge', state.speakers && state.speakers.speakers ? `${state.speakers.speakers.length} 人` : '');
  set('tab-subtitle-badge', state.segments.length ? `${state.segments.length} 条` : '');
}

/** 把所有面板按当前数据重画一遍（换稿子 / 载入留档 / 改完之后都走这里） */
function renderAllPanes() {
  state.editorChars = charsOf(el.editor.value);
  renderTranslation();
  renderKeywords();
  renderSpeakers();
  renderSubtitle();
  refreshTabBadges();
}

/* ── 译文 ─────────────────────────────────────────────────── */
function renderTranslation() {
  const t = state.translation;
  el.translationText.value = t ? t.text : '';
  el.translationCount.textContent = `${charsOf(el.translationText.value)} 字`;
  const has = Boolean(el.translationText.value.trim());
  el.translationCopy.disabled = !has;
  el.translationDownload.disabled = !has;
  el.translateRun.disabled = !charsOf(el.editor.value) || !state.live;
  el.translateRun.textContent = has ? '重新翻译' : '翻译';

  // 「这条译文是拿哪一版稿子翻的」——稿子后来改长了，译文就对不上了，得说出来
  const stale = Boolean(t && t.sourceChars && Math.abs(el.editor.value.length - t.sourceChars) > Math.max(12, t.sourceChars * 0.08));
  if (!state.live) {
    el.translationNote.textContent = '没接入模型：翻译要用对话模型（配好 Key 重启服务就行）。';
    el.translationNote.dataset.tone = 'warn';
  } else if (!has) {
    el.translationNote.textContent = el.editor.value.trim()
      ? '还没有译文。选好目标语言，按「翻译」（或者在录音台上把「自动翻译」打开，以后识别完自动翻）。'
      : '';
    el.translationNote.dataset.tone = '';
  } else if (stale) {
    el.translationNote.textContent = '稿子后来又改过，这份译文可能对不上 —— 按「重新翻译」再翻一次。';
    el.translationNote.dataset.tone = 'warn';
  } else {
    el.translationNote.textContent = `译成${t.toName || t.to}${t.model ? ` · 用 ${t.model}` : ''}${t.at ? ` · ${whenText(t.at)}` : ''}`;
    el.translationNote.dataset.tone = '';
  }
  // 上一次调用失败留下的那句话：它比上面那些「常态说明」更要紧，盖上去
  if (state.translateNote) {
    el.translationNote.textContent = state.translateNote;
    el.translationNote.dataset.tone = state.translateTone || 'error';
  }
  el.translationState.textContent = has ? (t && t.at ? `${whenText(t.at)} 翻的` : '') : '';
}

/** 调一次翻译（自动 / 手动都走这里） */
async function runTranslate({ auto = false } = {}) {
  const text = el.editor.value;
  // 注意这里是 state.translateTo（语言代码），不是 el.translateTo（那个下拉框本身）
  const to = state.translateTo;
  if (!text.trim() || !to) return;
  if (!state.live) return;
  const button = el.translateRun;
  const before = button.textContent;
  button.disabled = true;
  button.textContent = '正在翻译…';
  el.translationNote.textContent = '正在翻译……这一步要等对话模型，几秒到十几秒。';
  el.translationNote.dataset.tone = '';
  try {
    const out = await api.enrich({ text, want: ['translate'], to, from: state.sourceLanguage, recordId: state.recordId });
    applyEnrich(out);
    if (out.translate && out.translate.ok) {
      // 不抢用户当前看的页签：译文好了就在页签角标上写「英语」+ 一句吐司。
      // 自动翻译尤其不能抢 —— 用户正盯着转写稿核对字呢，被换走会以为稿子没了。
      toast(out.translate.same ? (out.translate.note || '原稿就是这种语言，没翻') : '译文好了', '');
    } else {
      state.translateNote = (out.translate && out.translate.message) || '翻译没成';
      state.translateTone = 'error';
      toast('翻译没成 —— 看译文页签里那句话', 'error', 4200);
    }
  } catch (err) {
    state.translateNote = `翻译失败：${err.message}`;
    state.translateTone = 'error';
    toast(err.message, 'error', 4200);
  } finally {
    button.textContent = before;
    renderTranslation();
  }
}

/* ── 关键词 ───────────────────────────────────────────────── */
function renderKeywords() {
  const box = el.keywordList;
  box.innerHTML = '';
  const items = Array.isArray(state.keywords) ? state.keywords : [];
  if (!items.length) {
    const p = document.createElement('p');
    p.className = 'cue__note';
    p.textContent = state.live
      ? '还没有关键词。转完稿子按「提取关键词」，对话模型会把最重要的词挑出来。'
      : '没接入模型：关键词提取要用对话模型（配好 Key 重启服务就行）。';
    box.appendChild(p);
  } else {
    for (const item of items) {
      const chip = document.createElement('span');
      chip.className = 'chip';
      chip.dataset.weight = item.weight >= 8 ? 'high' : item.weight >= 5 ? 'mid' : 'low';
      const word = document.createElement('span');
      word.textContent = item.word;
      const weight = document.createElement('span');
      weight.className = 'chip__weight';
      weight.textContent = String(item.weight);
      weight.title = `重要程度 ${item.weight} / 10（越高的越要紧）`;
      chip.appendChild(word);
      chip.appendChild(weight);
      box.appendChild(chip);
    }
  }
  el.keywordsCopy.disabled = !items.length;
  el.keywordsRun.disabled = !charsOf(el.editor.value) || !state.live;
  if (state.keywordsNote) {
    el.keywordsNote.textContent = state.keywordsNote;
    el.keywordsNote.dataset.tone = state.keywordsTone || '';
  }
}

async function runKeywords() {
  const text = el.editor.value;
  if (!text.trim() || !state.live) return;
  const button = el.keywordsRun;
  button.disabled = true;
  const before = button.textContent;
  button.textContent = '正在提取…';
  state.keywordsNote = '正在让对话模型抽关键词……';
  state.keywordsTone = '';
  renderKeywords();
  try {
    const out = await api.enrich({ text, want: ['keywords'], recordId: state.recordId });
    applyEnrich(out);
    if (out.keywords && out.keywords.ok) {
      state.keywordsNote = out.keywords.note || '';
      state.keywordsTone = '';
      toast(`抽到 ${out.keywords.items.length} 个关键词`);
    } else {
      state.keywordsNote = (out.keywords && out.keywords.message) || '关键词没抽出来';
      state.keywordsTone = 'error';
      toast('关键词没抽出来 —— 看页签里那句话', 'error', 4200);
    }
  } catch (err) {
    state.keywordsNote = `提取失败：${err.message}`;
    state.keywordsTone = 'error';
    toast(err.message, 'error', 4200);
  } finally {
    button.textContent = before === '正在提取…' ? '提取关键词' : before;
    renderKeywords();
  }
}

/** 把 /api/enrich 的回执落到界面上（服务端已经把结果写回留档了） */
function applyEnrich(out) {
  const record = out.record || null;
  if (out.translate && out.translate.ok && out.translate.text) {
    state.translateNote = '';
    state.translateTone = '';
    state.translation = record && record.translation
      ? record.translation
      : { text: out.translate.text, to: out.translate.to, toName: out.translate.toName, model: out.translate.model, sourceChars: el.editor.value.length, at: new Date().toISOString() };
  }
  if (out.keywords && out.keywords.ok) {
    state.keywords = record && record.keywords ? record.keywords : out.keywords.items;
  }
  if (record) {
    state.segments = record.segments || state.segments;
    state.speakers = record.speakers || state.speakers;
    state.speakerNames = record.speakerNames || state.speakerNames;
  }
  renderAllPanes();
}

/* ── 说话人 ───────────────────────────────────────────────── */
function speakerLabel(id) {
  return state.speakerNames[id] || id;
}

function renderSpeakers() {
  const box = el.speakerTurns;
  box.innerHTML = '';
  const data = state.speakers;
  const turns = data && Array.isArray(data.turns) ? data.turns : [];
  if (!turns.length) {
    const p = document.createElement('p');
    p.className = 'cue__note';
    p.textContent = state.segments.length
      ? '这条没有分出说话人。'
      : '没有分句时间戳，分不了说话人 —— 只有 whisper-1 会返回分句，把模型换成 whisper-1 重转一次就有。';
    box.appendChild(p);
  } else {
    for (const turn of turns) {
      const row = document.createElement('div');
      row.className = 'turn';
      row.dataset.speaker = turn.speaker;
      const side = document.createElement('div');
      side.className = 'turn__side';
      // 名字可改：把「说话人 1」改成「张工」，改完就存进留档
      const name = document.createElement('input');
      name.type = 'text';
      name.className = 'turn__name';
      name.value = speakerLabel(turn.speaker);
      name.dataset.speaker = turn.speaker;
      name.setAttribute('aria-label', `给 ${speakerLabel(turn.speaker)} 改个名字`);
      name.title = '点一下可以改名（改完存进留档）';
      name.addEventListener('change', () => renameSpeaker(turn.speaker, name.value));
      const time = document.createElement('span');
      time.className = 'turn__time';
      time.textContent = formatTime(turn.start * 1000);
      side.appendChild(name);
      side.appendChild(time);
      const text = document.createElement('p');
      text.className = 'turn__text';
      text.textContent = turn.text;
      row.appendChild(side);
      row.appendChild(text);
      box.appendChild(row);
    }
  }
  el.speakersCopy.disabled = !turns.length;
  el.speakersBadge.hidden = !data;
  el.speakersNote.textContent = data
    ? `${data.note || ''}${data.note ? '。' : ''}按音高和停顿推的，不是声纹识别；名字可以直接改，改完存进留档。`
    : '';
  el.speakersNote.dataset.tone = data && data.confidence === 'weak' ? 'warn' : '';
}

async function renameSpeaker(id, value) {
  const name = String(value || '').trim().slice(0, 24);
  const next = Object.assign({}, state.speakerNames);
  if (name && name !== `说话人 ${id.slice(1)}`) next[id] = name;
  else delete next[id];
  state.speakerNames = next;
  renderSpeakers();
  if (!state.recordId) return;
  try {
    await api.patchHistory(state.recordId, { speakerNames: next });
  } catch (err) {
    toast(`名字没存上：${err.message}`, 'error', 4200);
  }
}

/* ── 字幕 ─────────────────────────────────────────────────── */
function renderSubtitle() {
  const box = el.subtitleCues;
  box.innerHTML = '';
  const id = state.recordId;
  const cues = Array.isArray(state.segments) ? state.segments : [];
  if (cues.length) {
    for (const cue of cues) {
      const row = document.createElement('div');
      row.className = 'cue';
      const time = document.createElement('span');
      time.className = 'cue__time';
      time.textContent = `${clockOf(cue.start)} → ${clockOf(cue.end)}`;
      const text = document.createElement('span');
      text.className = 'cue__text';
      text.textContent = cue.text;
      row.appendChild(time);
      row.appendChild(text);
      box.appendChild(row);
    }
  } else {
    const p = document.createElement('p');
    p.className = 'cue__note';
    p.textContent = el.editor.value.trim()
      ? '这条没有时间戳（只有 whisper-1 会返回分句）。导出的时间轴会按字数平均估 —— 能看，但别拿它对帧。'
      : '转完稿子这里会列出每条字幕的时间范围。';
    box.appendChild(p);
  }
  const usable = Boolean(id) && Boolean(el.editor.value.trim());
  for (const [node, format] of [[el.subtitleSrt, 'srt'], [el.subtitleVtt, 'vtt']]) {
    if (!node) continue;
    node.href = usable ? api.subtitleUrl(id, format) : '#';
    node.setAttribute('aria-disabled', usable ? 'false' : 'true');
    node.dataset.disabled = usable ? '' : '1';
  }
  if (!usable) {
    el.subtitleNote.textContent = '先转写一段，才有字幕可下。';
    el.subtitleNote.dataset.tone = '';
  } else if (cues.length) {
    el.subtitleNote.textContent = `共 ${cues.length} 条字幕，时间轴来自 whisper 的分句时间戳（真的，不是估的）。下载 .srt 或 .vtt。`;
    el.subtitleNote.dataset.tone = '';
  } else {
    el.subtitleNote.textContent = '这条没有时间戳 —— 导出的时间轴是按字数平均估的，能看，但别拿它对帧。';
    el.subtitleNote.dataset.tone = 'warn';
  }
}

/** 秒 → 0:02.3 这种给人看的短时间 */
function clockOf(seconds) {
  const total = Math.max(0, Number(seconds) || 0);
  const m = Math.floor(total / 60);
  const s = total - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, '0')}`;
}

/* ── 稿子：编辑即保存 ───────────────────────────────────── */
function updateCharCount() {
  el.charCount.textContent = `${charsOf(el.editor.value)} 字`;
}

function updateDraftButtons() {
  const hasText = Boolean(el.editor.value.trim());
  el.copyText.disabled = !hasText;
  el.downloadText.disabled = !hasText;
  el.saveEdit.disabled = !hasText || !state.dirty;
  /**
   * 「开一条新的」：**稿子里有字就该在**。
   *
   * 这个判据是被用户报回来的问题改的：以前它只在「从留档载入一条」之后才出现
   * （藏在 loadRecordIntoEditor 里），于是——刚录完、正看着稿子的时候反而没有，
   * 想新开一条只能去按录音键。那不是「新开」，那是接着录。
   * 判据不该由「稿子是从哪儿来的」决定，只看「现在有没有东西要清」。
   *
   * 收在这里（而不是各处自己设）是因为：只要稿子有内容，无论是录来的、
   * 拖进来的、载入的、还是手打的，都要走 updateDraftButtons —— 一个判据一处写。
   */
  el.newSession.hidden = !hasText;
}

function onEditorInput() {
  updateCharCount();
  const original = state.originalText || '';
  state.dirty = true;
  el.draftBadge.hidden = !hasTextDiff();
  updateDraftButtons();
  if (state.saveTimer) clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(() => {
    saveDraft({ silent: true });
  }, 900);
}

function hasTextDiff() {
  // 没有「原稿」可比时（比如刷新后重新载入的留档），就当它已经改过 —— 界面上那句
  // 「已编辑」本来也是留档里存着的事实，不靠现场比较
  if (typeof state.originalText !== 'string') return true;
  return el.editor.value !== state.originalText;
}

async function saveDraft({ silent = false } = {}) {
  if (state.saveTimer) {
    clearTimeout(state.saveTimer);
    state.saveTimer = 0;
  }
  const text = el.editor.value;
  if (!text.trim()) return;
  el.savedState.textContent = '正在存…';
  el.savedState.dataset.tone = '';
  try {
    if (state.recordId) {
      let out;
      try {
        out = await api.patchHistory(state.recordId, { text });
      } catch (err) {
        // 记录被删了（在留档抽屉里删的）就重新建一条，别让用户的字白改
        if (err.status === 404) {
          out = await api.createHistory({
            text,
            originalText: state.originalText || text,
            language: state.language,
            languageName: state.langName || '',
            model: state.model,
            durationSec: Math.round(state.durationMs / 1000),
            source: state.source,
            offline: Boolean(state.offline),
          });
        } else {
          throw err;
        }
      }
      state.recordId = out.record.id;
      state.dirty = false;
      el.savedState.textContent = `已保存 ${whenText(out.record.updatedAt).replace('今天 ', '')}`;
      el.savedState.dataset.tone = '';
      el.draftBadge.hidden = !out.record.edited;
      updateDraftButtons();
      el.factSaved.textContent = whenText(out.record.createdAt);
      refreshHistoryCount();
      if (state.historyOpen) loadHistory();
      if (!silent) toast('已保存修改');
    }
  } catch (err) {
    el.savedState.textContent = `没存上：${err.message}`;
    el.savedState.dataset.tone = 'warn';
    if (!silent) toast(err.message, 'error', 4200);
  }
}

/* ── 语言 / 模型 ────────────────────────────────────────── */
function fillLanguages(languages) {
  const select = el.langSelect;
  select.innerHTML = '';
  for (const lang of languages) {
    const option = document.createElement('option');
    option.value = lang.code;
    option.textContent = lang.code ? `${lang.name} · ${lang.native}` : lang.name;
    if (lang.hint) option.title = lang.hint;
    select.appendChild(option);
  }
  const saved = localStorage.getItem(STORE_KEY.lang);
  const browserGuess = browserLanguage();
  select.value = saved !== null ? saved : browserGuess || '';
  state.language = select.value;
  updateLangHint();
}

/** 从 navigator.language 猜一个语种（只在用户没选过时用） */
function browserLanguage() {
  const tag = String((navigator && (navigator.language || (navigator.languages || [])[0])) || '').toLowerCase();
  if (!tag) return '';
  if (/^zh-(cn|sg|hans)/.test(tag)) return 'zh';
  if (/^zh-(tw|hk|mo|hant)|^yue/.test(tag)) return 'zh';
  const head = tag.split('-')[0];
  const has = Array.from(el.langSelect.options).some((o) => o.value === head);
  return has ? head : '';
}

function updateLangHint() {
  el.langHint.textContent = state.language
    ? '选定了语言之后识别更稳；说别的话就换回「自动检测」'
    : '没有选语言时，模型自己判断说的是哪种话';
}

const MODEL_STATE = {
  verified: { text: '检测通过', tone: 'ok' },
  unavailable: { text: '不可用', tone: 'error' },
  flaky: { text: '待重测', tone: 'warn' },
  probing: { text: '检测中…', tone: '' },
  untested: { text: '未检测', tone: '' },
};

function fillModels(payload) {
  state.live = Boolean(payload.live);
  state.models = payload.models || [];
  const select = el.modelSelect;

  if (!state.live) {
    select.innerHTML = '<option value="">离线演示引擎</option>';
    select.disabled = true;
    el.verifyModel.disabled = true;
    return;
  }

  select.innerHTML = '';
  for (const model of state.models) {
    const option = document.createElement('option');
    const mark = MODEL_STATE[model.state] || MODEL_STATE.untested;
    option.value = model.id;
    option.textContent = `${model.id} · ${mark.text}`;
    option.title = model.note || '';
    option.disabled = model.state === 'unavailable';
    select.appendChild(option);
  }

  const saved = localStorage.getItem(STORE_KEY.model);
  const usable = state.models.filter((m) => m.state !== 'unavailable').map((m) => m.id);
  const pick =
    (saved && usable.includes(saved) && saved) ||
    (payload.current && usable.includes(payload.current) && payload.current) ||
    usable[0] ||
    (state.models[0] && state.models[0].id) ||
    '';
  select.value = pick;
  state.model = pick;
  select.disabled = !state.models.length || !usable.length;
  el.verifyModel.disabled = !state.models.length || !pick;

  const note = payload.note || '';
  if (note) {
    noticeMain(note, 'warn');
  }
  reportModelState();
}

/** 当前选的模型是什么状态，说给用户听 */
function reportModelState() {
  const hit = state.models.find((m) => m.id === state.model);
  if (!hit) return;
  if (hit.state === 'unavailable') {
    noticeMain(`${hit.id} 不可用：${hit.note}`, 'error');
  } else if (hit.state === 'flaky') {
    noticeMain(`${hit.id} 上次检测撞上上游抽风了，没测出结论 —— 点「检测」再试一次`, 'warn');
  } else if (hit.state === 'verified' && hit.note) {
    notice(`模型 ${hit.id}：${hit.note}`, 'ok');
  }
}

/** 拿到模型清单；后台探针还没跑完就过一会儿再看一眼 */
async function loadModels() {
  try {
    const payload = await api.models();
    fillModels(payload);
    const pending = state.models.some((m) => m.state === 'probing' || m.state === 'untested');
    if (payload.live && pending) {
      if (state.pollHandle) clearTimeout(state.pollHandle);
      state.pollHandle = setTimeout(async () => {
        state.pollHandle = 0;
        await loadModels();
      }, 2600);
    }
  } catch (err) {
    el.modelSelect.innerHTML = '<option value="">取不到模型清单</option>';
    noticeMain(`模型清单没拿到：${err.message}`, 'error');
  }
}

async function verifyModel() {
  if (!state.model) return;
  const button = el.verifyModel;
  const before = button.textContent;
  button.disabled = true;
  button.textContent = '检测中…';
  const target = state.model;
  try {
    const out = await api.verifyModel(target);
    if (out.models) {
      state.models = out.models;
      fillModels({
        live: true,
        models: out.models,
        current: target,
        note: '',
      });
      // fillModels 会按 localStorage / 默认值重新挑模型，这里把用户刚点的那个留住
      state.model = out.model || target;
      el.modelSelect.value = state.model;
    }
    // 注意看的是 passed，不是 ok：ok 说的是「这次请求跑完了」
    if (out.passed) {
      notice(`模型 ${out.model}：${out.message}`, 'ok');
      toast(`${out.model} 检测通过`);
    } else {
      notice(`模型 ${out.model} 没通过：${out.message}`, out.flaky ? 'warn' : 'error');
      toast(out.flaky ? `${out.model} 撞上上游抽风，待重测` : `${out.model} 没通过`, out.flaky ? '' : 'error', 4200);
    }
  } catch (err) {
    toast(err.message, 'error', 4200);
  } finally {
    button.textContent = before;
    button.disabled = false;
  }
}

/* ── 留档 ───────────────────────────────────────────────── */
async function refreshHistoryCount() {
  try {
    const out = await api.history({ limit: 1 });
    el.historyCount.textContent = String(out.total || 0);
  } catch {
    /* 数不出来不算事，界面别跟着炸 */
  }
}

function openHistory() {
  state.historyOpen = true;
  el.drawer.hidden = false;
  el.scrim.hidden = false;
  el.drawer.setAttribute('aria-hidden', 'false');
  loadHistory();
  setTimeout(() => el.historySearch.focus(), 40);
}

function closeHistory() {
  state.historyOpen = false;
  el.drawer.hidden = true;
  el.scrim.hidden = true;
  el.openHistory.focus();
}

async function loadHistory() {
  const q = el.historySearch.value.trim();
  const language = el.historyFilter.value;
  try {
    const out = await api.history({ q, language, limit: 100 });
    renderHistory(out.items || []);
    fillLanguageFilter(out.languages || []);
    // 导出链接跟着当前筛选走，导出来的就是屏幕上看到的那些
    for (const [format, id] of [['md', 'export-md'], ['txt', 'export-txt'], ['json', 'export-json']]) {
      const link = $(id);
      if (link) link.href = api.exportUrl(format, { q, language });
    }
  } catch (err) {
    el.historyList.innerHTML = `<p class="hist__empty">留档没读出来：${escapeHtml(err.message)}</p>`;
  }
}

function fillLanguageFilter(languages) {
  const select = el.historyFilter;
  const current = select.value;
  select.innerHTML = '<option value="">全部语言</option>';
  for (const lang of languages) {
    if (!lang.code) continue;
    const option = document.createElement('option');
    option.value = lang.code;
    option.textContent = `${lang.name}（${lang.count}）`;
    select.appendChild(option);
  }
  if (current && Array.from(select.options).some((o) => o.value === current)) select.value = current;
}

function escapeHtml(text) {
  return String(text == null ? '' : text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderHistory(items) {
  const box = el.historyList;
  if (!items.length) {
    box.innerHTML =
      '<p class="hist__empty">还没有留档。<br>按左边那颗键录一段，转出来的文字会自动存到这里。<br>' +
      '（在留档抽屉里搜不到东西时，也会显示这句 —— 换个关键词试试。）</p>';
    return;
  }
  box.innerHTML = '';
  for (const item of items) {
    const card = document.createElement('article');
    card.className = 'hist';
    card.dataset.id = item.id;
    card.dataset.current = String(item.id === state.recordId);

    const tags = [];
    if (item.edited) tags.push('<span class="tag tag--edited">已编辑</span>');
    if (item.offline) tags.push('<span class="tag tag--offline">离线演示</span>');

    const meta = [
      whenText(item.updatedAt),
      item.languageName || '自动检测',
      item.durationSec ? formatTime(item.durationSec * 1000) : `${item.chars} 字`,
      item.model || '',
    ]
      .filter(Boolean)
      .map(escapeHtml)
      .join(' · ');

    card.innerHTML = `
      <div class="hist__head">
        <span class="hist__title">${escapeHtml(item.title)}</span>
        <button type="button" class="hist__star" aria-pressed="${item.starred ? 'true' : 'false'}"
          aria-label="${item.starred ? '取消星标' : '加星标'}" data-action="star">${item.starred ? '★' : '☆'}</button>
      </div>
      <p class="hist__excerpt">${escapeHtml(item.excerpt)}</p>
      <div class="hist__meta">${meta}${tags.length ? ` ${tags.join(' ')}` : ''}</div>
      <div class="hist__actions">
        <button type="button" class="link-btn" data-action="open">载入稿子</button>
        <button type="button" class="link-btn" data-action="copy">复制</button>
        ${item.audio ? '<button type="button" class="link-btn" data-action="drop-audio" title="只删录音文件，文字留着">只删录音</button>' : ''}
        <button type="button" class="link-btn link-btn--danger" data-action="delete">删除</button>
        ${item.audio ? `<audio class="hist__audio" controls preload="none" src="${api.audioUrl(item.id)}"></audio>` : ''}
      </div>
    `;
    box.appendChild(card);
  }
}

async function onHistoryClick(ev) {
  const button = ev.target.closest('[data-action]');
  if (!button) return;
  const card = button.closest('.hist');
  const id = card && card.dataset.id;
  if (!id) return;
  const action = button.dataset.action;

  if (action === 'delete') {
    if (!confirm('删掉这条转写？（连它的录音一起删，删了就找不回来）')) return;
    try {
      await api.deleteHistory(id);
      if (id === state.recordId) {
        state.recordId = '';
        el.factSaved.textContent = '—';
        el.savedState.textContent = '';
        // 记录没了，它带出来的那些分析结果也一起清 —— 留着一份挂在这儿的译文 /
        // 关键词 / 说话人，用户会以为「删了但还看得见」，那是另一句谎话
        state.segments = [];
        state.speakers = null;
        state.speakerNames = {};
        state.keywords = [];
        state.translation = null;
        renderAllPanes();
      }
      toast('已删除');
      await loadHistory();
      refreshHistoryCount();
    } catch (err) {
      toast(err.message, 'error');
    }
    return;
  }

  if (action === 'drop-audio') {
    if (!confirm('只删掉这条的录音文件，文字留着。\n录音删了就听不回来了 —— 尤其当它是涉密或私密内容时，这是更彻底的选择。')) return;
    try {
      await api.deleteAudio(id);
      // 这条正好在编辑器里：把「这段录音」那一格跟着改掉，别让界面还显示有录音
      if (id === state.recordId) el.factAudio.textContent = '这条的录音已经删了';
      toast('录音删了，文字留着');
      await loadHistory();
      refreshHistoryCount();
    } catch (err) {
      toast(err.message, 'error', 4200);
    }
    return;
  }

  if (action === 'star') {
    const pressed = button.getAttribute('aria-pressed') === 'true';
    try {
      await api.patchHistory(id, { starred: !pressed });
      await loadHistory();
    } catch (err) {
      toast(err.message, 'error');
    }
    return;
  }

  if (action === 'copy') {
    try {
      const out = await api.getHistory(id);
      await copyText(out.record.text);
      toast('已复制');
    } catch (err) {
      toast(err.message, 'error');
    }
    return;
  }

  if (action === 'open') {
    try {
      const out = await api.getHistory(id);
      loadRecordIntoEditor(out.record);
      closeHistory();
      toast('载入到右边了');
    } catch (err) {
      toast(err.message, 'error');
    }
  }
}

/** 把留档里的一条载入编辑器（继续改它，而不是新开一条） */
function loadRecordIntoEditor(record) {
  // 先把录音台清干净：手上那段音频和它的波形属于上一次录音，不该跟着留档一起显示。
  // 清完再把**这条留档**的时长、格式摆上去（那是档案里的信息，不是当前手里的音频）。
  resetDesk();

  state.recordId = record.id;
  state.originalText = record.originalText;
  state.langName = record.languageName || '';
  state.offline = Boolean(record.offline);
  state.dirty = false;
  state.language = record.language || '';
  el.langSelect.value = state.language;
  updateLangHint();
  el.editor.value = record.text;
  el.editor.disabled = false;
  el.draftBadge.hidden = !record.edited;
  updateCharCount();
  updateDraftButtons();
  // 这一条留档当时做出来的那几样，一起摆回去
  state.segments = record.segments || [];
  state.speakers = record.speakers || null;
  state.speakerNames = record.speakerNames || {};
  state.keywords = record.keywords || [];
  state.translation = record.translation || null;
  state.sourceLanguage = record.detectedLanguage || record.language || '';
  state.keywordsNote = '';
  state.keywordsTone = '';
  state.translateNote = '';
  state.translateTone = '';
  renderAllPanes();
  switchTab('text');
  el.factModel.textContent = record.offline ? '离线演示引擎（不是真识别）' : record.model || '—';
  el.factSaved.textContent = whenText(record.createdAt);
  el.factAudio.textContent = record.audio
    ? `${record.audio.format.toUpperCase()} · ${formatBytes(record.audio.bytes)}`
    : '这条没留住录音';
  el.savedState.textContent = `载入的是 ${whenText(record.updatedAt)} 改的那版`;
  el.savedState.dataset.tone = '';
  el.timer.textContent = formatTime((record.durationSec || 0) * 1000);
  state.durationMs = (record.durationSec || 0) * 1000;
  state.source = record.source || 'mic';
  notice('改完停下就自动存 —— 改的是这一条，不会新开。', '');
  noticeMain('');
}

/* ── 音频文件上传 ───────────────────────────────────────── */
function pickFile() {
  el.fileInput.click();
}

async function acceptFile(file) {
  if (!file) return;
  if (file.size > 25 * 1024 * 1024) {
    notice(`这个文件 ${formatBytes(file.size)}，超过上游 25MB 的上限 —— 剪短一点再传。`, 'error');
    return;
  }
  state.rawBlob = file;
  state.rawMime = file.type || '';
  state.durationMs = 0;
  state.source = 'upload';
  notice(`已选文件 ${file.name}（${formatBytes(file.size)}），正在转写……`);
  await prepareAndTranscribe();
}

/* ── 复制 / 下载 ────────────────────────────────────────── */
async function copyText(text) {
  const value = String(text == null ? '' : text);
  if (!value) return false;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    /* 落到下面的兜底 */
  }
  // 非安全上下文 / 没权限时用老办法：塞进一个隐藏 textarea 再 execCommand
  const ta = document.createElement('textarea');
  ta.value = value;
  ta.style.position = 'fixed';
  ta.style.left = '-9999px';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  document.body.removeChild(ta);
  return ok;
}

function downloadText() {
  downloadNamed(el.editor.value, null);
}

/** 把一段文字存成 .txt 下载下来（转写稿和译文共用） */
function downloadNamed(text, filename) {
  const value = String(text == null ? '' : text);
  if (!value.trim()) return;
  const blob = new Blob([value], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  a.href = url;
  a.download = filename || `转写-${stamp}.txt`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  toast('已下载');
}

/* ── 录音选项 ─────────────────────────────────────────────── */
function setStreamOn(on) {
  // 离线演示引擎给的是固定占位文字，边说边识别会滚出一串一模一样的假句子 —— 所以离线时不给开
  const usable = Boolean(state.live);
  state.streamOn = Boolean(on) && usable;
  el.streamToggle.disabled = !usable;
  el.streamToggle.setAttribute('aria-pressed', state.streamOn ? 'true' : 'false');
  localStorage.setItem(STORE_KEY.stream, state.streamOn ? '1' : '0');
  recorder.setStreaming(state.streamOn);
  updateOptionsHint();
}

function updateOptionsHint() {
  if (!state.live) {
    el.optionsHint.textContent = '没接入模型：边说边识别和自动翻译都用不了（先配好 Key 再重启服务）。';
    return;
  }
  const target = state.targets.find((t) => t.code === state.translateTo);
  const parts = [];
  if (state.streamOn) parts.push('边说边出字（预览，停下会重转一次定稿）');
  if (state.autoTranslate && target) parts.push(`识别完自动翻成${target.name}`);
  el.optionsHint.textContent = parts.length ? parts.join('；') : '识别完只给转写稿，不自动翻译';
}

/* ── 译文编辑：改完也自动存（和正文同一个套路） ─────────────── */
function onTranslationInput() {
  el.translationCount.textContent = `${charsOf(el.translationText.value)} 字`;
  el.translationState.textContent = '正在存…';
  el.translationState.dataset.tone = '';
  if (state.translateTimer) clearTimeout(state.translateTimer);
  state.translateTimer = setTimeout(saveTranslationEdit, 900);
}

async function saveTranslationEdit() {
  if (state.translateTimer) {
    clearTimeout(state.translateTimer);
    state.translateTimer = 0;
  }
  const text = el.translationText.value;
  if (!state.recordId || !state.translation || !text.trim()) return;
  const next = Object.assign({}, state.translation, { text });
  try {
    const out = await api.patchHistory(state.recordId, { translation: next });
    state.translation = out.record.translation || next;
    el.translationState.textContent = `已保存 ${whenText(out.record.updatedAt).replace('今天 ', '')}`;
    el.translationState.dataset.tone = '';
  } catch (err) {
    el.translationState.textContent = `没存上：${err.message}`;
    el.translationState.dataset.tone = 'warn';
  }
}

/* ── 引擎状态 ───────────────────────────────────────────── */
function fillHealth(health) {
  const engine = health.engine || {};
  state.live = Boolean(engine.live);
  el.engine.dataset.live = String(state.live);
  el.engine.textContent = state.live ? `已接入 ${engine.model || '上游模型'}` : '离线演示';
  el.engine.title = state.live
    ? `Key 来自 ${engine.keyFrom || '环境变量'}，上游 ${engine.baseUrl}`
    : engine.note || '没有检测到 API Key';
  if (!state.live) {
    notice(
      `没有检测到 API Key，现在是离线演示：录音、编辑、留档、回放都是真的，只有「变成文字」这一步给的是占位文字。` +
        `${engine.note ? '' : ''}`,
      'warn'
    );
  }
  updateOptionsHint();
}

/* ── 装配 ───────────────────────────────────────────────── */
function bind() {
  el.recKey.addEventListener('click', async () => {
    if (state.phase === 'recording') await stopRecording();
    else if (state.phase === 'idle' || state.phase === 'done' || state.phase === 'error') await startRecording();
  });

  el.retryTranscribe.addEventListener('click', async () => {
    if (!state.blob) return;
    await runTranscribe();
  });

  el.discardAudio.addEventListener('click', async () => {
    if (state.phase === 'recording') await recorder.discard();
    // 按状态走两条路（和 setPhase 里那个按钮文案是同一套判据）：
    if (state.phase === 'done' && state.recordId) {
      await deleteCurrentRecord();
      return;
    }
    resetDesk();
    notice('这段录音丢掉了。转写没成功，留档里本来也没有它。', '');
  });

  el.langSelect.addEventListener('change', () => {
    state.language = el.langSelect.value;
    localStorage.setItem(STORE_KEY.lang, state.language);
    updateLangHint();
  });

  el.modelSelect.addEventListener('change', () => {
    state.model = el.modelSelect.value;
    localStorage.setItem(STORE_KEY.model, state.model);
    reportModelState();
  });

  el.verifyModel.addEventListener('click', verifyModel);

  el.editor.addEventListener('input', onEditorInput);
  el.saveEdit.addEventListener('click', () => saveDraft({ silent: false }));
  el.copyText.addEventListener('click', async () => {
    const ok = await copyText(el.editor.value);
    toast(ok ? '已复制' : '这个环境不让复制，手动选中再 Ctrl+C 吧', ok ? '' : 'error');
  });
  el.downloadText.addEventListener('click', downloadText);

  /* ── 页签 ── */
  el.tabBar.addEventListener('click', (ev) => {
    const tab = ev.target.closest('.tab');
    if (tab && tab.dataset.tab) switchTab(tab.dataset.tab);
  });

  /* ── 录音选项 ── */
  el.streamToggle.addEventListener('click', () => {
    if (el.streamToggle.disabled) return;
    setStreamOn(el.streamToggle.getAttribute('aria-pressed') !== 'true');
  });
  el.autoTranslate.addEventListener('change', () => {
    state.autoTranslate = el.autoTranslate.value === '1';
    localStorage.setItem(STORE_KEY.autoTranslate, state.autoTranslate ? '1' : '0');
    updateOptionsHint();
  });

  /* ── 译文 ── */
  el.translateTo.addEventListener('change', () => {
    state.translateTo = el.translateTo.value;
    localStorage.setItem(STORE_KEY.translateTo, state.translateTo);
    updateOptionsHint();
    renderTranslation();
  });
  el.translateRun.addEventListener('click', () => runTranslate());
  el.translationCopy.addEventListener('click', async () => {
    const ok = await copyText(el.translationText.value);
    toast(ok ? '已复制译文' : '这个环境不让复制，手动选中再 Ctrl+C 吧', ok ? '' : 'error');
  });
  el.translationDownload.addEventListener('click', () => {
    downloadNamed(el.translationText.value, `译文-${state.translateTo || 'out'}.txt`);
  });
  el.translationText.addEventListener('input', onTranslationInput);

  /* ── 关键词 / 说话人 ── */
  el.keywordsRun.addEventListener('click', runKeywords);
  el.keywordsCopy.addEventListener('click', async () => {
    const words = state.keywords.map((k) => k.word).join('、');
    const ok = await copyText(words);
    toast(ok ? '已复制关键词' : '这个环境不让复制，手动选中再 Ctrl+C 吧', ok ? '' : 'error');
  });
  el.speakersCopy.addEventListener('click', async () => {
    const lines = (state.speakers && state.speakers.turns ? state.speakers.turns : [])
      .map((t) => `${speakerLabel(t.speaker)}：${t.text}`)
      .join('\n');
    const ok = await copyText(lines);
    toast(ok ? '已复制对白' : '这个环境不让复制，手动选中再 Ctrl+C 吧', ok ? '' : 'error');
  });
  // 字幕的两个下载键在没内容时是 aria-disabled（<a> 没有 disabled，
  // 用 pointer-events 挡一下，同时给人一句说明）
  for (const link of [el.subtitleSrt, el.subtitleVtt]) {
    if (!link) continue;
    link.addEventListener('click', (ev) => {
      if (link.dataset.disabled === '1') {
        ev.preventDefault();
        toast('还没有可下载的字幕 —— 先转写一段', 'error');
      }
    });
  }

  el.newSession.addEventListener('click', () => {
    // 稿子那一侧
    resetDraft();
    // 录音台那一侧（计时回 0:00、波形清空、状态回待机）—— 走和「丢弃这段录音」同一条路
    resetDesk();
    notice('开了一条新的：录音台已经清零，下面录的会存成另一条，刚才那条还在留档里。', '');
    el.recKey.focus();
  });

  el.openHistory.addEventListener('click', openHistory);
  el.closeHistory.addEventListener('click', closeHistory);
  el.scrim.addEventListener('click', closeHistory);
  el.historyList.addEventListener('click', onHistoryClick);

  el.historySearch.addEventListener('input', () => {
    if (state.searchTimer) clearTimeout(state.searchTimer);
    state.searchTimer = setTimeout(loadHistory, 240);
  });
  el.historyFilter.addEventListener('change', loadHistory);

  el.clearHistory.addEventListener('click', async () => {
    if (!confirm('清空所有转写留档？（录音文件也一起删，删了就找不回来）')) return;
    try {
      const out = await api.clearHistory();
      state.recordId = '';
      toast(`清掉了 ${out.removed} 条`);
      await loadHistory();
      refreshHistoryCount();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  el.pickFile.addEventListener('click', pickFile);
  el.fileInput.addEventListener('change', async () => {
    const file = el.fileInput.files && el.fileInput.files[0];
    el.fileInput.value = '';
    await acceptFile(file);
  });

  // 拖一个音频文件到台面上也能转
  const desk = el.desk;
  ['dragenter', 'dragover'].forEach((type) =>
    desk.addEventListener(type, (ev) => {
      if (!ev.dataTransfer || !Array.from(ev.dataTransfer.types || []).includes('Files')) return;
      ev.preventDefault();
      desk.dataset.drop = 'on';
    })
  );
  ['dragleave', 'drop'].forEach((type) =>
    desk.addEventListener(type, (ev) => {
      if (type === 'dragleave' && desk.contains(ev.relatedTarget)) return;
      delete desk.dataset.drop;
    })
  );
  desk.addEventListener('drop', async (ev) => {
    const file = ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files[0];
    if (!file) return;
    ev.preventDefault();
    if (state.phase === 'recording') {
      toast('先停下来再换文件', 'error');
      return;
    }
    await acceptFile(file);
  });

  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && state.historyOpen) {
      closeHistory();
      return;
    }
    // Ctrl+M 起停录音（M = microphone）。和输入框里的快捷键不冲突
    if ((ev.ctrlKey || ev.metaKey) && (ev.key === 'm' || ev.key === 'M')) {
      ev.preventDefault();
      el.recKey.click();
    }
  });

  window.addEventListener('resize', scheduleDraw);
  window.addEventListener('beforeunload', () => {
    // 还有没存完的改动：留档是自动存的，这里只把最后那一下立刻冲掉
    if (state.dirty) saveDraft({ silent: true });
  });
}

function cacheEls() {
  Object.assign(el, {
    tape: $('tape'),
    wave: $('wave'),
    recState: $('rec-state'),
    timer: $('timer'),
    reel: $('reel'),
    recKey: $('rec-key'),
    recLabel: $('rec-label'),
    recHint: $('rec-hint'),
    pickFile: $('pick-file'),
    fileInput: $('file-input'),
    retryTranscribe: $('retry-transcribe'),
    discardAudio: $('discard-audio'),
    desk: $('desk'),
    factAudio: $('fact-audio'),
    factModel: $('fact-model'),
    factSaved: $('fact-saved'),
    draftBadge: $('draft-badge'),
    editor: $('editor'),
    charCount: $('char-count'),
    savedState: $('saved-state'),
    copyText: $('copy-text'),
    downloadText: $('download-text'),
    saveEdit: $('save-edit'),
    newSession: $('new-session'),
    notice: $('notice'),
    scrim: $('scrim'),
    drawer: $('history-drawer'),
    closeHistory: $('close-history'),
    historySearch: $('history-search'),
    historyFilter: $('history-filter'),
    clearHistory: $('clear-history'),
    historyList: $('history-list'),
    openHistory: $('open-history'),
    historyCount: $('history-count'),
    langSelect: $('lang-select'),
    langHint: $('lang-hint'),
    modelSelect: $('model-select'),
    verifyModel: $('verify-model'),
    engine: $('engine'),
    toast: $('toast'),
    // 录音选项 + 边说边识别
    streamToggle: $('stream-toggle'),
    autoTranslate: $('auto-translate'),
    optionsHint: $('options-hint'),
    livebar: $('livebar'),
    livebarTag: $('livebar-tag'),
    liveText: $('live-text'),
    // 页签与四个新面板
    tabs: Array.from(document.querySelectorAll('.tab')),
    tabBar: document.querySelector('.tabs'),
    translateTo: $('translate-to'),
    translationText: $('translation-text'),
    translationCount: $('translation-count'),
    translationState: $('translation-state'),
    translationNote: $('translation-note'),
    translateRun: $('translate-run'),
    translationCopy: $('translation-copy'),
    translationDownload: $('translation-download'),
    keywordList: $('keyword-list'),
    keywordsRun: $('keywords-run'),
    keywordsCopy: $('keywords-copy'),
    keywordsNote: $('keywords-note'),
    speakerTurns: $('speaker-turns'),
    speakersCopy: $('speakers-copy'),
    speakersNote: $('speakers-note'),
    speakersBadge: $('speakers-badge'),
    subtitleCues: $('subtitle-cues'),
    subtitleNote: $('subtitle-note'),
    subtitleSrt: $('subtitle-srt'),
    subtitleVtt: $('subtitle-vtt'),
  });
}

async function init() {
  cacheEls();
  bind();
  scheduleDraw();

  state.support = checkSupport();
  if (!state.support.ok) {
    notice(state.support.reason, 'error');
    el.recKey.disabled = true;
  }

  try {
    const [health, { languages, targets }] = await Promise.all([api.health(), api.languages()]);
    fillHealth(health);
    fillLanguages(languages);
    fillTranslateTargets(targets || languages.filter((l) => l.code));
    await loadModels();
    await refreshHistoryCount();
  } catch (err) {
    notice(`连不上本地服务（${err.message}）。确认 node server.js 还开着。`, 'error');
  }

  // 记着的偏好摆回去
  state.autoTranslate = localStorage.getItem(STORE_KEY.autoTranslate) !== '0';
  el.autoTranslate.value = state.autoTranslate ? '1' : '0';
  const savedTo = localStorage.getItem(STORE_KEY.translateTo);
  if (savedTo && state.targets.some((t) => t.code === savedTo)) {
    state.translateTo = savedTo;
    el.translateTo.value = savedTo;
  }
  setStreamOn(localStorage.getItem(STORE_KEY.stream) === '1');

  setPhase('idle');
  switchTab('text');
  renderAllPanes();
  el.editor.disabled = false;
}

/** 翻译的目标语言下拉框（和识别语言同一张表，去掉「自动检测」） */
function fillTranslateTargets(targets) {
  const select = el.translateTo;
  select.innerHTML = '';
  state.targets = Array.isArray(targets) ? targets : [];
  for (const lang of state.targets) {
    const option = document.createElement('option');
    option.value = lang.code;
    option.textContent = lang.name;
    select.appendChild(option);
  }
  // 默认翻成英文：这个工具的界面是中文，最常要的就是「中文 → 英文」
  const saved = localStorage.getItem(STORE_KEY.translateTo);
  state.translateTo = (saved && state.targets.some((t) => t.code === saved) && saved) || (state.targets.some((t) => t.code === 'en') ? 'en' : (state.targets[0] && state.targets[0].code) || '');
  select.value = state.translateTo;
}

init();
