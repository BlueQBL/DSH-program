'use strict';

/**
 * 「点一下看看」的冒烟测试：按页面的真实顺序加载全部脚本，然后真的点那几个按钮。
 *
 * 为什么要它：静态接线检查（ui.test.js）只能证明「id 存在、名字对得上」，
 * 证明不了「点下去会不会抛异常」。真实出过的事故是——
 *   #auth-password 同时是登录框的输入框和改密码的 <form>（重名 id），
 *   querySelector 取到那个 <input>，对它调 .reset() 抛 TypeError，
 *   而这条异常恰好发生在 dialog.hidden = false **之前**：
 *   页面看起来一切正常，唯独「点头像没有任何反应」。
 *
 * 所以这里把 index.html 解析成一棵够用的假 DOM，按 <script> 的顺序执行
 * styles.js / auth-rules.js / api.js / auth.js / app.js，再派发 click。
 * 不联网、不带浏览器，但足以照出「绑定丢了 / 抛错 / 弹窗没开」这三类问题。
 *
 * 运行：node test/boot.test.js
 */

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { eq, ok, not, has, group, report } = require('./harness.js');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const html = read('public/index.html');

/* ── 1. 解析 HTML 成一棵树 ─────────────────────────────── */

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);

class El {
  constructor(tag, attrs, parent) {
    this.tag = tag;
    this.attrs = attrs || {};
    this.parentNode = parent || null;
    this.children = [];
    this.listeners = {};
    this._text = '';
    this.style = { setProperty() {}, removeProperty() {} };
  }
  get id() { return this.attrs.id || ''; }
  get className() { return this.attrs.class || ''; }
  set className(v) { this.attrs.class = String(v); }
  get classList() {
    const self = this;
    const list = () => (self.attrs.class || '').split(/\s+/).filter(Boolean);
    return {
      add(...cs) { const s = new Set(list()); cs.forEach((c) => s.add(c)); self.attrs.class = [...s].join(' '); },
      remove(...cs) { const s = new Set(list()); cs.forEach((c) => s.delete(c)); self.attrs.class = [...s].join(' '); },
      contains(c) { return list().includes(c); },
      toggle(c, force) {
        const want = force === undefined ? !list().includes(c) : force;
        if (want) this.add(c);
        else this.remove(c);
        return want;
      },
    };
  }
  get dataset() {
    const key = (k) => 'data-' + String(k).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
    const self = this;
    return new Proxy({}, {
      get: (_, k) => self.attrs[key(k)],
      set: (_, k, v) => { self.attrs[key(k)] = String(v); return true; },
      has: (_, k) => self.attrs[key(k)] !== undefined,
    });
  }
  get hidden() { return Object.prototype.hasOwnProperty.call(this.attrs, 'hidden'); }
  set hidden(v) { if (v) this.attrs.hidden = ''; else delete this.attrs.hidden; }
  get disabled() { return Object.prototype.hasOwnProperty.call(this.attrs, 'disabled'); }
  set disabled(v) { if (v) this.attrs.disabled = ''; else delete this.attrs.disabled; }
  get title() { return this.attrs.title || ''; }
  set title(v) { this.attrs.title = String(v); }
  get value() { return this._value !== undefined ? this._value : this.attrs.value || ''; }
  set value(v) { this._value = String(v); }
  get checked() { return this._checked !== undefined ? this._checked : Object.prototype.hasOwnProperty.call(this.attrs, 'checked'); }
  set checked(v) { this._checked = Boolean(v); }
  get textContent() { return this.children.length ? this._text + this.children.map((c) => c.textContent).join('') : this._text; }
  set textContent(v) { this.children.forEach((c) => { c.parentNode = null; }); this.children = []; this._text = String(v); }
  get innerHTML() { return this._html !== undefined ? this._html : this.textContent; }
  set innerHTML(v) { this._html = String(v); this.children.forEach((c) => { c.parentNode = null; }); this.children = []; this._text = ''; }
  getAttribute(n) { return this.attrs[n] === undefined ? null : this.attrs[n]; }
  setAttribute(n, v) { this.attrs[n] = String(v); }
  removeAttribute(n) { delete this.attrs[n]; }
  hasAttribute(n) { return this.attrs[n] !== undefined; }
  get firstChild() { return this.children[0] || null; }
  appendChild(c) { c.parentNode = this; this.children.push(c); return c; }
  removeChild(c) { this.children = this.children.filter((x) => x !== c); return c; }
  insertBefore(c, ref) { const i = this.children.indexOf(ref); c.parentNode = this; if (i < 0) this.children.push(c); else this.children.splice(i, 0, c); return c; }
  append(...nodes) { nodes.forEach((n) => this.appendChild(n)); }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  contains(n) { let p = n; while (p) { if (p === this) return true; p = p.parentNode; } return false; }
  focus() { doc.activeElement = this; }
  blur() {}
  select() {}
  click() { this.dispatch('click'); }
  scrollIntoView() {}
  closest(sel) { let n = this; while (n && n !== docRoot) { if (matches(n, sel)) return n; n = n.parentNode; } return null; }
  matches(sel) { return matches(this, sel); }
  querySelector(sel) { return search(this, sel)[0] || null; }
  querySelectorAll(sel) { return search(this, sel); }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
  removeEventListener(type, fn) { if (this.listeners[type]) this.listeners[type] = this.listeners[type].filter((f) => f !== fn); }
  dispatch(type, extra) {
    const ev = Object.assign({ type, target: this, currentTarget: this, preventDefault() {}, stopPropagation() {} }, extra || {});
    const chain = [];
    for (let n = this; n; n = n.parentNode) chain.push(n);
    for (const node of chain) {
      ev.currentTarget = node;
      (node.listeners[type] || []).slice().forEach((fn) => fn.call(node, ev));
    }
    return ev;
  }
}
// reset() 只给 <form>：这正是浏览器的事实，也是重名 id 那个坑的照妖镜
class FormEl extends El {}
FormEl.prototype.reset = function reset() {
  this.resetCount = (this.resetCount || 0) + 1;
  this.querySelectorAll('input').forEach((input) => { input.value = ''; input.checked = false; });
};

