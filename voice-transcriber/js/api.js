/*!
 * 拾音 · 语音转写台 —— 前端接口层（js/api.js）
 *
 * 这一层只干一件事：把 fetch 的细节收干净，让 app.js 里不出现 fetch。
 * 错误统一成 Error 对象，并且带上服务端那句给人看的话（payload.message）——
 * 界面上显示的永远是那句话，而不是 "HTTP 502"。
 */

async function unwrap(res) {
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    throw new Error(`服务端返回的不是 JSON（HTTP ${res.status}）`);
  }
  if (!res.ok || (data && data.ok === false)) {
    const err = new Error((data && data.message) || `请求失败（HTTP ${res.status}）`);
    err.status = res.status;
    err.payload = data || {};
    throw err;
  }
  return data;
}

async function getJson(path) {
  // credentials: 'same-origin' 会把那张 HttpOnly 的会话 Cookie 带上。
  // 页面脚本读不到它（HttpOnly），也不该读到 —— 这里只是让浏览器把它发出去。
  const res = await fetch(path, { headers: { accept: 'application/json' }, credentials: 'same-origin' });
  return unwrap(res);
}

async function sendJson(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify(body || {}),
  });
  return unwrap(res);
}

export const api = {
  health: () => getJson('/api/health'),

  languages: () => getJson('/api/languages'),

  models: (refresh = false) => getJson(`/api/models${refresh ? '?refresh=1' : ''}`),

  /** 实测一个模型能不能语音转文字（1 秒静音探针） */
  verifyModel: (model) => sendJson('POST', '/api/models/verify', { model }),

  /** 把候选模型全扫一遍 */
  probeAll: (refresh = false) => getJson(`/api/models/probe${refresh ? '?refresh=1' : ''}`),

  /**
   * 上传音频换文字。
   * 用 multipart/form-data —— 浏览器的 FormData 会自己带上 boundary，
   * 所以这里**不能**手动设 content-type（设了 boundary 就没了）。
   *
   * stream: true 表示「实时识别的分段预览」：服务端只回文字，
   * 不建留档、不存音频（一分钟会发二三十段，存了就全是垃圾）。
   *
   * @param {{blob: Blob, filename: string, model: string, language: string,
   *          durationSec: number, source: string, prompt?: string, stream?: boolean}} input
   */
  async transcribe(input) {
    const form = new FormData();
    form.append('audio', input.blob, input.filename || 'recording.webm');
    if (input.model) form.append('model', input.model);
    if (input.language) form.append('language', input.language);
    if (input.prompt) form.append('prompt', input.prompt);
    if (input.durationSec) form.append('durationSec', String(input.durationSec));
    if (input.source) form.append('source', input.source);
    if (input.stream) form.append('stream', '1');
    const res = await fetch('/api/transcribe', { method: 'POST', body: form, credentials: 'same-origin' });
    return unwrap(res);
  },

  /**
   * 转写之后的文字活：翻译 / 关键词。
   * 带上 recordId，服务端会把结果直接写回那条留档 —— 这边就不用再发一次 PATCH，
   * 也就不会和编辑器的自动保存抢同一个字段。
   *
   * @param {{text: string, want: string[], to?: string, from?: string, recordId?: string}} input
   */
  enrich: (input) => sendJson('POST', '/api/enrich', input),

  history: (options = {}) => {
    const params = new URLSearchParams();
    if (options.q) params.set('q', options.q);
    if (options.language) params.set('language', options.language);
    if (options.starred) params.set('starred', '1');
    if (options.limit) params.set('limit', String(options.limit));
    const qs = params.toString();
    return getJson(`/api/history${qs ? `?${qs}` : ''}`);
  },

  getHistory: (id) => getJson(`/api/history/${encodeURIComponent(id)}`),

  /** 新存一条（改的稿子对应的记录被删了、或者想把当前稿子另存一条时用） */
  createHistory: (record) => sendJson('POST', '/api/history', { record }),

  patchHistory: (id, patch) => sendJson('PATCH', `/api/history/${encodeURIComponent(id)}`, patch),

  deleteHistory: (id) => sendJson('DELETE', `/api/history/${encodeURIComponent(id)}`, {}),

  /** 只删录音文件、留文字（隐私 / 省空间那一档） */
  deleteAudio: (id) => sendJson('DELETE', `/api/history/${encodeURIComponent(id)}/audio`, {}),

  clearHistory: () => sendJson('DELETE', '/api/history?confirm=1', {}),

  /** 录音回放的地址；notFound 时返回 '' */
  audioUrl: (id) => `/api/history/${encodeURIComponent(id)}/audio`,

  /** 字幕下载地址（srt / vtt）—— 真时间戳拼的，没有就是估的，服务端会带上 x-subtitle-guessed */
  subtitleUrl: (id, format = 'srt') =>
    `/api/history/${encodeURIComponent(id)}/subtitle?format=${format === 'vtt' ? 'vtt' : 'srt'}`,

  exportUrl: (format, options = {}) => {
    const params = new URLSearchParams({ format });
    if (options.q) params.set('q', options.q);
    if (options.language) params.set('language', options.language);
    return `/api/history/export?${params.toString()}`;
  },

  /* ── 账号 ──────────────────────────────────────────────────
   *
   * 登录是**可选**的：不登录就用「本地模式」，留档写在 local 那一桶。
   * 这些接口的地址都过一遍 wiring.test.js（「api.js 打的每条接口，server.js 里都有路由」）。
   */
  authMe: () => getJson('/api/auth/me'),

  register: (input) => sendJson('POST', '/api/auth/register', input),

  login: (input) => sendJson('POST', '/api/auth/login', input),

  logout: () => sendJson('POST', '/api/auth/logout', {}),

  /** 改名字：名字不是凭证，服务端不会把别的设备踢下线 */
  renameAccount: (name) => sendJson('POST', '/api/auth/name', { name }),

  changePassword: (input) => sendJson('POST', '/api/auth/password', input),

  /** 用恢复码重置密码（忘了密码时的正路） */
  recoverAccount: (input) => sendJson('POST', '/api/auth/recover', input),

  /** 把「没登录时录的」那些留档认领到当前账号名下 */
  claimLocal: () => sendJson('POST', '/api/auth/claim', {}),
};
