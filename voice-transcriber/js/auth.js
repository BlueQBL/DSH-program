/*!
 * 拾音 · 语音转写台 —— 账号（浏览器这一侧，js/auth.js）
 *
 * 这里**没有一条 fetch**：接口调用在 js/api.js 里（和别的接口一样）。
 * 这个文件只放三样东西：
 *
 *   1. 最近登录过的账号（点一下就不用再打名字）
 *   2. 提交之前先自己看一眼（让用户不用等服务端来回）
 *   3. 把头像画出来（首字母 + 底色）
 *
 * **判断规则一条都不在这里**：名字 / 密码 / 恢复码的合法性在 js/auth-rules.mjs，
 * 那是服务端 lib/auth-rules.js 的拷贝 —— 权威在服务端，这边只是先说一遍。
 * 服务端仍然会再拦一次，而且以它为准（绕过页面直接发请求就进去了，那才是要防的）。
 */
import * as Rules from './auth-rules.mjs';

/* ── 最近登录过的账号 ───────────────────────────────────── */

/**
 * 存在浏览器里（`vt.accounts.v1`），**只存名字和时间戳** —— 不存密码、不存头像。
 * 用途只有一个：登录时点一下，不用再打一遍名字。
 * 列表里那个小头像色块是从名字算出来的（首字母），所以这里不需要多存任何东西。
 *
 * 四个函数都是纯的（列表进来、列表出去），读写在两个薄 wrapper 里 ——
 * 「去重 / 提前 / 封顶 / 前缀匹配」正是最容易写歪的地方，纯函数才好被单测盯住。
 */
export const RECENT_ACCOUNTS_KEY = 'vt.accounts.v1';
export const RECENT_ACCOUNTS_MAX = 6;

/** 读。脏数据（手改过的、旧版本留下的、根本不是数组的）一律当空，绝不让它把登录框炸掉 */
export function readRecentAccounts(storage) {
  const store = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
  try {
    const raw = JSON.parse((store && store.getItem(RECENT_ACCOUNTS_KEY)) || '[]');
    if (!Array.isArray(raw)) return [];
    return raw
      // 早期只存名字字符串的那种也认（兼容一行的事，免得改过格式之后老数据变空）
      .map((item) => (typeof item === 'string' ? { name: item, at: 0 } : item))
      .filter((item) => item && typeof item.name === 'string' && item.name.trim())
      .map((item) => ({ name: item.name.trim().slice(0, 40), at: Number(item.at) || 0 }))
      .slice(0, RECENT_ACCOUNTS_MAX);
  } catch {
    return [];
  }
}

export function writeRecentAccounts(list, storage) {
  const store = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
  const clean = Array.isArray(list) ? list.slice(0, RECENT_ACCOUNTS_MAX) : [];
  try {
    if (store) store.setItem(RECENT_ACCOUNTS_KEY, JSON.stringify(clean));
  } catch {
    /* 存不下（配额满 / 隐私模式）不影响登录，只是下次要重新打一遍名字 */
  }
  return clean;
}

/**
 * 记一个账号：已经在列表里就**提到最前面**（判重不分大小写，跟账号本身一个规矩），
 * 超过上限就砍掉最旧的那条。
 */
export function rememberAccount(list, name, options) {
  const opt = options || {};
  const at = Number(opt.at) || Date.now();
  const max = Number(opt.max) || RECENT_ACCOUNTS_MAX;
  const rows = Array.isArray(list) ? list : [];
  const clean = String(name == null ? '' : name).trim();
  if (!clean) return rows.slice(0, max);
  const key = Rules.nameKey(clean);
  return [{ name: clean, at }].concat(rows.filter((item) => Rules.nameKey(item.name) !== key)).slice(0, max);
}

/** 换了名字之后，列表里那一条也要跟着换 —— 不然下次登录还摆着旧名字，点了还登不上去 */
export function renameRememberedAccount(list, oldName, newName, options) {
  const opt = options || {};
  const rows = Array.isArray(list) ? list : [];
  const oldKey = Rules.nameKey(oldName);
  const rest = rows.filter((item) => Rules.nameKey(item.name) !== oldKey);
  const clean = String(newName == null ? '' : newName).trim();
  return clean ? rememberAccount(rest, clean, opt) : rest.slice(0, Number(opt.max) || RECENT_ACCOUNTS_MAX);
}

/**
 * 把一个名字从列表里去掉。
 *
 * 什么时候用：**服务端明确回了「名字或密码不对」**的时候（见 app.js 里那处调用）。
 * 这条捷径是为了少打一遍名字，不是档案 —— 一个登不上去的名字留在那儿，
 * 只会让人反复撞上同一句话（改过名字之后旧名字就是这么留下来的）。
 * 所以只在「凭据明确不对」时删；网络断了 / 5xx / 被限速 一律不删（那不是这个名字的问题）。
 */
