/*!
 * 账号与权限规则（lib/auth-rules.js）
 *
 * 这个文件**浏览器和服务端共用同一份**：名字/密码的规矩，以及「谁能看到谁、谁能改谁」。
 * 为什么必须共用：规则一旦两边各写一套就会慢慢分叉，而最危险的分叉是
 * **前端拦了、后端没拦** —— 绕过页面直接发请求就进去了。所以这里只有纯函数：
 * 不碰 DOM、不碰 node:crypto，两边都能跑，也被同一批纯函数测试盯着。
 *
 * 权限模型（本机的实际情况）：
 *   题库有一个 owner 字段，可能是用户 id，也可能是 null（无主 = 装登录功能之前建的库）。
 *
 *   | 谁在看 | 能看到什么                              | 能改什么            |
 *   | 游客（未登录） | **全部题库**（含别人名下的）      | 只有无主题库        |
 *   | 登录用户 | 自己的 + 无主题库（别人的根本不出现） | 自己的 + 无主题库   |
 *
 * 「游客能看全部」是需求原话。这句话的实际含义要说清：**登录不是一道锁**，
 * 它只是把「看到的东西」按人收窄。真要把题库藏起来，得让游客也走可见性规则
 * （见 canViewBank 里那一行注释）。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.ExamAuthRules = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const USERNAME_MIN = 2;
  const USERNAME_MAX = 20;
  const PASSWORD_MIN = 8;
  const PASSWORD_MAX = 200;

  /* ── 名字 / 密码 ────────────────────────────────────────── */

  /** 去掉首尾空白、把连续空白压成一个 —— 注册和登录都先过这一道，免得「张三 」和「张三」是两个人 */
  function normalizeUsername(raw) {
    return String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
  }

  /**
   * 名字规则：2–20 个字符，中文 / 英文 / 数字 / 下划线 / 短横线。
   * 不允许空格，是为了让「登录名」这种东西在终端和 URL 里都好处理。
   */
  function validateUsername(raw) {
    const name = normalizeUsername(raw);
    if (!name) return { ok: false, message: '请填一个名字' };
    // 用 Array.from 按「字符」算长度：'张三' 是 2 个字符，不是 6
    const chars = Array.from(name);
    if (chars.length < USERNAME_MIN) return { ok: false, message: `名字至少 ${USERNAME_MIN} 个字符` };
    if (chars.length > USERNAME_MAX) return { ok: false, message: `名字最多 ${USERNAME_MAX} 个字符` };
    if (!/^[\u4e00-\u9fa5A-Za-z0-9_-]+$/.test(name)) {
      return { ok: false, message: '名字只能用中文、字母、数字、下划线或短横线（不要空格和符号）' };
    }
    return { ok: true, message: '', name };
  }

  /** 密码规则：只看长度。别搞复杂度那一套 —— 强制符号只会让人写 Password1! */
  function validatePassword(raw) {
    const password = String(raw == null ? '' : raw);
    if (!password) return { ok: false, message: '请填密码' };
    if (password.length < PASSWORD_MIN) return { ok: false, message: `密码至少 ${PASSWORD_MIN} 位` };
    if (password.length > PASSWORD_MAX) return { ok: false, message: `密码最多 ${PASSWORD_MAX} 位` };
    if (!password.trim()) return { ok: false, message: '密码不能全是空格' };
    return { ok: true, message: '' };
  }

  /* ── 权限：纯函数，前后端共用 ──────────────────────────── */

  /** 题库的主人是谁（'' 表示无主） */
  function ownerOf(bank) {
    if (!bank || typeof bank !== 'object') return '';
    return typeof bank.owner === 'string' ? bank.owner : '';
  }

  function isPublicBank(bank) {
    return ownerOf(bank) === '';
  }

  function isMyBank(actor, bank) {
    const owner = ownerOf(bank);
    return Boolean(actor && actor.id && owner && owner === actor.id);
  }

  /**
   * 能不能看到这个题库。
   * 游客那一行就是需求：「不登录才能看到所有的」。
   * 哪天真要把题库藏起来，把 `if (!actor) return true;` 改成
   * `if (!actor) return isPublicBank(bank);` 就行 —— 但那等于改需求，别顺手改。
   */
  function canViewBank(actor, bank) {
    if (!bank || typeof bank !== 'object') return false;
    if (!actor || !actor.id) return true; // 游客：全部可见
    return isPublicBank(bank) || isMyBank(actor, bank);
  }

  /**
   * 能不能改这个题库（改名 / 改题 / 删题 / 追加导入 / 删库）。
   * 无主题库谁都能改 —— 这是装登录功能之前的全部用法，不能因为加了账号就把老数据锁死。
   */
  function canWriteBank(actor, bank) {
    if (!bank || typeof bank !== 'object') return false;
    if (isPublicBank(bank)) return true;
    return isMyBank(actor, bank);
  }

  /** 能不能把这个无主题库认领到自己名下 */
  function canClaimBank(actor, bank) {
    return Boolean(actor && actor.id) && isPublicBank(bank);
  }

  /** 列表过滤：一个题库都看不到的人，返回空数组（不是报错） */
  function visibleBanks(actor, banks) {
    return (Array.isArray(banks) ? banks : []).filter((bank) => canViewBank(actor, bank));
  }

  /** 给前端看的「当前模式」一句话 */
  function describeScope(actor) {
    return actor && actor.id
      ? { mode: 'user', label: '只显示你的题库', hint: '登录状态：还能看到装账号之前留下的无主题库（可以认领）' }
      : { mode: 'guest', label: '游客模式：能看到全部题库', hint: '登录后只会看到自己上传的题库' };
  }

  return {
    USERNAME_MIN,
    USERNAME_MAX,
    PASSWORD_MIN,
    PASSWORD_MAX,
    normalizeUsername,
    validateUsername,
    validatePassword,
    ownerOf,
    isPublicBank,
    isMyBank,
    canViewBank,
    canWriteBank,
    canClaimBank,
    visibleBanks,
    describeScope,
  };
});
