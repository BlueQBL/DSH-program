/*!
 * 接口层（js/api.js）
 *
 * 只做一件事：把 fetch 的细节（JSON、错误、超时、loading）收干净，
 * 让视图层能写成 `const data = await api.bank(id)` 这种一眼看懂的句子。
 */
(function () {
  'use strict';

  class ApiError extends Error {
    constructor(message, status, payload) {
      super(message);
      this.name = 'ApiError';
      this.status = status;
      this.payload = payload;
    }
  }

  async function request(path, options = {}) {
    const init = { method: options.method || 'GET', headers: {} };
    if (options.body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(options.body);
    }
    if (options.signal) init.signal = options.signal;

    let res;
    try {
      res = await fetch(path, init);
    } catch (err) {
      if (err.name === 'AbortError') throw err;
      throw new ApiError('连不上本地服务，确认 npm start 还在跑？', 0, null);
    }

    const text = await res.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { error: text.slice(0, 200) };
      }
    }

    if (!res.ok) {
      const message = (data && data.error) || `请求失败（${res.status}）`;
      throw new ApiError(message, res.status, data);
    }
    return data || {};
  }

  const api = {
    ApiError,
    request,

    /* ── 账号（会话走 HttpOnly Cookie，前端只拿得到「我是谁」） ── */
    me: () => request('/api/auth/me'),
    register: (name, password) => request('/api/auth/register', { method: 'POST', body: { name, password } }),
    login: (name, password, remember) => request('/api/auth/login', { method: 'POST', body: { name, password, remember } }),
    logout: () => request('/api/auth/logout', { method: 'POST' }),
    claimBanks: (ids) => request('/api/banks/claim', { method: 'POST', body: { ids } }),

    meta: () => request('/api/meta'),
    banks: () => request('/api/banks'),
    createBank: (name, desc) => request('/api/banks', { method: 'POST', body: { name, desc } }),
    bank: (id) => request(`/api/banks/${encodeURIComponent(id)}`),
    renameBank: (id, patch) => request(`/api/banks/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch }),
    deleteBank: (id) => request(`/api/banks/${encodeURIComponent(id)}`, { method: 'DELETE' }),

    questions: (id, params = {}) => {
      const qs = new URLSearchParams();
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null && value !== '') qs.set(key, value);
      }
      const tail = qs.toString();
      return request(`/api/banks/${encodeURIComponent(id)}/questions${tail ? `?${tail}` : ''}`);
    },
    addQuestion: (id, payload) => request(`/api/banks/${encodeURIComponent(id)}/questions`, { method: 'POST', body: payload }),
    question: (id, qid) => request(`/api/banks/${encodeURIComponent(id)}/questions/${encodeURIComponent(qid)}`),
    patchQuestion: (id, qid, payload) => request(`/api/banks/${encodeURIComponent(id)}/questions/${encodeURIComponent(qid)}`, { method: 'PATCH', body: payload }),
    deleteQuestion: (id, qid) => request(`/api/banks/${encodeURIComponent(id)}/questions/${encodeURIComponent(qid)}`, { method: 'DELETE' }),

    parseFile: ({ filename, dataBase64 }) => request('/api/parse', { method: 'POST', body: { filename, dataBase64 } }),
    parseText: ({ text, name }) => request('/api/parse', { method: 'POST', body: { text, name } }),
    importParsed: (payload) => request('/api/banks/import', { method: 'POST', body: payload }),
    importDemo: () => request('/api/demo', { method: 'POST' }),

    practice: (id, payload) => request(`/api/banks/${encodeURIComponent(id)}/practice`, { method: 'POST', body: payload }),
    answer: (id, payload) => request(`/api/banks/${encodeURIComponent(id)}/answer`, { method: 'POST', body: payload }),
    progress: (id) => request(`/api/banks/${encodeURIComponent(id)}/progress`),
    wrong: (id) => request(`/api/banks/${encodeURIComponent(id)}/wrong`),
    clearWrong: (id) => request(`/api/banks/${encodeURIComponent(id)}/wrong`, { method: 'DELETE' }),
    dropWrong: (id, qid) => request(`/api/banks/${encodeURIComponent(id)}/wrong/${encodeURIComponent(qid)}`, { method: 'DELETE' }),
    favorite: (id, qid, on) => request(`/api/banks/${encodeURIComponent(id)}/favorite`, { method: 'POST', body: { qid, on } }),
    note: (id, qid, text) => request(`/api/banks/${encodeURIComponent(id)}/note`, { method: 'POST', body: { qid, text } }),

    buildExam: (id, config) => request(`/api/banks/${encodeURIComponent(id)}/exam/build`, { method: 'POST', body: { config } }),
    submitExam: (id, payload) => request(`/api/banks/${encodeURIComponent(id)}/exam/submit`, { method: 'POST', body: payload }),
    examHistory: (id) => request(`/api/banks/${encodeURIComponent(id)}/exam/history`),
  };

  window.api = api;
})();
