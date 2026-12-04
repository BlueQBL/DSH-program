/*!
 * 账号与权限（js/auth.js）
 *
 * 前端只做三件事：问服务端「我是谁」、弹登录/注册窗、把结果画到顶栏。
 *
 * **令牌不在 JS 里**：会话走 HttpOnly Cookie，页面脚本读不到它（被 XSS 也偷不走），
 * 所以这里没有任何 localStorage 存 token 的代码 —— 这是有意的，别加。
 *
 * 权限判断也不在前端：前端只是把服务端算好的 canWrite / canClaim 拿来决定「显不显示按钮」，
 * 真正的拦截在服务端（lib/auth-rules.js 是两边共用的同一份纯函数）。
 */
(function () {
  'use strict';

  const { h, modal, toast, errorMessage, confirmDialog, isAnsweringHash } = window.ui;
  const Rules = window.ExamAuthRules || {};

  const state = {
    actor: null,
    scope: { mode: 'guest', label: '游客模式', hint: '' },
    available: true,
    registerOpen: true,
    broken: null,
    counts: { total: 0, mine: 0, public: 0, visible: 0 },
    loaded: false,
  };

  const listeners = new Set();

  function onChange(handler) {
    listeners.add(handler);
    return () => listeners.delete(handler);
  }

  function emit() {
    paintTopbar();
    for (const handler of listeners) {
      try {
        handler(state);
      } catch (err) {
        console.warn('auth 监听器出错', err);
      }
    }
  }

  /* ── 顶栏 ───────────────────────────────────────────────── */

  function paintTopbar() {
    const slot = document.getElementById('auth-slot');
    if (!slot) return;
    slot.replaceChildren();

    if (state.actor) {
      slot.appendChild(
        h('span', { class: 'auth-chip auth-chip-user', title: '已登录：只显示你自己的题库' }, [
          h('span', { class: 'auth-dot', 'aria-hidden': 'true', text: '●' }),
          h('span', { class: 'auth-name', text: state.actor.name }),
        ]),
      );
      slot.appendChild(
        h('button', {
          class: 'btn btn-sm btn-ghost',
          type: 'button',
          text: '退出',
          on: {
            click: async () => {
              // 正在答题时先问一句：误点一下「退出」，这一轮作答就断了
              const answering = isAnsweringHash(window.location.hash);
              if (answering) {
                const okToLeave = await confirmDialog({
                  title: '正在答题',
                  message: '退出登录会结束这一轮作答（已作答的记录还在你的账号里，重新登录还能接着练）。确定要退出吗？',
                  okText: '退出登录',
                  cancelText: '继续答题',
                  danger: true,
                });
                if (!okToLeave) return;
              }
              try {
                await window.api.logout();
                await refresh();
                toast('已退出登录，现在是游客模式（能看到全部题库）');
                // 从答题页退出就回首页：那一页是上一个身份的作答现场，
                // 留着只会按游客身份重建一份新会话，题序和进度全变（看着像丢了东西）
                if (answering) window.App.go('#/');
                // 走 emit 而不是直接 App.render()：监听器会先把偏好档换回「游客」再重画
                emit();
              } catch (err) {
                toast(errorMessage(err), 'warn');
              }
            },
          },
        }),
      );
      return;
    }

    slot.appendChild(h('span', { class: 'auth-chip', title: '未登录：能看到全部题库' }, [
      h('span', { class: 'auth-dot guest', 'aria-hidden': 'true', text: '○' }),
      h('span', { class: 'auth-name', text: '游客' }),
    ]));
    if (state.available) {
      slot.appendChild(h('button', { class: 'btn btn-sm', type: 'button', text: '登录', on: { click: () => openDialog('login') } }));
    } else {
      slot.appendChild(h('span', { class: 'auth-off', title: state.broken || '', text: '登录不可用' }));
    }
  }

  /* ── 登录 / 注册弹窗 ───────────────────────────────────── */

  function field(label, input, hint) {
    return h('div', { class: 'field' }, [h('label', { text: label }), input, hint ? h('span', { class: 'muted', style: { fontSize: '11.5px' }, text: hint }) : null]);
  }

  function openDialog(mode) {
    if (!state.available) {
      toast(state.broken || '账号系统暂时不可用', 'warn');
      return;
    }
    if (mode === 'register' && !state.registerOpen) {
      toast('这台机器关闭了注册（EXAM_ALLOW_REGISTER=0）', 'warn');
      return;
    }
    if (mode === 'register') openRegister();
    else openLogin();
  }

  function openLogin() {
    const nameInput = h('input', { class: 'input', placeholder: '你的名字', autocomplete: 'username' });
    const passInput = h('input', { class: 'input', type: 'password', placeholder: '密码', autocomplete: 'current-password' });
    const remember = h('input', { type: 'checkbox', checked: true });

    const body = h('div', { style: { display: 'grid', gap: '14px' } }, [
      field('名字', nameInput),
      field('密码', passInput),
      h('label', { class: 'radio', style: { gap: '8px' } }, [remember, h('span', { text: '记住我（30 天内不用重新登录）' })]),
      h('p', { class: 'muted', style: { fontSize: '12px', lineHeight: '1.7' }, text: '登录后只显示你自己上传的题库；不登录（游客）能看到全部题库。' }),
      h('p', { class: 'auth-switch' }, [
        h('span', { class: 'muted', style: { fontSize: '12.5px' }, text: '还没有账号？' }),
        h('button', {
          class: 'btn btn-sm btn-ghost',
          type: 'button',
          text: '去注册',
          on: {
            click: () => {
              closeAndOpen(openRegister);
            },
          },
        }),
      ]),
    ]);

    passInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        const button = document.querySelector('#modal-host .modal-foot .btn-primary');
        if (button) button.click();
      }
    });

    modal({
      title: '登录',
      body,
      actions: [
        { label: '取消', value: null },
        { label: '登录', value: 'go', kind: 'primary' },
      ],
      beforeAction: async (value) => {
        if (value !== 'go') return true;
        const verdict = await submitLogin(nameInput.value, passInput.value, remember.checked);
        return verdict;
      },
    }).then((value) => {
      if (value === 'go') afterLogin();
    });
  }

  function openRegister() {
    const nameInput = h('input', { class: 'input', placeholder: '2–20 个字，中文英文数字都行', autocomplete: 'username' });
    const passInput = h('input', { class: 'input', type: 'password', placeholder: '至少 8 位', autocomplete: 'new-password' });
    const passAgain = h('input', { class: 'input', type: 'password', placeholder: '再输一次', autocomplete: 'new-password' });

    const body = h('div', { style: { display: 'grid', gap: '14px' } }, [
      field('起个名字', nameInput, '只用于在这台机器上区分题库，不需要邮箱'),
      field('密码', passInput, '至少 8 位；忘了密码只能清空 data/users.json 重来'),
      field('确认密码', passAgain),
      h('p', { class: 'auth-switch' }, [
        h('span', { class: 'muted', style: { fontSize: '12.5px' }, text: '已经有账号？' }),
        h('button', { class: 'btn btn-sm btn-ghost', type: 'button', text: '去登录', on: { click: () => closeAndOpen(openLogin) } }),
      ]),
    ]);

    passAgain.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        const button = document.querySelector('#modal-host .modal-foot .btn-primary');
        if (button) button.click();
      }
    });

    modal({
      title: '注册',
      body,
      actions: [
        { label: '取消', value: null },
        { label: '注册并登录', value: 'go', kind: 'primary' },
      ],
      beforeAction: async (value) => {
        if (value !== 'go') return true;
        return submitRegister(nameInput.value, passInput.value, passAgain.value);
      },
    }).then((value) => {
      if (value === 'go') afterLogin();
    });
  }

  /** 关掉当前弹窗再开另一个（弹窗组件不支持原地换 body，重开最省事也最不容易乱） */
  function closeAndOpen(next) {
    const host = document.getElementById('modal-host');
    const closeButton = host ? host.querySelector('.modal-close') : null;
    if (closeButton) closeButton.click();
    setTimeout(next, 0);
  }

  async function submitLogin(name, password, remember) {
    const nameCheck = Rules.validateUsername(name);
    if (!nameCheck.ok) return nameCheck.message;
    if (!password) return '请填密码';
    try {
      await window.api.login(nameCheck.name, password, Boolean(remember));
      await refresh();
      return true;
    } catch (err) {
      return errorMessage(err);
    }
  }

  async function submitRegister(name, password, again) {
    const nameCheck = Rules.validateUsername(name);
    if (!nameCheck.ok) return nameCheck.message;
    const passCheck = Rules.validatePassword(password);
    if (!passCheck.ok) return passCheck.message;
    if (password !== again) return '两次输入的密码不一样';
    try {
      await window.api.register(nameCheck.name, password);
      await refresh();
      return true;
    } catch (err) {
      return errorMessage(err);
    }
  }

  function afterLogin() {
    const who = state.actor ? state.actor.name : '你';
    toast(`已登录：${who}。现在只显示你自己的题库`, 'ok');
    /**
     * 登录后一律回首页。
     *
     * 为什么：换账号不换页面，等于让新身份站在上一个身份的现场上。最刺眼的一种是
     * 停在 A 的练习页上，B 登录后那个题库对他不可见 —— 整页只剩「题库不存在」；
     * 就算可见，那也是一份别人的进度和题序。
     *
     * 顺序也有讲究：先改路由再 emit，监听器重画时读到的就是首页了。
     */
    window.App.go('#/');
    emit();
  }

  /* ── 状态刷新 ───────────────────────────────────────────── */

  async function refresh() {
    try {
      const data = await window.api.me();
      state.actor = data.actor || null;
      state.scope = data.scope || { mode: state.actor ? 'user' : 'guest', label: '', hint: '' };
      state.available = data.available !== false;
      state.registerOpen = data.registerOpen !== false;
      state.broken = data.broken || null;
      state.counts = data.counts || state.counts;
      state.loaded = true;
    } catch (err) {
      // 服务都没起来（比如直接双击了 index.html）：当作游客，不去打扰用户
      state.actor = null;
      state.available = false;
      state.loaded = true;
    }
    paintTopbar();
    return state;
  }

  /** 认领无主题库到当前用户名下。传 ids 只认领指定的，不传就是全部无主题库 */
  async function claimBanks(ids) {
    try {
      const result = await window.api.claimBanks(Array.isArray(ids) ? ids : []);
      await refresh();
      toast(result.claimed ? `已认领 ${result.claimed} 个题库` : '没有可认领的题库', result.claimed ? 'ok' : '');
      emit();
      return result;
    } catch (err) {
      toast(errorMessage(err), 'warn');
      return null;
    }
  }

  const claimAll = () => claimBanks([]);

  function isMine(bank) {
    return Boolean(state.actor && bank && bank.owner && bank.owner === state.actor.id);
  }

  /**
   * 偏好的存储归属（js/ui.js 的 storage.pref 会来问这个）。
   * 游客共用一个 'guest' 档，每个账号一个 'u_<id>' 档 —— 这样 A 的乱序不会串给 B。
   */
  function scopeKey() {
    return state.actor && state.actor.id ? `u_${state.actor.id}` : 'guest';
  }

  function isPublic(bank) {
    return Boolean(bank && !bank.owner);
  }

  /** 给题库名旁边挂的小标签：我的 / 公共 / 别人的 */
  function ownerTag(bank) {
    if (!bank) return null;
    if (isMine(bank)) return h('span', { class: 'tag tag-jade', text: '我的' });
    if (isPublic(bank)) return h('span', { class: 'tag', text: '公共' });
    return h('span', { class: 'tag tag-gold', text: '别人的' });
  }

  window.Auth = {
    state,
    refresh,
    emit,
    onChange,
    openLogin: () => openDialog('login'),
    openRegister: () => openDialog('register'),
    claimBanks,
    claimAll,
    isMine,
    isPublic,
    ownerTag,
    scopeKey,
    paintTopbar,
  };
})();
