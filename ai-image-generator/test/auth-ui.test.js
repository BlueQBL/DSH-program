'use strict';

/**
 * 账号对话框的**状态机**测试（public/js/auth.js）。
 *
 * 为什么专门造一个 DOM 桩：这个文件里出过的三个 bug 全是状态问题，而且都只在
 * 「点一下、切一下」的时候才现形 ——
 *   1. 点头像打开的是「注册」而不是「登录」；
 *   2. 在登录框输了名字密码、切到注册，输入被带了过去；
 *   3. 已经登录了点头像，看到的还是登录框（还能再登一次）。
 * 纯读源码看不出来，跑浏览器又太重。所以这里给一个**够用的假 DOM**（只有 id 查询和
 * 那几个属性），把 auth.js 原样加载进来，按用户的操作顺序点一遍，断言看到的东西。
 *
 * 顺带把「改密码成功后却提示改不了」那个坑钉死：假的改密码表单是**真 <form>**，
 * 而登录框的 #auth-password 是 <input>（没有 reset()）。id 一旦又撞上，这里立刻炸。
 * 更厉害的那一次是「点了头像弹窗根本不出现」—— 根因正是 #auth-password 同时是输入框和表单，
 * querySelector 取到 input、reset() 抛错，异常发生在 dialog.hidden = false 之前。
 *
 * 运行：node test/auth-ui.test.js
 */

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { eq, ok, not, has, group, report } = require('./harness.js');

const ROOT = path.join(__dirname, '..');

/* ── 极小的 DOM 桩 ─────────────────────────────────────── */

function makeEl(id, tag) {
  const el = {
    id,
    tagName: String(tag || 'div').toUpperCase(),
    hidden: false,
    textContent: '',
    innerHTML: '',
    value: '',
    className: '',
    disabled: false,
    title: '',
    attrs: {},
    listeners: {},
    style: {},
    dataset: {},
    classList: {
      list: new Set(),
      add(name) {
        this.list.add(name);
      },
      remove(name) {
        this.list.delete(name);
      },
      contains(name) {
        return this.list.has(name);
      },
    },
    focus() {
      document.activeElement = el;
    },
    scrollIntoView() {
      el.scrolled = true;
    },
    setAttribute(name, value) {
      el.attrs[name] = String(value);
    },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(el.attrs, name) ? el.attrs[name] : null;
    },
    addEventListener(type, fn) {
      (el.listeners[type] = el.listeners[type] || []).push(fn);
    },
    fire(type, event) {
      (el.listeners[type] || []).forEach((fn) => fn(event || { preventDefault() {} }));
    },
  };
  // 三个真 <form>：#auth-form（登录/注册）、#auth-recover（找回）、#auth-change-form（改密码）。
  // #auth-password 是登录框里的**密码输入框**（<input>），它没有 reset ——
  // 之前正因为它和改密码表单撞了 id，querySelector 取到 input、reset() 抛错，弹窗整个打不开。
  if (id === 'auth-change-form' || id === 'auth-recover' || id === 'auth-form') {
    el.tagName = 'FORM';
    el.reset = function reset() {
      el.resetCount = (el.resetCount || 0) + 1;
      ['auth-name', 'auth-password', 'auth-old-password', 'auth-new-password', 'auth-recover-name', 'auth-recover-code', 'auth-recover-password'].forEach(
        (other) => {
          if (document.els[other]) document.els[other].value = '';
        }
      );
    };
  }
  return el;
}

const IDS = [
  'account-chip', 'account-name', 'account-avatar',
  'auth-dialog', 'auth-title', 'auth-hint', 'auth-error-line', 'auth-success', 'auth-note',
  'auth-signed-out', 'auth-signed-in', 'auth-current',
  'auth-tab-login', 'auth-tab-register',
  'auth-form', 'auth-name', 'auth-password', 'auth-remember', 'auth-submit',
  'auth-recover-form', 'auth-recover', 'auth-recover-name', 'auth-recover-code', 'auth-recover-password', 'auth-recover-submit',
  'auth-password-form', 'auth-change-form', 'auth-old-password', 'auth-new-password', 'auth-change-password',
  'auth-logout', 'auth-recovery', 'auth-recovery-code',
];