/* ── 2. 够用的选择器 ──────────────────────────────────── */

function compounds(sel) {
  const parts = [];
  const re = /([#.])?([A-Za-z0-9_-]+)|\[([A-Za-z0-9_-]+)(?:="([^"]*)")?\]/g;
  let m;
  while ((m = re.exec(sel))) {
    // 先拷出来：谓词是延迟执行的，直接闭包 m 的话循环结束后就全是 null 了
    const kind = m[1];
    const name = m[2];
    const attr = m[3];
    const want = m[4];
    if (kind === '#') parts.push((n) => n.id === name);
    else if (kind === '.') parts.push((n) => n.classList.contains(name));
    else if (attr) parts.push((n) => (want === undefined ? n.attrs[attr] !== undefined : n.attrs[attr] === want));
    else parts.push((n) => n.tag === String(name).toLowerCase());
  }
  return parts;
}
function matches(node, sel) {
  return String(sel).split(',').some((groupSel) => {
    const chain = groupSel.trim().split(/\s+/).filter(Boolean);
    if (!chain.length || !compounds(chain[chain.length - 1]).every((f) => f(node))) return false;
    let anc = node.parentNode;
    for (let i = chain.length - 2; i >= 0; i--) {
      const want = compounds(chain[i]);
      let found = null;
      while (anc) { if (want.every((f) => f(anc))) { found = anc; break; } anc = anc.parentNode; }
      if (!found) return false;
      anc = found.parentNode;
    }
    return true;
  });
}
function search(root, sel) {
  const hits = [];
  const walk = (node) => node.children.forEach((c) => { if (matches(c, sel)) hits.push(c); walk(c); });
  walk(root);
  return hits;
}

/* ── 3. 建树 ──────────────────────────────────────────── */

const docRoot = new El('#document', {}, null);
{
  const stack = [];
  const re = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9-]+)\s*>|<([a-zA-Z0-9-]+)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g;
  let m;
  while ((m = re.exec(html))) {
    if (m[1]) {
      for (let i = stack.length - 1; i >= 0; i--) { if (stack[i].tag === m[1]) { stack.length = i; break; } }
    } else if (m[2]) {
      const tag = m[2].toLowerCase();
      const attrs = {};
      const ar = /([A-Za-z0-9_:-]+)(?:="([^"]*)")?/g;
      let a;
      while ((a = ar.exec(m[3] || ''))) attrs[a[1]] = a[2] === undefined ? '' : a[2];
      const parent = stack.length ? stack[stack.length - 1] : docRoot;
      const node = tag === 'form' ? new FormEl(tag, attrs, parent) : new El(tag, attrs, parent);
      parent.children.push(node);
      if (!(m[4] === '/' || VOID.has(tag))) stack.push(node);
    }
  }
}