export function forgetRecentAccount(list, name) {
  const rows = Array.isArray(list) ? list : [];
  const key = Rules.nameKey(name);
  if (!key) return rows.slice(0, RECENT_ACCOUNTS_MAX);
  return rows.filter((item) => Rules.nameKey(item.name) !== key);
}

/**
 * 输入框里那几个字能匹配谁：**按前缀**（不分大小写）。
 * 空输入 = 全都列出来（点一下名字框看到的就是「最近登录过的」）。
 */
export function matchRecentAccounts(list, query, options) {
  const opt = options || {};
  const limit = Number(opt.limit) || RECENT_ACCOUNTS_MAX;
  const rows = Array.isArray(list) ? list : [];
  const needle = Rules.nameKey(query);
  const matched = needle ? rows.filter((item) => Rules.nameKey(item.name).indexOf(needle) === 0) : rows;
  return matched.slice(0, limit);
}

/* ── 画头像 ─────────────────────────────────────────────── */

/**
 * 把这个头像画进一个元素里。
 *
 * 页面**只调这一个**函数：首字母写进 `.avatar__text`，底色走 `--avatar-bg`
 * （让 CSS 决定形状和大小）。认不出来的头像由 avatarView 回落成首字母，
 * 所以这里永远不会画出一块空白。
 *
 * 这个项目只做首字母头像（不做 emoji、不做上传图片）—— 理由写在 lib/auth-rules.js 里。
 */
export function paintAvatar(root, user) {
  if (!root) return null;
  const view = Rules.avatarView(user);
  const text = root.querySelector ? root.querySelector('.avatar__text') : null;
  if (text) text.textContent = view.text;
  if (root.dataset) root.dataset.kind = (Rules.normalizeAvatar(user && user.avatar) || {}).kind || 'initial';
  if (root.style && root.style.setProperty) root.style.setProperty('--avatar-bg', view.color || 'transparent');
  root.setAttribute('aria-label', view.label);
  root.setAttribute('title', view.label);
  return view;
}

/* ── 提交之前先自己看一眼 ───────────────────────────────── */

/**
 * 返回一句给人看的话，空串表示「可以提交」。
 *
 * mode: 'login' | 'register' | 'name' | 'password' | 'recover'
 * 登录**不查密码长度**：规则可能变过，老账号的密码长短不该在登录框上被拦下来
 *（那样人只会看到一个自己的密码明明是对的错误）。
 */
export function authFormError(input) {
  const form = input || {};
  const mode = form.mode;
  const name = form.name;
  const password = form.password;
  const confirm = form.confirm || '';
  const newPassword = form.newPassword || '';
  const code = form.code || '';

  if (mode === 'name') {
    // 改名字只查名字：它是个显示用的名字，改它不要密码
    const checked = Rules.validateName(name);
    return checked.ok ? '' : checked.error;
  }
  if (mode === 'password') {
    if (!password) return '请填原密码';
    const checked = Rules.validatePassword(newPassword, { name });
    if (!checked.ok) return checked.error;
    if (newPassword !== confirm) return '两次输入的新密码不一样';
    if (newPassword === password) return '新密码和原密码一样';
    return '';
  }
  if (mode === 'recover') {
    if (!String(name == null ? '' : name).trim()) return '请填名字';
    // 恢复码读得宽松（空格、大小写、漏掉的短横线都不计较），但不合法的要当场说清楚
    if (!Rules.isRecoveryCode(code)) return '恢复码是 12 位，像 ABCD-EFGH-JKMN 这样；抄的时候可能漏了一位';
    const checkedNew = Rules.validatePassword(newPassword, { name });
    if (!checkedNew.ok) return checkedNew.error;
    if (newPassword !== confirm) return '两次输入的新密码不一样';
    return '';
  }
  if (!String(name == null ? '' : name).trim()) return '请填一个名字';
  if (!password) return '请填一个密码';
  if (mode === 'register') {
    const checkedName = Rules.validateName(name);
    if (!checkedName.ok) return checkedName.error;
    const checkedPassword = Rules.validatePassword(password, { name });
    if (!checkedPassword.ok) return checkedPassword.error;
    if (password !== confirm) return '两次输入的密码不一样';
  }
  return '';
}

export const formatRecoveryCode = Rules.formatRecoveryCode;
export const isRecoveryCode = Rules.isRecoveryCode;
export const passwordHint = Rules.passwordHint;