const document = {
  els: {},
  activeElement: null,
  querySelector(sel) {
    const id = String(sel).replace(/^#/, '');
    return document.els[id] || null;
  },
  createElement(tag) {
    return makeEl('', tag);
  },
};

IDS.forEach((id) => {
  document.els[id] = makeEl(id, id === 'auth-password-form' || id === 'auth-recover-form' || id === 'auth-password-formt' ? 'details' : 'div');
});
// 「我的账号」面板默认隐藏；登录表单默认显示（和 HTML 里的初始状态一致）
document.els['auth-signed-in'].hidden = true;

/* ── 假的取数层 ─────────────────────────────────────────── */

const calls = [];
let session = { user: null, owner: 'local', registerOpen: true, accounts: 1, localCount: 0, authError: null };

const Api = {
  auth: {
    me: async () => Object.assign({ ok: true }, session),
    register: async (payload) => {
      calls.push(['register', payload]);
      session = Object.assign({}, session, { user: { id: 'u_1', name: payload.name, createdAt: '2026-11-23T00:00:00.000Z' }, owner: 'u_1' });
      return { ok: true, user: session.user, owner: 'u_1', recoveryCode: 'ABCD-EFGH-JKMN' };
    },
    login: async (payload) => {
      calls.push(['login', payload]);
      session = Object.assign({}, session, { user: { id: 'u_1', name: payload.name, createdAt: '2026-11-23T00:00:00.000Z' }, owner: 'u_1' });
      return { ok: true, user: session.user, owner: 'u_1' };
    },
    logout: async () => {
      calls.push(['logout', {}]);
      session = Object.assign({}, session, { user: null, owner: 'local' });
      return { ok: true, user: null };
    },
    changePassword: async (payload) => {
      calls.push(['changePassword', payload]);
      if (payload.oldPassword !== 'hunter2hunter2') {
        const err = new Error('原密码不对');
        err.code = 'bad_old_password';
        throw err;
      }
      return { ok: true, user: session.user, owner: 'u_1' };
    },
    recover: async (payload) => {
      calls.push(['recover', payload]);
      session = Object.assign({}, session, { user: { id: 'u_1', name: payload.name, createdAt: '2026-11-23T00:00:00.000Z' }, owner: 'u_1' });
      return { ok: true, user: session.user, owner: 'u_1', recoveryCode: 'ZZZZ-YYYY-XXXX' };
    },
  },
  claimLocal: async () => ({ ok: true, claimed: 0 }),
};

/* ── 加载 auth.js ───────────────────────────────────────── */

function loadAuth() {
  const sandbox = {
    console,
    document,
    LanShai: Api,
    LanShaiAuthRules: require('../lib/auth-rules.js'),
    setTimeout,
    clearTimeout,
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  const src = fs.readFileSync(path.join(ROOT, 'public/js/auth.js'), 'utf8');
  vm.runInContext(src, sandbox, { filename: 'auth.js' });
  return sandbox.LanShaiAuth;
}

const el = (id) => document.els[id];
const tick = () => new Promise((r) => setTimeout(r, 0));

(async function main() {
  const Auth = loadAuth();
  const toasts = [];
  Auth.setToast((msg, kind) => toasts.push({ msg, kind }));
  await Auth.refresh();

  console.log('打开对话框');

  await group('没登录时点头像：默认是「登录」，不是「注册」', () => {
    Auth.open('login');
    eq(el('auth-dialog').hidden, false, '对话框打开了');
    eq(el('auth-signed-out').hidden, false, '显示的是「没登录」那一块');
    eq(el('auth-signed-in').hidden, true, '账号面板藏着');
    eq(el('auth-title').textContent, '登录', '标题是「登录」');
    eq(el('auth-tab-login').getAttribute('aria-pressed'), 'true', '「登录」tab 是选中的');
    eq(el('auth-tab-register').getAttribute('aria-pressed'), 'false', '「注册」tab 没被选中');
    eq(el('auth-submit').textContent, '登录', '主按钮是「登录」');

    // 不传参数也一样（chip 的默认路径）
    Auth.close();
    Auth.open();
    eq(el('auth-title').textContent, '登录', '不传模式也是登录');
  });

  await group('从登录切到注册：输入框要清空，别把登录信息带过去', () => {
    el('auth-name').value = '小飞';
    el('auth-password').value = 'hunter2hunter2';
    Auth.setMode('register');
    eq(el('auth-name').value, '', '名字被清空了');
    eq(el('auth-password').value, '', '密码被清空了');
    eq(el('auth-title').textContent, '注册一个账号', '标题跟着变');
    eq(el('auth-submit').textContent, '注册并登录', '按钮跟着变');
    eq(el('auth-tab-register').getAttribute('aria-pressed'), 'true', '「注册」tab 选中');

    // 再切回来也要清
    el('auth-name').value = '临时填的';
    Auth.setMode('login');
    eq(el('auth-name').value, '', '切回登录也清空');
    eq(el('auth-title').textContent, '登录', '标题回到登录');
  });

  await group('关掉注册时：点「注册」也进不去，只停在登录', async () => {
    session = Object.assign({}, session, { registerOpen: false });
    await Auth.refresh();
    Auth.close();
    Auth.open('register');
    eq(el('auth-title').textContent, '登录', '注册关着就不进注册');
    eq(el('auth-tab-register').disabled, true, '注册 tab 是灰的');
    eq(el('auth-tab-register').title.includes('关了注册'), true, '鼠标悬停能看出原因');
    session = Object.assign({}, session, { registerOpen: true });
    await Auth.refresh();
  });

  console.log('登录 / 注册');

  await group('登录：成功后关掉对话框并弹一句', async () => {
    Auth.open('login');
    el('auth-name').value = '小飞';
    el('auth-password').value = 'hunter2hunter2';
    await Auth.submit();
    await tick();
    eq(calls.filter((c) => c[0] === 'login').length, 1, '调了一次登录接口');
    eq(el('auth-dialog').hidden, true, '登录成功后关掉');
    eq(Auth.state.user.name, '小飞', '状态里记着是谁');
    eq(toasts[toasts.length - 1].msg.includes('已登录'), true, '弹了「已登录」');
  });

  await group('登录了点头像：显示「我的账号」+ 退出登录，不再摆登录框', () => {
    Auth.open('account');
    eq(el('auth-signed-in').hidden, false, '账号面板显示');
    eq(el('auth-signed-out').hidden, true, '登录框藏起来（不能再登一次）');
    eq(el('auth-title').textContent, '我的账号', '标题是「我的账号」');
    has(el('auth-current').innerHTML, '小飞', '面板上写着名字');
    has(el('auth-current').innerHTML, 'auth__who-avatar', '还画了首字母头像');
    eq(el('auth-current').hidden, false, '这块可见');
    eq(el('auth-logout').hidden, false, '退出登录按钮在');
    eq(el('auth-hint').textContent.includes('按账号分开'), true, '说明按账号分开');
  });

  await group('退出登录：回到没登录的样子', async () => {
    await Auth.logout();
    eq(Auth.state.user, null, '状态清空');
    eq(el('account-name').textContent, '登录', '页头小章回到「登录」');
    Auth.open();
    eq(el('auth-signed-out').hidden, false, '再打开是登录框');
    eq(el('auth-signed-in').hidden, true, '不是账号面板');
  });

  console.log('注册 / 改密码 / 重置');

  await group('注册成功：对话框不关，恢复码摆在眼前', async () => {
    Auth.open('register');
    el('auth-name').value = '小林';
    el('auth-password').value = 'hunter2hunter2';
    await Auth.submit();
    await tick();
    eq(el('auth-dialog').hidden, false, '注册成功后**不关**对话框（关了就看不到恢复码）');
    eq(el('auth-recovery').hidden, false, '恢复码那块显示出来');
    eq(el('auth-recovery-code').textContent, 'ABCD-EFGH-JKMN', '恢复码写进去了');
    has(el('auth-success').textContent, '恢复码', '成功条提醒要抄走');
    eq(el('auth-success').hidden, false, '成功条可见');
    eq(el('auth-signed-in').hidden, false, '并且已经切到「我的账号」');
    eq(Auth.state.done, true, '进入「已完成」状态');
    eq(el('auth-submit').textContent, '好了', '主按钮变成「好了」');
  });

  await group('「好了」只是关闭，不会再提交一次', async () => {
    const before = calls.length;
    await Auth.submit();
    eq(calls.length, before, '没有再打接口');
    eq(el('auth-dialog').hidden, true, '对话框关掉了');
  });

  await group('改密码成功：有显性成功条，而且不会误报「改不了」', async () => {
    await Auth.refresh();
    Auth.open('account');
    el('auth-old-password').value = 'hunter2hunter2';
    el('auth-new-password').value = 'brand-new-pass';
    // 关键点：假的 #auth-change-form 才是 <form>，而 #auth-password 是登录框的输入框、
    // 没有 reset。代码要是取错 id，这里立刻抛异常 → 落进 catch → 冒出「改不了」
    await Auth.changePassword();
    eq(el('auth-note').hidden, true, '没有冒出红色错误');
    eq(el('auth-success').hidden, false, '有成功条');
    has(el('auth-success').textContent, '密码改好了', '并且说清楚了');
    eq(el('auth-change-form').resetCount >= 1, true, '改完把改密码表单清空了（对真 form 调的 reset）');
    eq(typeof el('auth-password').reset, 'undefined', '登录框的密码输入框没有被当成表单 reset');
    eq(toasts[toasts.length - 1].msg, '密码已改好', '还弹了一句');
  });

  await group('改密码时原密码错：走错误提示，不给成功条', async () => {
    Auth.open('account');
    el('auth-old-password').value = 'wrong-password';
    el('auth-new-password').value = 'brand-new-pass';
    await Auth.changePassword();
    eq(el('auth-success').hidden, true, '没有成功条');
    eq(el('auth-note').hidden, false, '有错误提示');
    has(el('auth-note').textContent, '原密码不对', '说清哪一步错了');
  });

  await group('重置密码成功：不关对话框，并把新恢复码摆出来', async () => {
    await Auth.logout();
    Auth.open('login');
    el('auth-recover-name').value = '小飞';
    el('auth-recover-code').value = 'ABCD-EFGH-JKMN';
    el('auth-recover-password').value = 'another-new-pass';
    await Auth.recoverSubmit({ preventDefault() {} });
    eq(el('auth-dialog').hidden, false, '成功后不关（否则新恢复码又看不到了）');
    eq(el('auth-recovery').hidden, false, '恢复码那块可见');
    eq(el('auth-recovery-code').textContent, 'ZZZZ-YYYY-XXXX', '是新的那把');
    has(el('auth-success').textContent, '密码已重置', '成功条说清楚了');
    eq(Auth.state.user.name, '小飞', '并且已经登录');
  });

  await group('注册完之后在同一个弹窗里退出：登录按钮要恢复正常', async () => {
    // 先确保是「没登录」状态，再走一遍注册
    await Auth.logout();
    Auth.open('register');
    el('auth-name').value = '小周';
    el('auth-password').value = 'hunter2hunter2';
    await Auth.submit();
    await tick();
    eq(Auth.state.done, true, '注册成功 → done');

    await Auth.logout();
    eq(Auth.state.done, false, '退出后 done 清掉了');
    eq(el('auth-success').hidden, true, '成功条也收了');
    eq(el('auth-recovery').hidden, true, '恢复码那块也收了');

    Auth.open('login');
    eq(el('auth-submit').textContent, '登录', '登录按钮的文字恢复正常（不是「好了」）');
    el('auth-name').value = '小周';
    el('auth-password').value = 'hunter2hunter2';
    const before = calls.filter((c) => c[0] === 'login').length;
    await Auth.submit();
    await tick();
    eq(calls.filter((c) => c[0] === 'login').length, before + 1, '点下去真的去登录了，而不是只关窗口');
    eq(Auth.state.user.name, '小周', '登录成功');
  });

  await group('重新打开对话框：成功条 / 恢复码不会残留', async () => {
    Auth.close();
    await Auth.logout();
    Auth.open('login');
    eq(el('auth-success').hidden, true, '成功条清掉了');
    eq(el('auth-recovery').hidden, true, '恢复码那块也收起来了');
    eq(el('auth-recovery-code').textContent, '', '旧的恢复码不会留在里面');
    eq(el('auth-note').hidden, true, '错误提示也清掉了');
  });

  report('auth-ui');
})();
