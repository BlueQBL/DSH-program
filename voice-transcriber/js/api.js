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
  const res = await fetch(path, { headers: { accept: 'application/json' } });
  return unwrap(res);
}

async function sendJson(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { 'content-type': 'application/json', accept: 'application/json' },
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
   * @param {{blob: Blob, filename: string, model: string, language: string,
   *          durationSec: number, source: string, prompt?: string}} input
   */
  async transcribe(input) {
    const form = new FormData();
    form.append('audio', input.blob, input.filename || 'recording.webm');
    if (input.model) form.append('model', input.model);
    if (input.language) form.append('language', input.language);
    if (input.prompt) form.append('prompt', input.prompt);
    if (input.durationSec) form.append('durationSec', String(input.durationSec));
    if (input.source) form.append('source', input.source);
    const res = await fetch('/api/transcribe', { method: 'POST', body: form });
    return unwrap(res);
  },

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

  exportUrl: (format, options = {}) => {
    const params = new URLSearchParams({ format });
    if (options.q) params.set('q', options.q);
    if (options.language) params.set('language', options.language);
    return `/api/history/export?${params.toString()}`;
  },
};
