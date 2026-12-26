/*!
 * 拾音 · 语音转写台 —— 账号规则（auth-rules.js）
 *
 * 名字 / 密码 / 头像 / 恢复码的规矩。**纯函数**：不碰文件系统、不碰 node:crypto，
 * 所以它就是「什么算合法」的唯一说法。
 *
 * 和前面三个应用（ai-chat / writing-assistant / ai-image-generator）是同一套路子 ——
 * 规则只写一份，服务端和页面用同一套判据。这里有**两份拷贝**：
 *   · lib/auth-rules.js（这份，CommonJS，服务端 require 它）—— **以它为准**
 *   · js/auth-rules.mjs（ESM，页面 import 它）—— 只做「提交前先说一遍」，
 *     让用户不用等服务端来回。
 *
 * 为什么明知道要拷贝还拷：这个项目的 lib/ 整个是**不给浏览器取**的（静态服务会 403，
 * 那条不变量「浏览器能取到的东西里不含鉴权代码」值得守住，见 README 第 11 节）。
 * 而服务端又跑不了 js/ 里的 ES 模块（package.json 没有 type: module，Node 会把
 * .js 当 CommonJS 解析）。所以只剩两条路：把 lib 开放给浏览器，或者拷贝一份。
 *
 * 拷贝的风险是**两份慢慢分叉**，所以 test/auth.test.js 里有一条测试把两份都加载进来，
 * 拿同一张输入表逐个函数比对输出 —— 只要有一个结果不一样就变红。
 * 那份测试就是这个决定的代价，也是它成立的前提。
 */
'use strict';

const USERNAME_MIN = 2;
const USERNAME_MAX = 20;
const PASSWORD_MIN = 8;
const PASSWORD_MAX = 200;

/**
 * 恢复码：三组四位，`ABCD-EFGH-JKMN`。
 * 字母表去掉了 I / O / 0 / 1 —— 抄写时最容易看错的四个，剩下的都不容易认错。
 */
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const RECOVERY_GROUPS = 3;
const RECOVERY_GROUP_LEN = 4;

/**
 * 首字母头像的底色。都在机身银灰（#e9edf0）上压得住白字 ——
 * 太浅的底会让首字母糊成一片。
 */
const AVATAR_COLORS = [
  '#a8431f', '#1b524c', '#29496b', '#7c2f13',
  '#2f6f6b', '#4a4468', '#2f5d33', '#5c4a1f',
];

/** 名字：去掉首尾空白。**不改内部空白** —— 名字里有空格是「不合法」，不是「帮你改掉」 */
function normalizeName(raw) {
  return typeof raw === 'string' ? raw.trim() : '';
}

/** 判重名的键：大小写不敏感（Ali 和 ali 是同一个人，不然会出现两个「看起来一样」的账号） */
function nameKey(name) {
  return normalizeName(name).toLowerCase();
}

/**
 * 名字的合法性。
 * 允许中文、字母、数字、下划线、短横线；不许有空格和别的符号 ——
 * 名字会出现在账号菜单、导出文件名和日志里，能省掉一类「奇怪字符」的问题。
 */
function validateName(raw) {
  const name = normalizeName(raw);
  if (!name) return { ok: false, error: '请填一个名字' };
  if (name.length < USERNAME_MIN) return { ok: false, error: `名字至少 ${USERNAME_MIN} 个字` };
  if (name.length > USERNAME_MAX) return { ok: false, error: `名字最多 ${USERNAME_MAX} 个字` };
  if (/\s/.test(name)) return { ok: false, error: '名字里不能有空格' };
  if (!/^[\w\u4e00-\u9fa5-]+$/.test(name)) {
    return { ok: false, error: '名字只能用中文、字母、数字、下划线和短横线' };
  }
  return { ok: true, name };
}

/**
 * 密码的合法性。
 *
 * 只挡三类：**太短**、**太长**、**和名字一样**。刻意不搞「必须有大写 + 数字 + 符号」那一套 ——
 * 那套规则把人逼去用 `Passw0rd!` 这种既难记又好猜的东西。长度是这里唯一有意义的硬指标。
 * 强度提示（passwordHint）只作提示，不拦人。
 */
function validatePassword(raw, options) {
  const password = typeof raw === 'string' ? raw : '';
  const name = (options && options.name) || '';
  if (!password) return { ok: false, error: '请填一个密码' };
  if (password.length < PASSWORD_MIN) return { ok: false, error: `密码至少 ${PASSWORD_MIN} 位` };
  if (password.length > PASSWORD_MAX) return { ok: false, error: `密码最多 ${PASSWORD_MAX} 位` };
  if (name && password.toLowerCase() === nameKey(name)) {
    return { ok: false, error: '密码不能和名字一样' };
  }
  return { ok: true };
}

/**
 * 密码强度提示（纯提示，不拦提交）。
 * 返回值带一句**说得出理由**的话：只说「弱」会让人不知道该改什么。
 */
function passwordHint(raw) {
  const password = typeof raw === 'string' ? raw : '';
  if (!password) return { level: 'empty', text: '' };
  const classes = [
    /[a-z]/.test(password),
    /[A-Z]/.test(password),
    /\d/.test(password),
    /[^A-Za-z0-9]/.test(password),
  ].filter(Boolean).length;

  if (password.length < PASSWORD_MIN) {
    return { level: 'weak', text: `还差 ${PASSWORD_MIN - password.length} 位` };
  }
  if (/^\d+$/.test(password)) return { level: 'weak', text: '全是数字，容易被猜到' };
  if (classes === 1 && password.length < 12) return { level: 'ok', text: '能用；再长一点更稳' };
  if (password.length >= 12 && classes >= 3) return { level: 'good', text: '很稳' };
  return { level: 'ok', text: '还行' };
}