const doc = {
  activeElement: null,
  listeners: {},
  documentElement: docRoot,
  readyState: 'complete',
  get body() { return search(docRoot, 'body')[0] || docRoot; },
  querySelector: (sel) => search(docRoot, sel)[0] || null,
  querySelectorAll: (sel) => search(docRoot, sel),
  getElementById: (id) => search(docRoot, '#' + id)[0] || null,
  createElement: (tag) => new El(tag, {}, null),
  createTextNode: (t) => { const n = new El('#text', {}, null); n._text = t; return n; },
  addEventListener(type, fn) { (doc.listeners[type] = doc.listeners[type] || []).push(fn); },
  dispatch(type, extra) {
    const ev = Object.assign({ type, target: doc.body, preventDefault() {}, stopPropagation() {} }, extra || {});
    (doc.listeners[type] || []).slice().forEach((fn) => fn(ev));
    return ev;
  },
};

/* ── 4. 浏览器 API 桩（不联网） ───────────────────────── */

const storage = new Map();
const winListeners = {};
const win = {
  location: { hash: '', href: 'http://127.0.0.1:5270/', search: '', pathname: '/' },
  history: { replaceState() {}, pushState() {} },
  localStorage: {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  },
  devicePixelRatio: 1,
  innerWidth: 1440,
  innerHeight: 900,
  addEventListener(type, fn) { (winListeners[type] = winListeners[type] || []).push(fn); },
  removeEventListener() {},
  dispatch(type, extra) {
    const ev = Object.assign({ type, target: doc.body, preventDefault() {}, stopPropagation() {} }, extra || {});
    (winListeners[type] || []).slice().forEach((fn) => fn(ev));
    return ev;
  },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {} }),
  getComputedStyle: () => ({ getPropertyValue: () => '', gridTemplateColumns: '' }),
  requestAnimationFrame: (fn) => setTimeout(fn, 0),
  cancelAnimationFrame: (id) => clearTimeout(id),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
  fetch: () => Promise.reject(new Error('boot.test：故意不联网')),
  URL,
  URLSearchParams,
  Blob: class {},
  FileReader: class { readAsDataURL() {} },
  navigator: { userAgent: 'boot.test', clipboard: { writeText: async () => {} } },
  console,
};
// 浏览器里 window === globalThis；样式表挂在 globalThis 上，所以这里必须一致
const GLOBALS = {
  document: doc,
  location: win.location,
  localStorage: win.localStorage,
  matchMedia: win.matchMedia,
  fetch: win.fetch,
  ResizeObserver: win.ResizeObserver,
  IntersectionObserver: win.IntersectionObserver,
  getComputedStyle: win.getComputedStyle,
  requestAnimationFrame: win.requestAnimationFrame,
  cancelAnimationFrame: win.cancelAnimationFrame,
  addEventListener: win.addEventListener,
  removeEventListener: win.removeEventListener,
  innerWidth: 1440,
  innerHeight: 900,
  devicePixelRatio: 1,
  URL,
  URLSearchParams,
  Blob: win.Blob,
  FileReader: win.FileReader,
  console,
};
for (const [k, v] of Object.entries(GLOBALS)) {
  Object.defineProperty(globalThis, k, { value: v, writable: true, configurable: true });
}
Object.defineProperty(globalThis, 'window', { value: globalThis, writable: true, configurable: true });
Object.defineProperty(globalThis, 'navigator', { value: win.navigator, writable: true, configurable: true });

/* ── 5. 按页面顺序加载，并记录抛错 ────────────────────── */

const SCRIPT_ORDER = ['/lib/styles.js', '/lib/auth-rules.js', '/js/api.js', '/js/auth.js', '/js/app.js'];
const loaded = [];
const loadErrors = [];

// 顺序必须和 index.html 里 <script> 的先后一致（后面两个依赖前面）
const declared = [...html.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]);

// URL → 磁盘文件：/lib/* 是前后端共用的那几份（在仓库根目录），其余都在 public/ 下。
// 和 server.js 的 SHARED_FILES 是同一套映射。
const resolveScript = (src) =>
  src.startsWith('/lib/') ? path.join(ROOT, src.slice(1)) : path.join(ROOT, 'public', src.slice(1));

for (const src of declared) {
  try {
    vm.runInThisContext(fs.readFileSync(resolveScript(src), 'utf8'), { filename: src });
    loaded.push(src);
  } catch (err) {
    loadErrors.push(`${src}: ${err.message}`);
  }
}

const Auth = globalThis.LanShaiAuth;
const el = (id) => doc.getElementById(id);
const clickChip = () => el('account-chip').dispatch('click');

