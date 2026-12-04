/*!
 * 界面小工具（js/ui.js）
 *
 * 视图层要的公共件：造元素、弹提示、弹确认框、答题卡、格式化。
 * 不引框架的理由和仓库里其它项目一致 —— 页面就这几个，手写 DOM 反而更好调试。
 */
(function () {
  'use strict';

  const TYPE_LABEL = {
    single: '单选题',
    multiple: '多选题',
    indef: '不定项选择题',
    judge: '判断题',
    fill: '填空题',
    short: '简答题',
    essay: '论述题',
  };

  const TYPE_TAG_CLASS = {
    single: 'tag-blue',
    multiple: 'tag-blue',
    indef: 'tag-blue',
    judge: 'tag-gold',
    fill: 'tag-jade',
    short: 'tag',
    essay: 'tag',
  };

  /* ── 元素 ─────────────────────────────────────────────── */

  /**
   * 造元素：h('div', {class:'x', on:{click: fn}, dataset:{id:1}}, [子元素或字符串])
   */
  function h(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [key, value] of Object.entries(attrs)) {
        if (value === undefined || value === null || value === false) continue;
        if (key === 'class') node.className = value;
        else if (key === 'html') node.innerHTML = value;
        else if (key === 'text') node.textContent = value;
        else if (key === 'dataset') Object.assign(node.dataset, value);
        else if (key === 'style' && typeof value === 'object') {
          for (const [name, raw] of Object.entries(value)) {
            // CSS 自定义属性（--pct 这种）不能当普通属性赋值，必须走 setProperty
            if (name.startsWith('--')) node.style.setProperty(name, String(raw));
            else node.style[name] = raw;
          }
        }
        else if (key === 'on') {
          for (const [name, handler] of Object.entries(value)) {
            if (typeof handler === 'function') node.addEventListener(name, handler);
          }
        } else if (key in node && key !== 'list' && key !== 'form') {
          try {
            node[key] = value;
          } catch {
            node.setAttribute(key, value);
          }
        } else node.setAttribute(key, value);
      }
    }
    append(node, children);
    return node;
  }

  function append(node, children) {
    if (children === undefined || children === null || children === false) return node;
    if (Array.isArray(children)) {
      for (const child of children) append(node, child);
      return node;
    }
    node.appendChild(children instanceof Node ? children : document.createTextNode(String(children)));
    return node;
  }

  /** HTML 字符串 → 元素（只用于我们自己写的固定模板） */
  function el(html) {
    const box = document.createElement('div');
    box.innerHTML = String(html).trim();
    return box.firstElementChild || box;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
    return node;
  }

  function esc(text) {
    return String(text == null ? '' : text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /** 题干渲染：文字全转义，只放行 http(s) / data:image 的 <img> */
  function formatStem(text) {
    const raw = String(text == null ? '' : text);
    const out = [];
    const re = /<img\s+[^>]*?src\s*=\s*(["'])(.*?)\1[^>]*>/gi;
    let last = 0;
    let m;
    while ((m = re.exec(raw)) !== null) {
      out.push(esc(raw.slice(last, m.index)));
      const src = String(m[2] || '').trim();
      if (/^(https?:\/\/|data:image\/[a-z0-9.+-]+;base64,)/i.test(src)) {
        out.push(`<img src="${esc(src)}" alt="题目图片" loading="lazy">`);
      } else {
        out.push('<span class="muted">［图片］</span>');
      }
      last = m.index + m[0].length;
    }
    out.push(esc(raw.slice(last)));
    return out.join('');
  }

  /* ── 格式化 ───────────────────────────────────────────── */

  function typeLabel(type) {
    return TYPE_LABEL[type] || '试题';
  }

  function typeTag(type) {
    return `<span class="tag ${TYPE_TAG_CLASS[type] || 'tag'}">${esc(typeLabel(type))}</span>`;
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function fmtDate(iso, withTime) {
    if (!iso) return '—';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '—';
    const base = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
    return withTime ? `${base} ${pad2(date.getHours())}:${pad2(date.getMinutes())}` : base;
  }

  function fmtDuration(seconds) {
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    const hh = Math.floor(total / 3600);
    const mm = Math.floor((total % 3600) / 60);
    const ss = total % 60;
    return hh > 0 ? `${hh}:${pad2(mm)}:${pad2(ss)}` : `${pad2(mm)}:${pad2(ss)}`;
  }

  function fmtClock(seconds) {
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    const mm = Math.floor(total / 60);
    const ss = total % 60;
    return `${pad2(mm)}:${pad2(ss)}`;
  }

  function fmtNumber(value) {
    const n = Number(value) || 0;
    return n.toLocaleString('zh-CN');
  }

  function fmtScore(value) {
    const n = Number(value) || 0;
    return Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0$/, '');
  }

  function relativeTime(iso) {
    if (!iso) return '';
    const diff = Date.now() - new Date(iso).getTime();
    if (!Number.isFinite(diff)) return '';
    const min = Math.round(diff / 60000);
    if (min < 1) return '刚刚';
    if (min < 60) return `${min} 分钟前`;
    const hour = Math.round(min / 60);
    if (hour < 24) return `${hour} 小时前`;
    const day = Math.round(hour / 24);
    if (day < 30) return `${day} 天前`;
    return fmtDate(iso);
  }

  /** 选择题/判断题的答案文字 */
  function answerLabel(question) {
    if (!question) return '';
    const keys = Array.isArray(question.answer) ? question.answer : [];
    if (['single', 'multiple', 'indef', 'judge'].includes(question.type)) {
      if (question.type === 'judge' && Array.isArray(question.options)) {
        const hit = question.options.find((o) => o.key === keys[0]);
        if (hit) return hit.text;
      }
      return keys.join('、') || String(question.answerRaw || '');
    }
    if (question.type === 'fill') return keys.join('；');
    return keys.join('\n') || String(question.answerRaw || '');
  }

  function keysLabel(keys) {
    return (Array.isArray(keys) ? keys : []).join('、');
  }

  function escapeSelector(value) {
    return String(value).replace(/([^\w-])/g, '\\$1');
  }

  /* ── Toast ────────────────────────────────────────────── */

  let toastTimer = null;

  function toast(message, kind = '') {
    const host = document.getElementById('toast-host');
    if (!host) return;
    const node = h('div', { class: `toast${kind ? ` is-${kind}` : ''}`, text: String(message) });
    host.appendChild(node);
    const remove = () => {
      node.classList.add('leaving');
      setTimeout(() => node.remove(), 200);
    };
    setTimeout(remove, kind === 'warn' ? 4200 : 2600);
    if (toastTimer) clearTimeout(toastTimer);
  }

  /* ── Modal ────────────────────────────────────────────── */

  let modalCloser = null;

  /**
   * 通用弹窗。返回 Promise，resolve 的值来自点击的那个按钮（cancel → null）。
   *
   * beforeAction：点按钮时先过一道异步检查（登录表单要用：密码错了不能关窗，
   * 得把错误留在窗口里让人改）。返回 true 才关窗；返回字符串则当成错误提示显示出来并留在原地。
   *
   * @param {{title: string, body: Node|string, actions?: {label:string, value:any, kind?:string, autoFocus?:boolean}[], wide?: boolean, beforeAction?: (value:any)=>Promise<boolean|string>|boolean|string}} spec
   */
  function modal(spec = {}) {
    const host = document.getElementById('modal-host');
    if (!host) return Promise.resolve(null);

    if (modalCloser) modalCloser(null);
    host.hidden = false;
    clear(host);

    const box = h('div', { class: `modal${spec.wide ? ' modal-wide' : ''}`, role: 'dialog', 'aria-modal': 'true', 'aria-label': spec.title || '对话框' });
    const head = h('div', { class: 'modal-head' }, [
      h('h3', { text: spec.title || '' }),
      h('button', { class: 'modal-close', type: 'button', 'aria-label': '关闭', text: '×', on: { click: () => close(null) } }),
    ]);
    const body = h('div', { class: 'modal-body' });
    append(body, typeof spec.body === 'string' ? el(`<div>${spec.body}</div>`) : spec.body);
    const foot = h('div', { class: 'modal-foot' });
    const errorLine = h('p', { class: 'modal-error', hidden: true });

    const showError = (message) => {
      if (!message) {
        errorLine.hidden = true;
        return;
      }
      errorLine.hidden = false;
      errorLine.textContent = message;
    };

    const actionNodes = (spec.actions || [{ label: '知道了', value: true }]).map((action) => {
      const cls = action.kind === 'primary' ? 'btn btn-primary' : action.kind === 'seal' ? 'btn btn-seal' : 'btn';
      const node = h('button', {
        class: cls,
        type: 'button',
        text: action.label,
        on: {
          click: async () => {
            const value = action.value === undefined ? action.label : action.value;
            if (typeof spec.beforeAction === 'function') {
              node.dataset.loading = '1';
              node.disabled = true;
              let verdict;
              try {
                verdict = await spec.beforeAction(value);
              } finally {
                node.dataset.loading = '0';
                node.disabled = false;
              }
              if (verdict !== true) {
                showError(typeof verdict === 'string' ? verdict : '');
                return;
              }
            }
            close(value);
          },
        },
      });
      return node;
    });
    actionNodes.forEach((node) => foot.appendChild(node));

    box.appendChild(head);
    box.appendChild(body);
    if ((spec.actions || []).length !== 0) {
      foot.appendChild(errorLine);
      box.appendChild(foot);
    }
    host.appendChild(box);

    const previousFocus = document.activeElement;
    const onKey = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        close(null);
      }
    };
    document.addEventListener('keydown', onKey);

    const firstInput = box.querySelector('input, textarea, select');
    const autofocus = (spec.actions || []).findIndex((a) => a.autoFocus);
    if (firstInput) firstInput.focus();
    else if (autofocus >= 0 && actionNodes[autofocus]) actionNodes[autofocus].focus();
    else if (actionNodes.length) actionNodes[actionNodes.length - 1].focus();

    function close(value) {
      document.removeEventListener('keydown', onKey);
      host.hidden = true;
      clear(host);
      modalCloser = null;
      if (previousFocus && typeof previousFocus.focus === 'function') previousFocus.focus();
      resolve(value);
    }
    let resolve;
    const promise = new Promise((r) => {
      resolve = r;
    });
    modalCloser = close;
    return promise;
  }

  function confirmDialog({ title = '确认一下', message, okText = '确定', cancelText = '取消', danger = false } = {}) {
    return modal({
      title,
      body: h('p', { class: 'soft', style: { lineHeight: '1.8', fontSize: '13.5px' }, text: message || '' }),
      actions: [
        { label: cancelText, value: false },
        { label: okText, value: true, kind: danger ? 'seal' : 'primary' },
      ],
    }).then((v) => v === true);
  }

  function promptDialog({ title = '输入', label = '', value = '', placeholder = '', okText = '保存', multiline = false } = {}) {
    const input = multiline
      ? h('textarea', { class: 'textarea', placeholder, style: { minHeight: '120px' } })
      : h('input', { class: 'input', placeholder });
    input.value = value;
    const body = h('div', { class: 'field' }, [label ? h('label', { text: label }) : null, input]);
    return modal({
      title,
      body,
      actions: [
        { label: '取消', value: null },
        { label: okText, value: 'ok', kind: 'primary' },
      ],
    }).then((v) => (v === 'ok' ? input.value : null));
  }

  /* ── 答题卡 ───────────────────────────────────────────── */

  /**
   * 机读卡样式的答题卡。
   * @param {{total:number, current:number, states:string[], onJump:(index:number)=>void, title?:string, meta?:string}} spec
   */
  function answerSheet(spec) {
    const { total, current, states = [], onJump } = spec;
    const sheet = h('section', { class: 'sheet', 'aria-label': '答题卡' });

    const answered = states.filter((s) => s && s !== 'blank').length;
    const head = h('div', { class: 'sheet-head' }, [
      h('h3', null, [h('span', { text: spec.title || '答题卡' }), h('span', { class: 'stamp', text: spec.stampLabel || '朱卷' })]),
      h('span', { class: 'hd-meta', text: spec.meta || `已答 ${answered}/${total}` }),
    ]);
    sheet.appendChild(head);

    const body = h('div', { class: 'sheet-body' });
    const grid = h('div', { class: 'sheet-grid' });
    for (let i = 0; i < total; i += 1) {
      const state = states[i] || 'blank';
      const cell = h('button', {
        class: `sheet-cell is-${state}${i === current ? ' is-current' : ''}`,
        type: 'button',
        text: String(i + 1),
        title: `第 ${i + 1} 题${state === 'correct' ? '（答对）' : state === 'wrong' ? '（答错）' : state === 'partial' ? '（部分对）' : state === 'answered' ? '（已答）' : '（未答）'}`,
        'aria-current': i === current ? 'true' : 'false',
        on: { click: () => onJump && onJump(i) },
      });
      grid.appendChild(cell);
    }
    body.appendChild(grid);

    body.appendChild(
      h('div', { class: 'sheet-legend' }, [
        h('span', null, [h('i', { style: { background: '#fff', border: '1px solid var(--line)' } }), '未答']),
        h('span', null, [h('i', { style: { background: '#e8efff', border: '1px solid #c3d6ff' } }), '已答']),
        h('span', null, [h('i', { style: { background: 'var(--jade)' } }), '答对']),
        h('span', null, [h('i', { style: { background: 'var(--seal)' } }), '答错']),
      ]),
    );

    sheet.appendChild(body);
    return sheet;
  }

  /**
   * 答题卡重建之后该滚到哪儿（纯计算，方便测试）。
   * @returns {number|null} null 表示「当前题号本来就看得见，不用动」
   */
  function sheetScrollTarget({ scrollTop = 0, gridTop, gridBottom, cellTop, cellBottom }) {
    const pad = 6;
    if (cellTop < gridTop) return Math.max(0, scrollTop - (gridTop - cellTop) - pad);
    if (cellBottom > gridBottom) return scrollTop + (cellBottom - gridBottom) + pad;
    return null;
  }

  /**
   * 答题卡是整块重建的（题目状态一变就重绘），重建意味着 `.sheet-grid` 这个滚动容器
   * 也是新的 —— 滚动条必然回到顶部。用户点第 209 题的格子，题目切过去了，
   * 答题卡却显示第 1~42 题，看着就像「又跳回第一题」。
   * 所以重建后要：还原滚动位置 + 保证当前题号那块格子可见。
   */
  function restoreSheetScroll(host, previousTop) {
    if (!host) return;
    const grid = host.querySelector('.sheet-grid');
    if (!grid) return;
    if (typeof previousTop === 'number' && previousTop > 0) grid.scrollTop = previousTop;

    const cell = grid.querySelector('.sheet-cell.is-current');
    if (!cell || typeof grid.getBoundingClientRect !== 'function') return;
    const gridRect = grid.getBoundingClientRect();
    const cellRect = cell.getBoundingClientRect();
    // 没有布局信息（例如无头 DOM）就直接跳过
    if (!gridRect.height && !gridRect.width) return;

    const target = sheetScrollTarget({
      scrollTop: grid.scrollTop || 0,
      gridTop: gridRect.top,
      gridBottom: gridRect.bottom,
      cellTop: cellRect.top,
      cellBottom: cellRect.bottom,
    });
    if (target !== null) grid.scrollTop = target;
  }

  /* ── 存储 ─────────────────────────────────────────────── */

  const PREFIX = 'zhujuan.';

  /**
   * 偏好记在「谁的名字」下面。
   *
   * 为什么必须按账号分开：同一个浏览器，A 和 B 只是先后登录。如果偏好共用一个键，
   * A 设的「乱序」在 B 登录后照样生效 —— 对 B 来说那不是他的偏好，是别人的。
   * 身份归 js/auth.js 管，这里**在读的那一刻**才去问（ui.js 比 auth.js 先加载，
   * 加载时问会永远拿到 guest）。
   */
  function prefScope() {
    const auth = typeof window !== 'undefined' ? window.Auth : null;
    if (auth && typeof auth.scopeKey === 'function') return auth.scopeKey();
    return 'guest';
  }

  /** 纯键拼接，单独拆出来是为了能脱离浏览器测 */
  function scopedKey(base, scope) {
    return `${base}@${scope}`;
  }

  const storage = {
    get(key, fallback = null) {
      try {
        const raw = localStorage.getItem(PREFIX + key);
        if (raw == null) return fallback;
        return JSON.parse(raw);
      } catch {
        return fallback;
      }
    },
    set(key, value) {
      try {
        localStorage.setItem(PREFIX + key, JSON.stringify(value));
      } catch {
        /* 隐私模式下写不进去，不影响使用 */
      }
    },
    remove(key) {
      try {
        localStorage.removeItem(PREFIX + key);
      } catch {
        /* 同上 */
      }
    },

    /**
     * 按账号隔离的偏好：练习设置、护眼模式、最近打开的题库。
     * 游客一个共用档（'guest'），每个登录账号各一档（'u_<id>'）。
     *
     * 为什么要隔离：同一个浏览器上 A 和 B 先后登录，共用一份偏好就等于
     * 「A 的乱序串到 B 头上」。这不是小毛病 —— 用户会以为账号没生效。
     */
    prefKey(base) {
      return scopedKey(base, prefScope());
    },

    pref: {
      /** 当前这档是谁的，方便排查（游客是 'guest'） */
      scope: prefScope,
      get(base, fallback = null) {
        return storage.get(scopedKey(base, prefScope()), fallback);
      },
      set(base, value) {
        storage.set(scopedKey(base, prefScope()), value);
      },
      remove(base) {
        storage.remove(scopedKey(base, prefScope()));
      },
      /**
       * 老版本（还没有账号的时候）把偏好存在不分账号的键上，现在这些值归「游客」。
       * 搬一次，别让人白设一遍。
       *
       * **刻意不搬给登录账号**：搬了就等于把同一份偏好复制给每个账号，
       * 又变成「A 和 B 一样」了 —— 而这正是要解决的问题。
       */
      migrateLegacy(pairs) {
        for (const [from, to] of pairs) {
          const target = scopedKey(to, 'guest');
          if (storage.get(target, null) !== null) continue;
          const legacy = storage.get(from, null);
          if (legacy !== null) storage.set(target, legacy);
        }
      },
    },

    session: {
      get(key, fallback = null) {
        try {
          const raw = sessionStorage.getItem(PREFIX + key);
          if (raw == null) return fallback;
          return JSON.parse(raw);
        } catch {
          return fallback;
        }
      },
      set(key, value) {
        try {
          sessionStorage.setItem(PREFIX + key, JSON.stringify(value));
        } catch {
          /* 大试卷可能超配额，接受降级：刷新就丢 */
        }
      },
      remove(key) {
        try {
          sessionStorage.removeItem(PREFIX + key);
        } catch {
          /* 忽略 */
        }
      },
    },
  };

  /* ── 杂项 ─────────────────────────────────────────────── */

  /**
   * 现在是不是「正在答题」的页面（练习页 / 考试作答页）。
   *
   * 只认路由，不认 DOM 上的状态类：退出登录要靠它决定「要不要先问一句」，
   * 而这一步不能赌某个 CSS 类有没有被加上 —— 路由是唯一的事实。
   */
  function isAnsweringHash(hash) {
    const path = String(hash == null ? '' : hash).replace(/^#/, '').split('?')[0];
    return /\/practice\/?$/.test(path) || /\/exam\/run\/?$/.test(path);
  }

  /**
   * 从「上次练到哪」的记录里算出这次该落在第几题（练习页的「接着上次」用它）。
   *
   * 优先按题目 id 找：用户可能改了乱序设置、或者题库被追加/删过题，记下来的**序号**就不可信了，
   * 而 id 是可信的。找不到 id 再退回序号，并夹进当前范围。
   * 返回 -1 表示这份记录对这次练习没用（练习页据此不弹「接着上次」）。
   */
  function resumeIndex(saved, questions) {
    if (!saved || typeof saved !== 'object') return -1;
    const list = Array.isArray(questions) ? questions : [];
    if (!list.length) return -1;
    const qid = saved.qid ? String(saved.qid) : '';
    if (qid) {
      const at = list.findIndex((question) => question && String(question.id) === qid);
      if (at >= 0) return at;
    }
    const index = Number(saved.index);
    if (!Number.isFinite(index) || index < 0) return -1;
    return Math.min(Math.floor(index), list.length - 1);
  }

  function debounce(fn, wait = 240) {
    let timer = null;
    return function debounced(...args) {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => fn.apply(this, args), wait);
    };
  }

  function shuffle(list) {
    const out = list.slice();
    for (let i = out.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  }

  /** 成绩盖章动效：一次性、不给用户等待成本 */  function stamp(text) {
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const host = h('div', { class: 'stamp-hero' }, [h('div', { class: 'seal-big', text })]);
    document.body.appendChild(host);
    setTimeout(() => host.remove(), 1000);
  }

  /** 按钮 loading 壳：避免用户连点两次「交卷」 */
  async function withBusy(button, task) {
    if (!button) return task();
    if (button.dataset.loading === '1') return null;
    button.dataset.loading = '1';
    // 用 innerHTML 记原文：拖拽区里是元素，不是纯文本
    const original = button.innerHTML;
    button.textContent = '处理中…';
    try {
      return await task();
    } finally {
      button.dataset.loading = '0';
      button.innerHTML = original;
    }
  }

  function errorMessage(err) {
    if (!err) return '出错了';
    return err.message || String(err);
  }

  window.ui = {
    h,
    el,
    append,
    clear,
    esc,
    formatStem,
    typeLabel,
    typeTag,
    TYPE_LABEL,
    fmtDate,
    fmtDuration,
    fmtClock,
    fmtNumber,
    fmtScore,
    relativeTime,
    answerLabel,
    keysLabel,
    escapeSelector,
    toast,
    modal,
    confirmDialog,
    promptDialog,
    answerSheet,
    sheetScrollTarget,
    restoreSheetScroll,
    storage,
    prefScope,
    scopedKey,
    isAnsweringHash,
    resumeIndex,
    debounce,
    shuffle,
    stamp,
    withBusy,
    errorMessage,
  };
})();
