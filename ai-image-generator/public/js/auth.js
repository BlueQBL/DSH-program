/*!
 * 蓝晒 · AI 图片生成器 —— 账号入口（auth.js）
 *
 * 只做两件事：
 *   1. 和 /api/auth/* 说话（登录、注册、退出、改密码、找回）
 *   2. 把「当前是谁」画到页头那个小章上，并把变化告诉 app.js
 *
 * 为什么单独一个文件：账号是**横切**的东西 —— 历史、社区、配方都要按它过滤。
 * 放在 app.js 里会让「谁在用什么」和「怎么画一张图」缠在一起。
 *
 * 规矩（和 lib/auth-rules.js 一致）：名字和密码的合法性用共用规则先挡一道，
 * 服务端还会再挡一道 —— 前端拦了后端不拦是最危险的那种分叉。
 */
(function (root) {
  'use strict';

  const Api = root.LanShai;
  const Rules = root.LanShaiAuthRules;
  const $ = (sel) => document.querySelector(sel);

  const state = {
    user: null,
    owner: 'local',
    registerOpen: true,
    accounts: 0,
    localCount: 0,
    authError: '',
    busy: false,
    mode: 'login',
    /** 刚才那件事成功了没有：成功之后主按钮变成「好了」，点一下才关 */
    success: '',
    done: false,
    /** 登录 / 退出之后要通知谁（app.js 会重新取历史 / 配方 / 社区） */
    listeners: [],
    /** 「弹一句提示」由 app.js 注入，避免这里再造一套 toast */
    toast: () => {},
  };

  function onChange(fn) {
    if (typeof fn === 'function') state.listeners.push(fn);
  }

  function emit() {
    state.listeners.forEach((fn) => {
      try {
        fn(state);
      } catch (err) {
        console.error('[auth] 通知失败', err);
      }
    });
  }

  /** 从服务端读一次「我是谁」 */
  async function refresh() {
    try {
      const out = await Api.auth.me();
      state.user = out.user || null;
      state.owner = out.owner || 'local';
      state.registerOpen = out.registerOpen !== false;
      state.accounts = Number(out.accounts) || 0;
      state.localCount = Number(out.localCount) || 0;
      state.authError = out.authError || '';
    } catch (err) {
      // 读不到就当没登录：不该因为账号接口挂了就连出图都用不了
      state.user = null;
      state.owner = 'local';
      state.authError = err.message || '';
    }
    renderChip();
    renderMode();
    return state;
  }

  /* ── 页头那个小章 ─────────────────────────────────────── */

  function renderChip() {
    const chip = $('#account-chip');
    if (!chip) return;
    const name = $('#account-name');
    const avatar = $('#account-avatar');
    const view = Rules.avatarView(state.user || { name: '游客' });

    if (state.user) {
      chip.dataset.signedIn = '1';
      chip.classList.add('account--in');
      chip.title = `${state.user.name}：作品只有你自己看得到（点开可以改密码或退出）`;
      if (name) name.textContent = state.user.name;
      if (avatar) {
        avatar.textContent = view.text;
        avatar.style.background = view.color;
      }
    } else {
      chip.dataset.signedIn = '0';
      chip.classList.remove('account--in');
      chip.title = state.authError
        ? state.authError
        : '没登录也能用（作品记在「本机」）。登录之后只看得到自己的作品';
      if (name) name.textContent = '登录';
      if (avatar) {
        avatar.textContent = '';
        avatar.style.background = '';
      }
    }
  }

  /* ── 对话框 ───────────────────────────────────────────── */

  function setNote(text, kind) {
    const el = $('#auth-note');
    if (!el) return;
    el.textContent = text || '';
    el.className = 'note' + (kind ? ` note--${kind}` : '');
    el.hidden = !text;
  }

  function setBusy(busy, label) {
    state.busy = busy;
    const btn = $('#auth-submit');
    if (!btn) return;
    btn.disabled = busy;
    if (busy) btn.textContent = label || '请稍等…';
    else if (state.done) btn.textContent = '好了';
    else btn.textContent = state.mode === 'register' ? '注册并登录' : '登录';
  }

  /** 小工具：把用户输入塞进 innerHTML 之前先转义 */
  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /** 名字 / 密码 / 恢复码这些输入框全部清空（切 tab、换账号时用） */
  function clearFields() {
    ['#auth-name', '#auth-password', '#auth-old-password', '#auth-new-password'].forEach((sel) => {
      const el = $(sel);
      if (el) el.value = '';
    });
  }

  /**
   * 把「现在该是哪一个视图」画出来 —— 这个文件里**只有这一处**决定显示什么。
   *
   * 三种视图，互斥：
   *   · 没登录 + 登录    → 名字 / 密码 / 记住我 / 登录按钮
   *   · 没登录 + 注册    → 同样的字段，但按钮是「注册并登录」
   *   · 已登录           → 账号信息 + 退出登录 + 改密码（**不显示登录框**）
   * 之前这三种混在一起、靠逐个 hidden 控制，才会出现「登录了还看到登录框」。
   */
  function renderMode() {
    const signedIn = Boolean(state.user);
    const outBlock = $('#auth-signed-out');
    const inBlock = $('#auth-signed-in');
    if (outBlock) outBlock.hidden = signedIn;
    if (inBlock) inBlock.hidden = !signedIn;

    const isRegister = !signedIn && state.mode === 'register';
    const title = $('#auth-title');
    if (title) title.textContent = signedIn ? '我的账号' : isRegister ? '注册一个账号' : '登录';

    const hint = $('#auth-hint');
    if (hint) {
      hint.textContent = signedIn
        ? '作品、配方、社区分享都按账号分开：你只看得到自己的，别人也看不到你的。'
        : isRegister
          ? '注册会直接登录。密码至少 8 位；服务端只存哈希，忘了密码要用这里给的恢复码。'
          : '不登录也能用（作品记在「本机」）。没有账号就点上面的「注册」。';
    }

    const loginTab = $('#auth-tab-login');
    const registerTab = $('#auth-tab-register');
    if (loginTab) loginTab.setAttribute('aria-pressed', String(!isRegister));
    if (registerTab) {
      registerTab.setAttribute('aria-pressed', String(isRegister));
      registerTab.disabled = !state.registerOpen;
      registerTab.title = state.registerOpen ? '' : '这台服务关了注册（AIG_ALLOW_REGISTER=0）';
    }

    const who = $('#auth-current');
    if (who) {
      if (signedIn) {
        const view = Rules.avatarView(state.user);
        const since = String(state.user.createdAt || '').slice(0, 10);
        who.innerHTML =
          `<span class="auth__who-avatar" style="background:${esc(view.color)}">${esc(view.text)}</span>` +
          `<span class="auth__who-name">${esc(state.user.name)}</span>` +
          (since ? `<span class="auth__who-meta mono">注册于 ${esc(since)}</span>` : '');
        who.hidden = false;
      } else {
        who.textContent = '';
        who.hidden = true;
      }
    }

    setBusy(state.busy);
  }

  /** 收起恢复码那块，并把里面的码清掉（不然下次打开会露出上一把旧码） */
  function hideRecovery() {
    const box = $('#auth-recovery');
    const slot = $('#auth-recovery-code');
    if (box) box.hidden = true;
    if (slot) slot.textContent = '';
  }

  /**
   * 切换「登录 / 注册」。
   * **换 tab 就清空输入**：登录时输了一半的名字密码被带到注册框里，
   * 看着像是「注册要填刚才登录的账号」，实际上只是上一次残留。
   */
  function setMode(mode) {
    if (state.user) return; // 已登录没有「登录 / 注册」的切换
    state.mode = mode === 'register' && state.registerOpen ? 'register' : 'login';
    state.success = '';
    state.done = false;
    const success = $('#auth-success');
    if (success) {
      success.hidden = true;
      success.textContent = '';
    }
    hideRecovery();
    clearFields();
    setNote('');
    renderMode();
  }

  /**
   * 打开对话框。
   * @param {string} [mode] 'login' | 'register' | 'account'；
   *   不传就是「没登录 → 登录，已登录 → 账号面板」。
   *   注意默认是**登录**（不是注册）：先有账号的人远比第一次来的人多。
   */
  function open(mode) {
    const dialog = $('#auth-dialog');
    if (!dialog) return;
    const signedIn = Boolean(state.user);
    if (signedIn) {
      state.mode = 'login';
    } else {
      state.mode = mode === 'register' && state.registerOpen ? 'register' : 'login';
    }
    state.success = '';
    state.done = false;
    const success = $('#auth-success');
    if (success) {
      success.hidden = true;
      success.textContent = '';
    }
    hideRecovery();
    clearFields();
    setNote('');
    const recoverForm = $('#auth-recover');
    if (recoverForm) recoverForm.reset();
    const pwForm = $('#auth-change-form');
    if (pwForm) pwForm.reset();

    const error = $('#auth-error-line');
    if (error) {
      error.textContent = state.authError || '';
      error.hidden = !state.authError;
    }

    renderMode();
    dialog.hidden = false;
    // 焦点落在「下一个该操作的地方」：已登录是退出按钮，没登录是名字输入框
    const target = signedIn ? $('#auth-logout') : $('#auth-name');
    if (target) target.focus();
  }

  function close() {
    const dialog = $('#auth-dialog');
    if (dialog) dialog.hidden = true;
  }

  function isOpen() {
    const dialog = $('#auth-dialog');
    return Boolean(dialog && !dialog.hidden);
  }

  /** 注册 / 登录共用同一条提交路 */
  async function submit(event) {
    if (event) event.preventDefault();
    if (state.busy) return;
    // 上一步已经成功了：这时按「好了」就是把对话框关掉，不要再提交一次
    if (state.done) {
      close();
      return;
    }
    const name = ($('#auth-name').value || '').trim();
    const password = $('#auth-password').value || '';
    const remember = Boolean($('#auth-remember') && $('#auth-remember').checked);

    // 先用共用规则挡一道（和页面上的提示一致，服务端还会再挡）
    const nameCheck = Rules.validateName(name);
    if (!nameCheck.ok) return setNote(nameCheck.error, 'error');
    const pwCheck = Rules.validatePassword(password, { name });
    if (!pwCheck.ok) return setNote(pwCheck.error, 'error');

    setBusy(true, state.mode === 'register' ? '注册中…' : '登录中…');
    setNote('');
    try {
      const wasRegister = state.mode === 'register';
      const out = wasRegister
        ? await Api.auth.register({ name, password, remember })
        : await Api.auth.login({ name, password, remember });
      await refresh();
      clearFields();
      if (wasRegister) {
        /*
         * 注册成功**不关对话框**：恢复码只在这一次出现，关掉就再也看不到了
         * （之前这里先 close() 再显示恢复码，等于让人永远看不到那把钥匙 —— 已修）。
         * 现在界面直接切到「我的账号」，成功条 + 恢复码都摆在那儿。
         */
        setSuccess(`注册好了，已用「${out.user.name}」登录。下面这把恢复码请抄走 —— 忘了密码要靠它。`);
        if (out.recoveryCode) showRecovery(out.recoveryCode);
        state.toast(`注册好了，已用「${out.user.name}」登录`, 'ok', 5000);
      } else {
        close();
        state.toast(`已登录：${out.user.name}`, 'ok', 5000);
      }
      emit();
    } catch (err) {
      setNote(err.message || '没成功，再试一次', 'error');
      setBusy(false);
    } finally {
      setBusy(false);
    }
  }

  /** 恢复码只在注册 / 找回时出现一次 —— 用一个大框摆出来，别让它一闪而过 */
  function showRecovery(code) {
    const box = $('#auth-recovery');
    const slot = $('#auth-recovery-code');
    if (!box || !slot) return;
    slot.textContent = code;
    box.hidden = false;
    box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  async function logout() {
    if (state.busy) return;
    setBusy(true, '退出中…');
    try {
      await Api.auth.logout();
      await refresh();
      /*
       * 退出之后必须把「上一步成功」的痕迹清掉：
       * 否则在同一个弹窗里（比如刚注册完、按钮已经是「好了」）接着退出，
       * 登录框的主按钮还停在「好了」——点它只会关闭，根本不会登录。
       */
      state.success = '';
      state.done = false;
      const success = $('#auth-success');
      if (success) {
        success.hidden = true;
        success.textContent = '';
      }
      hideRecovery();
      clearFields();
      setNote('');
      renderMode();
      close();
      state.toast('已退出，回到「本机」模式（本机那些图还在）', 'ok', 4200);
      emit();
    } catch (err) {
      state.toast(err.message || '退出失败', 'error', 5000);
    } finally {
      setBusy(false);
    }
  }

  /**
   * 干完一件「弄完了」的事（改密码 / 重置密码）时的显性反馈。
   *
   * 为什么要专门一块：这两种操作成功之后，对话框里不会有什么字段变化 ——
   * 一行不显眼的小字（尤其它还可能在 <details> 展开后被挤出视野）等于没提示。
   * 所以：绿色成功条 + 主按钮变成「好了」+ 滚到眼前 + 顺手弹个 toast，四件事一起做。
   */
  function setSuccess(text, options) {
    const opt = options || {};
    state.success = String(text || '');
    const box = $('#auth-success');
    if (box) {
      box.textContent = state.success;
      box.hidden = !state.success;
      if (state.success) box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
    // 错误条清掉：成功了就别再挂着上一条错误
    if (state.success) setNote('');
    // 主按钮变成「好了」——点一下关掉对话框，不会让人以为还要再提交一次
    state.done = Boolean(state.success) && opt.closeOnDone !== false;
    const btn = $('#auth-submit');
    if (btn) {
      btn.disabled = false;
      btn.textContent = state.done ? '好了' : state.mode === 'register' ? '注册并登录' : '登录';
    }
    return state.success;
  }

  /** 改密码 */
  async function changePassword() {
    if (state.busy) return;
    const oldPassword = ($('#auth-old-password') || {}).value || '';
    const newPassword = ($('#auth-new-password') || {}).value || '';
    if (!oldPassword) return setNote('填一下原密码', 'error');
    const check = Rules.validatePassword(newPassword, { name: state.user ? state.user.name : '' });
    if (!check.ok) return setNote(check.error, 'error');
    setSuccess('');
    setBusy(true, '改密码…');
    try {
      await Api.auth.changePassword({ oldPassword, newPassword });
      await refresh();
      // 注意重置的是 #auth-change-form 这个真 <form>（以前对 <details> 调 .reset() 会抛异常，
      // 结果密码改成功了却落进 catch、提示「改不了」—— 已修；id 也不能和登录框的
      // #auth-password 输入框重名，重名会让弹窗直接打不开）
      const form = $('#auth-change-form');
      if (form && typeof form.reset === 'function') form.reset();
      setSuccess('密码改好了。别处开着的页面已经失效，这台设备已自动续上。');
      state.toast('密码已改好', 'ok', 5000);
    } catch (err) {
      setNote(err.message || '改不了，再试一次', 'error');
    } finally {
      setBusy(false);
    }
  }

  /** 找回密码：用注册时抄下来的恢复码换一个新密码 */
  async function recoverSubmit(event) {
    if (event) event.preventDefault();
    if (state.busy) return;
    const name = ($('#auth-recover-name') || {}).value || '';
    const code = ($('#auth-recover-code') || {}).value || '';
    const newPassword = ($('#auth-recover-password') || {}).value || '';
    if (!Rules.isRecoveryCode(code)) return setNote('恢复码是 12 位（形如 ABCD-EFGH-JKMN）', 'error');
    setSuccess('');
    setBusy(true, '核对中…');
    try {
      const out = await Api.auth.recover({ name, code, newPassword });
      await refresh();
      // **不关对话框**：新的恢复码只出现这一次，关掉就再也看不到了
      const form = $('#auth-recover');
      if (form) form.reset();
      setSuccess(`密码已重置，已用「${out.user.name}」登录。下面这把新恢复码请抄走。`);
      if (out.recoveryCode) showRecovery(out.recoveryCode);
      state.toast('密码已重置', 'ok', 5000);
      emit();
    } catch (err) {
      setNote(err.message || '恢复码不对', 'error');
    } finally {
      setBusy(false);
    }
  }

  /** 把「本机那些图」认领到当前账号 */
  async function claimLocal() {
    try {
      const out = await Api.claimLocal();
      await refresh();
      state.toast(`认领了 ${out.claimed || 0} 张（它们现在归你了）`, 'ok', 5200);
      emit();
      return out;
    } catch (err) {
      state.toast(err.message || '认领失败', 'error', 6000);
      return null;
    }
  }

  const API = {
    state,
    onChange,
    refresh,
    open,
    close,
    isOpen,
    setMode,
    submit,
    logout,
    changePassword,
    recoverSubmit,
    claimLocal,
    showRecovery,
    renderChip,
    renderMode,
    /** 让 app.js 把自己的 toast 接进来 */
    setToast(fn) {
      if (typeof fn === 'function') state.toast = fn;
    },
  };

  root.LanShaiAuth = API;
})(typeof window !== 'undefined' ? window : globalThis);