(async function main() {
  console.log('页面装配');

  await group('<script> 顺序和预期一致（共用模块在前，app.js 在最后）', () => {
    eq(declared, SCRIPT_ORDER, 'index.html 的脚本顺序没被打乱');
    eq(loadErrors, [], '每个脚本都能执行完，没有抛错');
    eq(loaded.length, SCRIPT_ORDER.length, '全部加载');
    ok(globalThis.LanShaiStyles, 'styles.js 挂到了全局');
    ok(globalThis.LanShaiAuthRules, 'auth-rules.js 挂到了全局');
    ok(globalThis.LanShai, 'api.js 挂到了全局');
    ok(Auth, 'auth.js 挂到了全局');
  });

  await group('页头的按钮都真的挂上了监听（挂不上=点了没反应）', () => {
    for (const id of ['account-chip', 'open-history', 'open-community', 'generate', 'verify-model', 'optimize']) {
      const node = el(id);
      ok(node, `#${id} 存在`);
      ok((node.listeners.click || []).length > 0, `#${id} 绑了 click`);
    }
    ok((doc.listeners.keydown || []).length > 0, '键盘 Esc 链也绑上了');
  });

  await group('点头像：登录框真的打开了，而且没抛错', () => {
    eq(el('auth-dialog').hidden, true, '一开始是关着的');
    let err = null;
    try { clickChip(); } catch (e) { err = e; }
    eq(err, null, '点击过程没有抛异常');
    eq(el('auth-dialog').hidden, false, '★ 对话框打开了（不是「点了没反应」）');
    eq(el('auth-title').textContent, '登录', '默认就是「登录」');
    eq(el('auth-signed-out').hidden, false, '登录/注册那块露出来');
    eq(el('auth-signed-in').hidden, true, '账号面板还藏着');
  });

  await group('Esc 关掉对话框', () => {
    doc.dispatch('keydown', { key: 'Escape' });
    eq(el('auth-dialog').hidden, true, 'Esc 能关');
  });

  await group('重复打开不会残留状态，也不会越来越少点什么', () => {
    clickChip();
    eq(el('auth-dialog').hidden, false, '第二次也能打开');
    eq(el('auth-change-form').resetCount >= 1, true, '顺手把改密码表单清了');
    eq(typeof el('auth-password').reset, 'undefined', '#auth-password 是输入框，不是表单（重名会在这里炸）');
  });

  await group('登录之后再点头像：看到的是「我的账号」，不是登录框', () => {
    Auth.state.user = { id: 'u_1', name: '小飞', createdAt: '2026-11-23T09:00:00.000Z' };
    Auth.state.owner = 'u_1';
    Auth.close();
    let err = null;
    try { clickChip(); } catch (e) { err = e; }
    eq(err, null, '没抛错');
    eq(el('auth-dialog').hidden, false, '打开了');
    eq(el('auth-title').textContent, '我的账号', '标题换成「我的账号」');
    eq(el('auth-signed-out').hidden, true, '登录框藏起来');
    eq(el('auth-signed-in').hidden, false, '账号面板露出来');
    has(el('auth-current').innerHTML, '小飞', '写着是谁');
    has(el('auth-current').innerHTML, 'auth__who-avatar', '有首字母头像');
    Auth.state.user = null;
    Auth.state.owner = 'local';
  });

  await group('「关闭」按钮真的能关（事件委托挂在 document 上）', () => {
    Auth.close();
    clickChip();
    eq(el('auth-dialog').hidden, false, '先打开');
    const closeBtn = el('auth-dialog').querySelectorAll('[data-close="auth"]')[0];
    ok(closeBtn, '对话框里有 data-close="auth" 的关闭件');
    doc.dispatch('click', { target: closeBtn });
    eq(el('auth-dialog').hidden, true, '点了就关');
  });

  await group('点「注册 / 登录」这两个 tab：标题换了，输入也清了', () => {
    clickChip();
    el('auth-name').value = '小飞';
    el('auth-password').value = 'hunter2hunter2';
    el('auth-tab-register').dispatch('click');
    eq(el('auth-title').textContent, '注册一个账号', '切到注册');
    eq(el('auth-name').value, '', '名字被清空（不会把登录的账号带到注册框）');
    eq(el('auth-password').value, '', '密码也被清空');
    el('auth-name').value = '阿蓝';
    el('auth-tab-login').dispatch('click');
    eq(el('auth-title').textContent, '登录', '切回登录');
    eq(el('auth-name').value, '', '反向切换同样清空');
    Auth.close();
  });

  await group('三个表单都是真 <form>，#auth-password 那个输入框不是', () => {
    for (const id of ['auth-form', 'auth-recover', 'auth-change-form']) {
      eq(el(id).tag, 'form', `#${id} 是 <form>（能 reset、回车能提交）`);
      eq(typeof el(id).reset, 'function', `#${id} 有 reset()`);
    }
    eq(el('auth-password').tag, 'input', '#auth-password 是登录框的密码输入框');
    eq(typeof el('auth-password').reset, 'undefined', '它没有 reset() —— 谁把它当表单用，上面那组就会炸');
  });

  report('boot');
})();