/** 首字母：拉丁字母转大写，中文照原样，实在没有就用问号 */
function initialChar(name) {
  const first = Array.from(normalizeName(name))[0] || '?';
  return /[a-z]/.test(first) ? first.toUpperCase() : first;
}

/**
 * 从名字里挑一个底色。
 * 同一个名字永远得到同一个颜色（按码点求和取模）—— 改天再看还是这个色，
 * 不用把「自动挑的颜色」也存起来。
 */
function avatarColorFor(seed) {
  const sum = Array.from(String(seed == null ? '' : seed)).reduce(
    (acc, ch) => acc + (ch.codePointAt(0) || 0),
    0
  );
  return AVATAR_COLORS[sum % AVATAR_COLORS.length];
}

/* ── 恢复码 ─────────────────────────────────────────────── */

/**
 * 把用户抄下来的恢复码整理成标准形状：去空白、去短横线、转大写。
 * **宽容地读**：`abcd-efgh-jkmn`、`ABCD EFGH JKMN`、`abcdefghjkmn` 都认 ——
 * 人抄一串码时出现的空格、大小写、漏打短横线，都不该让「找回密码」失败。
 */
function normalizeRecoveryCode(raw) {
  return String(raw == null ? '' : raw).toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** 是不是一个形状正确的恢复码（12 位，只含字母表里的字符） */
function isRecoveryCode(raw) {
  const code = normalizeRecoveryCode(raw);
  if (code.length !== RECOVERY_GROUPS * RECOVERY_GROUP_LEN) return false;
  for (const ch of code) {
    if (RECOVERY_ALPHABET.indexOf(ch) < 0) return false;
  }
  return true;
}

/** 12 位裸码 → `ABCD-EFGH-JKMN` 这种给人抄的写法 */
function formatRecoveryCode(raw) {
  const code = normalizeRecoveryCode(raw);
  const groups = [];
  for (let i = 0; i < code.length; i += RECOVERY_GROUP_LEN) {
    groups.push(code.slice(i, i + RECOVERY_GROUP_LEN));
  }
  return groups.join('-');
}

/* ── 留档的主人 ─────────────────────────────────────────── */

/**
 * 没登录时留档的主人：『local』。
 * 登录之后留档归到账号 id 那一桶；退出登录回到这一桶 —— **不是清空**。
 */
const LOCAL_OWNER = 'local';

/**
 * 把任意输入收成一个能当文件名 / 桶名用的主人键（没有或不合形状就退回 local）。
 * 它必须活在这里（纯函数、无依赖），因为 record.js / store.js / server.js 都要用它，
 * 而 record.js 是不该去 require 带 crypto 的 auth.js 的。
 */
function normalizeOwner(raw) {
  const text = String(raw == null ? '' : raw).trim();
  return /^[A-Za-z0-9_-]{1,40}$/.test(text) ? text : LOCAL_OWNER;
}

/* ── 头像 ───────────────────────────────────────────────── */

/**
 * 头像只做「首字母 + 一个底色」，**不做上传图片**。
 *
 * 前面三个应用里有 emoji 头像和上传头像（要 canvas 压缩、类型白名单、体积上限那几道闸）。
 * 这个工具没跟着抄：账号是自用的，头像只是账号菜单里那一个小圆点，
 * 为它引一整套图片处理和另一个能往账号文件里塞字节的口子，换不来什么。
 * 将来真要加，照着 writing-assistant 的 normalizeAvatar 那三种 kind 扩就行 ——
 * 这里的形状已经留好了（kind / color）。
 */
function normalizeAvatar(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.kind === 'initial') {
    const color = typeof raw.color === 'string' && AVATAR_COLORS.indexOf(raw.color) >= 0 ? raw.color : null;
    return { kind: 'initial', color };
  }
  return null;
}

/**
 * 「这个头像该画成什么」——**页面只问这一个函数**，不再自己判断 kind。
 * 认不出来的头像（手改过的数据）自动回落到「首字母 + 按名字算的颜色」，不会画出一块空白。
 */
function avatarView(user) {
  const name = normalizeName(user && user.name) || '?';
  const avatar = normalizeAvatar(user && user.avatar) || { kind: 'initial', color: null };
  return {
    text: initialChar(name),
    color: avatar.color || avatarColorFor(nameKey(name)),
    label: `${name}：首字母头像`,
  };
}

/**
 * 能发给浏览器的账号信息。
 * **只在这里**决定「哪些字段可以出去」—— 密码哈希、盐、tokenVersion、恢复码哈希
 * 永远不该离开服务端，而漏字段比漏逻辑更容易发生，所以收成一个函数。
 */
function publicUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    name: user.name,
    createdAt: user.createdAt,
    avatar: normalizeAvatar(user.avatar) || { kind: 'initial', color: null },
  };
}

module.exports = {
  USERNAME_MIN,
  USERNAME_MAX,
  PASSWORD_MIN,
  PASSWORD_MAX,
  RECOVERY_ALPHABET,
  RECOVERY_GROUPS,
  RECOVERY_GROUP_LEN,
  AVATAR_COLORS,
  LOCAL_OWNER,
  normalizeOwner,
  normalizeName,
  nameKey,
  validateName,
  validatePassword,
  passwordHint,
  initialChar,
  avatarColorFor,
  normalizeRecoveryCode,
  isRecoveryCode,
  formatRecoveryCode,
  normalizeAvatar,
  avatarView,
  publicUser,
};
