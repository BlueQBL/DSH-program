/*!
 * 前端入口（js/app.js）：hash 路由 + 外壳状态（导航高亮、全局搜索、护眼模式）
 *
 * 路由刻意做得又笨又直白：路径段手写匹配，出错就回首页。
 * 一个本地单用户的小工具，不需要路由库。
 */
(function () {
  'use strict';

  const { h, clear, toast, storage } = window.ui;
  const Views = window.Views || (window.Views = {});

  const LAST_BANK_KEY = 'lastBankId';
  const EYE_KEY = 'eyeCare';

  /**
   * 老版本（装账号之前）把偏好存在不分账号的键上。
   * 现在这些值归「游客」所有，启动时搬一次（`storage.pref.migrateLegacy` 里有说明）。
   */
  const LEGACY_PREFS = [
    ['practiceSettings.v3', 'practiceSettings.v4'], // 键换了版本号，值一起搬
    ['lastBankId', 'lastBankId'],
    ['eyeCare', 'eyeCare'],
  ];

  const state = {
    bankId: null,
    meta: null,
  };

  /* ── 路由解析 ─────────────────────────────────────────── */

  function parseHash() {
    const raw = String(location.hash || '').replace(/^#/, '');
    const [pathPart, queryPart] = raw.split('?');
    const path = pathPart || '/';
    const seg = path.split('/').filter(Boolean);
    return { path, seg, query: new URLSearchParams(queryPart || '') };
  }

  function go(hash) {
    const target = hash.startsWith('#') ? hash : `#${hash}`;
    if (location.hash === target) render();
    else location.hash = target;
  }

  /** 顶部导航与左栏的高亮：一个路由可能同时点亮两处 */
  function activeNav(seg) {
    const first = seg[0] || 'home';
    if (first === 'home') return 'home';
    if (first === 'banks' || first === 'upload') return first;
    if (first === 'about') return 'about';
    if (first === 'bank') {
      const tail = seg.slice(2);
      if (!tail.length) return 'banks';
      if (tail[0] === 'upload') return 'upload';
      if (tail[0] === 'manage') return 'manage';
      if (tail[0] === 'wrong') return 'wrong';
      if (tail[0] === 'history') return 'history';
      if (tail[0] === 'exam') return 'exam';
      if (tail[0] === 'practice') return 'banks';
      return 'banks';
    }
    return first;
  }

  function paintNav(seg) {
    const active = activeNav(seg);
    document.querySelectorAll('[data-nav]').forEach((node) => {
      const key = node.dataset.nav;
      const on = key === active || (active === 'upload' && key === 'upload');
      node.classList.toggle('is-active', on);
      if (on) node.setAttribute('aria-current', 'page');
      else node.removeAttribute('aria-current');
    });
  }

  /* ── 护眼模式 ─────────────────────────────────────────── */

  function applyEyeCare(on) {
    document.body.classList.toggle('eye-care', Boolean(on));
    storage.pref.set(EYE_KEY, Boolean(on));
  }

  /* ── 最近题库（顶部「模拟考试 / 错题本」要用） ────────── */

  function rememberBank(id) {
    if (!id) return;
    state.bankId = id;
    // 按账号记：A 最近打开的题库，B 登录后不该继承（那个库甚至可能对 B 不可见）
    storage.pref.set(LAST_BANK_KEY, id);
  }

  function lastBank() {
    return storage.pref.get(LAST_BANK_KEY, null);
  }

  /* ── 渲染 ─────────────────────────────────────────────── */

  let rendering = false;
  let pending = false;

  async function render() {
    if (rendering) {
      pending = true;
      return;
    }
    rendering = true;
    const main = document.getElementById('main');
    const { seg, query, path } = parseHash();

    // 上一个视图留下的监听器（键盘快捷键、定时器）先清掉，免得作用到已经离开的页面
    if (typeof window.__viewCleanup === 'function') {
      try {
        window.__viewCleanup();
      } catch (err) {
        console.warn('视图清理失败', err);
      }
    }
    window.__viewCleanup = null;

    paintNav(seg);
    document.body.classList.remove('mode-focus');

    const ctx = {
      seg,
      query,
      path,
      state,
      go,
      rememberBank,
      lastBank,
      applyEyeCare,
      eyeCare: () => document.body.classList.contains('eye-care'),
      setFocus(on) {
        document.body.classList.toggle('mode-focus', Boolean(on));
      },
    };

    let node = null;
    let viewError = null;
    try {
      node = await route(seg, query, ctx);
    } catch (err) {
      viewError = err;
    }

    clear(main);
    if (viewError) {
      console.error(viewError);
      /**
       * 404 时多给一句解释。
       * 服务端对「不属于你的题库」也回 404（故意的，免得成了探测器），
       * 但界面上只说「题库不存在」会把人带偏 —— 他明明看得见这个库，只是换了账号。
       * 游客能看到全部题库，所以「退出登录试试」在这台机器上是真的管用。
       */
      const maybeOwnedByOther = viewError && viewError.status === 404 && window.Auth && window.Auth.state.actor;
      main.appendChild(
        h('div', { class: 'card card-pad empty' }, [
          h('div', { class: 'empty-mark', text: '!' }),
          h('h3', { text: '这个页面没打开' }),
          h('p', { text: window.ui.errorMessage(viewError) }),
          maybeOwnedByOther
            ? h('p', {
                class: 'muted',
                style: { fontSize: '12.5px', maxWidth: '420px' },
                text: `也可能是这个题库不在「${window.Auth.state.actor.name}」名下 —— 游客能看到全部题库，退出登录就能看到它。`,
              })
            : null,
          h('a', { class: 'btn btn-primary', href: '#/banks', text: '回到我的题库' }),
        ].filter(Boolean)),
      );
    } else if (node) {
      main.appendChild(node);
    }

    main.focus({ preventScroll: true });
    window.scrollTo({ top: 0, behavior: 'auto' });

    rendering = false;
    if (pending) {
      pending = false;
      render();
    }
  }

  async function route(seg, query, ctx) {
    const first = seg[0] || 'home';

    if (first === 'home') return Views.home.render(ctx);
    if (first === 'banks') return Views.banks.render(ctx);
    if (first === 'upload') return Views.upload.render(ctx);
    if (first === 'about') return Views.about.render(ctx);

    if (first === 'recent') {
      const what = seg[1] || 'exam';
      const id = lastBank();
      if (!id) {
        toast('还没有打开过题库，先选一个题库', 'warn');
        go('#/banks');
        return null;
      }
      const suffix = what === 'exam' ? 'exam' : what === 'wrong' ? 'wrong' : what === 'favorite' ? 'practice?mode=favorite' : what === 'history' ? 'history' : 'manage';
      go(`#/bank/${id}/${suffix}`);
      return null;
    }

    if (first !== 'bank') {
      go('#/');
      return null;
    }

    const bankId = seg[1];
    if (!bankId) {
      go('#/banks');
      return null;
    }
    ctx.bankId = bankId;
    rememberBank(bankId);

    const tail = seg.slice(2);
    if (!tail.length) return Views.bank.render(ctx);
    if (tail[0] === 'upload') return Views.upload.render(ctx);
    if (tail[0] === 'practice') return Views.practice.render(ctx);
    if (tail[0] === 'wrong') return Views.wrong.render(ctx);
    if (tail[0] === 'manage') return Views.manage.render(ctx);
    if (tail[0] === 'history') return Views.history.render(ctx);
    if (tail[0] === 'exam') {
      const step = tail[1] || 'config';
      if (step === 'run') return Views.examRun.render(ctx);
      if (step === 'result') return Views.examResult.render(ctx);
      return Views.examConfig.render(ctx);
    }

    go(`#/bank/${bankId}`);
    return null;
  }

  /* ── 全局搜索 ─────────────────────────────────────────── */

  function wireSearch() {
    const input = document.getElementById('global-search');
    if (!input) return;
    input.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      const value = input.value.trim();
      if (!value) return;
      const { seg } = parseHash();
      if (seg[0] === 'banks') {
        const next = new URLSearchParams(location.hash.split('?')[1] || '');
        next.set('q', value);
        go(`#/banks?${next.toString()}`);
        window.dispatchEvent(new CustomEvent('banks:search', { detail: value }));
      } else {
        go(`#/banks?q=${encodeURIComponent(value)}`);
      }
    });
  }

  /* ── 双击 index.html（file://）时给个明确指引 ──────────── */

  function isFileProtocol() {
    return location.protocol === 'file:';
  }

  /**
   * 为什么 file:// 不能用：
   * 题库解析、答题记录、错题本全都落在本地服务（node server.js）的 data/ 目录里，
   * 浏览器直接打开文件没有权限读写它们；而且 Chrome 在 file:// 下连 IndexedDB 都禁掉。
   * 与其白屏或者报一堆 fetch 错误，不如直接告诉用户下一步该点什么。
   */
  function renderFileHint() {
    const main = document.getElementById('main');
    if (!main) return;
    clear(main);
    main.appendChild(
      h('section', { class: 'card card-pad', style: { maxWidth: '720px', margin: '40px auto' } }, [
        h('div', { class: 'empty', style: { padding: '20px 0' } }, [
          h('div', { class: 'empty-mark', text: '卷' }),
          h('h3', { text: '这个页面要配着本地服务一起用' }),
          h('p', {
            text: '题库文件是在本地服务里解析的，题库和答题记录也存在你电脑的 data/ 目录里 —— 浏览器直接双击打开 html 文件（file://）没有权限读写这些，所以功能跑不起来。',
          }),
          h('div', { style: { display: 'grid', gap: '10px', textAlign: 'left', width: '100%', maxWidth: '520px' } }, [
            h('div', { class: 'import-bar', style: { position: 'static' } }, [
              h('div', { class: 'import-bar-main' }, [
                h('span', { class: 'import-bar-mark', text: '1' }),
                h('div', null, [
                  h('strong', { text: '双击项目目录里的「启动考试模拟台.cmd」' }),
                  h('p', { class: 'muted', style: { fontSize: '12px', marginTop: '2px' }, text: '它会自动起服务并打开正确地址，不用敲任何命令。' }),
                ]),
              ]),
            ]),
            h('p', { class: 'muted', style: { fontSize: '12.5px', textAlign: 'center' }, text: '或者用命令行：node server.js（在 exam-sim 目录下）' }),
          ]),
          h('a', { class: 'btn btn-primary', href: 'http://127.0.0.1:5280', text: '我起好了，打开 http://127.0.0.1:5280' }),
        ]),
      ]),
    );
  }

  /* ── 启动 ─────────────────────────────────────────────── */

  async function boot() {
    storage.pref.migrateLegacy(LEGACY_PREFS);
    // 先用「游客 / 通用档」顶上，避免等账号状态时白屏闪一下
    applyEyeCare(storage.pref.get(EYE_KEY, false));
    if (isFileProtocol()) {
      renderFileHint();
      return;
    }
    wireSearch();
    window.addEventListener('hashchange', render);
    if (!location.hash) location.replace('#/');

    // 先问清楚「我是谁」再画第一屏：否则会先闪一下游客界面再变
    if (window.Auth) {
      try {
        await window.Auth.refresh();
      } catch (err) {
        console.warn('账号状态没取到', err);
      }
      // 现在知道是谁了：换成这个账号自己的偏好档
      applyEyeCare(storage.pref.get(EYE_KEY, false));
      window.Auth.onChange(() => {
        // 登录/退出之后，当前页面里的权限标记（能不能改）要跟着重画；
        // 偏好也要换成新账号的那一档 —— 换人不换设置，等于账号白登录
        applyEyeCare(storage.pref.get(EYE_KEY, false));
        render();
      });
    }
    render();
  }

  window.addEventListener('DOMContentLoaded', boot);

  window.App = {
    go,
    render,
    state,
    lastBank,
    rememberBank,
    applyEyeCare,
    parseHash,
    isFileProtocol,
    renderFileHint,
  };
})();
