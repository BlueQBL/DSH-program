/*!
 * 蓝晒 · AI 图片生成器 —— 账号规则（auth-rules.js，前后端共用）
 *
 * 名字 / 密码的规矩，**浏览器与服务端读的是同一个文件**。
 * 为什么必须共用：规则一旦两边各写一套就会慢慢分叉。轻的分叉是「前端说能过、后端说不行」，
 * 重的那种是**前端拦了、后端没拦** —— 绕过页面直接发请求就进去了。
 *
 * 所以这里只有纯函数和常量：不碰 DOM、不碰 node:crypto，两边都跑得起来。
 * 服务端那一半（密码哈希、令牌签名、账号文件）在 lib/users.js 里 —— 那些**只能**在服务端跑。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.LanShaiAuthRules = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const USERNAME_MIN = 2;
  const USERNAME_MAX = 20;
  const PASSWORD_MIN = 8;
  const PASSWORD_MAX = 200;

  /**
   * 恢复码的格式：三组四位，中间短横线。字母表去掉了 I / O / 0 / 1
   *（抄写时最容易看错的四个），剩下的都是不会认错的字符。
   */
  const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const RECOVERY_GROUPS = 3;
  const RECOVERY_GROUP_LEN = 4;

  /** 没登录时的主人：登录后写下的东西归账号，退出登录再看还是这一桶 */
  const LOCAL_OWNER = 'local';

  /** 名字：去掉首尾空白。**不改内部空白** —— 名字里有空格是「不合法」，不是「帮你改掉」 */
  function normalizeName(raw) {
    return typeof raw === 'string' ? raw.trim() : '';
  }

  /** 判重名的键：大小写不敏感（Alice 和 alice 是同一个人，不然会出现两个「看起来一样」的账号） */
  function nameKey(name) {
    return normalizeName(name).toLowerCase();
  }

  /**
   * 名字的合法性。
   * 允许中文、字母、数字、下划线、短横线；不许有空格和别的符号 ——
   * 名字会出现在账号菜单、日志和社区的署名里，能省掉一类「奇怪字符」的问题。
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
   * 只挡三类：**太短**、**太长**和**和名字一样**。刻意不搞「必须有大写 + 数字 + 符号」那一套 ——
   * 那套规则把人逼去用 `Passw0rd!` 这种既难记又好猜的东西。长度是这里唯一有意义的硬指标。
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

  /** 密码强度提示（纯提示，不拦提交）。只说「弱」会让人不知道该改什么，所以带理由 */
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

  /* ── 主人（owner） ──────────────────────────────────────── */

  /**
   * 把任意输入收成一个能当键用的主人值（认不出来就退回 local）。
   *
   * 主人键会写进每条记录、每个分享、每套自己存的配方里 —— 所以只允许 `[A-Za-z0-9_-]`，
   * 长度也收住：它是要进 JSON、也可能进文件名（导出）的东西。
   */
  function normalizeOwner(raw) {
    const text = String(raw == null ? '' : raw).trim();
    return /^[A-Za-z0-9_-]{1,40}$/.test(text) ? text : LOCAL_OWNER;
  }

  /** 这条记录归不归这个主人 */
  function ownsThing(thing, owner) {
    const mine = normalizeOwner(owner);
    return normalizeOwner(thing && thing.owner) === mine;
  }

  /* ── 头像：不做了，只有「首字母 + 按名字算的颜色」 ─────────── */

  /** 首字母头像的底色：都在相纸（#e9f1f4）上压得住白字 */
  const AVATAR_COLORS = ['#113a58', '#1a5075', '#2a6f97', '#2f6b4f', '#8c3a5c', '#6b4c2a'];

  /**
   * 从名字里挑一个底色。同一个名字永远得到同一个颜色（按码点求和取模）——
   * 改天再看还是这个色，不用把「自动挑的颜色」也存起来。
   */
  function avatarColorFor(seed) {
    const sum = Array.from(String(seed == null ? '' : seed)).reduce(
      (acc, ch) => acc + (ch.codePointAt(0) || 0),
      0
    );
    return AVATAR_COLORS[sum % AVATAR_COLORS.length];
  }

  /** 「这个账号该画成什么」——页面只问这一个函数，不再自己判断 */
  function avatarView(user) {
    const name = normalizeName(user && user.name) || '?';
    return {
      text: initialChar(name),
      color: avatarColorFor(nameKey(name)),
      label: `${name}：首字母头像`,
    };
  }

  /**
   * 能发给浏览器的账号信息。
   * **只在这里**决定「哪些字段可以出去」—— 密码哈希、盐、tokenVersion 这些
   * 永远不该离开服务端，而漏字段比漏逻辑更容易发生，所以收成一个函数。
   */
  function publicUser(user) {
    if (!user) return null;
    return {
      id: user.id,
      name: user.name,
      createdAt: user.createdAt || '',
    };
  }

  return {
    USERNAME_MIN,
    USERNAME_MAX,
    PASSWORD_MIN,
    PASSWORD_MAX,
    RECOVERY_ALPHABET,
    RECOVERY_GROUPS,
    RECOVERY_GROUP_LEN,
    LOCAL_OWNER,
    AVATAR_COLORS,
    normalizeName,
    nameKey,
    validateName,
    validatePassword,
    passwordHint,
    initialChar,
    normalizeRecoveryCode,
    isRecoveryCode,
    formatRecoveryCode,
    normalizeOwner,
    ownsThing,
    avatarColorFor,
    avatarView,
    publicUser,
  };
});
