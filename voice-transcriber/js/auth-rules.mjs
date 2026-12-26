/*!
 * 拾音 · 语音转写台 —— 账号规则（浏览器这一份，js/auth-rules.mjs）
 *
 * **这份是 lib/auth-rules.js 的拷贝**，只做一件事：让页面在提交之前先把不合法的挡下来，
 * 用户不用等服务端来回才看到「密码至少 8 位」。
 *
 * 权威永远是服务端那一份 —— 页面这边拦不住的，服务端照样会拦
 *（绕过页面直接发请求就进去了，那才是真正要防的）。
 *
 * 为什么要拷一份而不是共用同一个文件：lib/ 整个不给浏览器取（静态服务 403），
 * 而服务端又跑不了 ES 模块。理由和代价都写在 lib/auth-rules.js 的文件头里。
 *
 * 两份之间有一条测试盯着（test/auth.test.js 的「两份规则不许分叉」）：
 * 同一个函数、同一张输入表，两边输出必须一模一样。改这里就要改那边。
 */

export const USERNAME_MIN = 2;
export const USERNAME_MAX = 20;
export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 200;

/** 恢复码：三组四位。字母表去掉了 I / O / 0 / 1（抄写时最容易看错的四个） */
export const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const RECOVERY_GROUPS = 3;
export const RECOVERY_GROUP_LEN = 4;

/** 首字母头像的底色（和服务端那份同一张表，顺序也必须一样） */
export const AVATAR_COLORS = [
  '#a8431f', '#1b524c', '#29496b', '#7c2f13',
  '#2f6f6b', '#4a4468', '#2f5d33', '#5c4a1f',
];

export function normalizeName(raw) {
  return typeof raw === 'string' ? raw.trim() : '';
}

export function nameKey(name) {
  return normalizeName(name).toLowerCase();
}

export function validateName(raw) {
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

export function validatePassword(raw, options) {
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

export function passwordHint(raw) {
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

export function initialChar(name) {
  const first = Array.from(normalizeName(name))[0] || '?';
  return /[a-z]/.test(first) ? first.toUpperCase() : first;
}

export function avatarColorFor(seed) {
  const sum = Array.from(String(seed == null ? '' : seed)).reduce(
    (acc, ch) => acc + (ch.codePointAt(0) || 0),
    0
  );
  return AVATAR_COLORS[sum % AVATAR_COLORS.length];
}

export function normalizeRecoveryCode(raw) {
  return String(raw == null ? '' : raw).toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function isRecoveryCode(raw) {
  const code = normalizeRecoveryCode(raw);
  if (code.length !== RECOVERY_GROUPS * RECOVERY_GROUP_LEN) return false;
  for (const ch of code) {
    if (RECOVERY_ALPHABET.indexOf(ch) < 0) return false;
  }
  return true;
}

export function formatRecoveryCode(raw) {
  const code = normalizeRecoveryCode(raw);
  const groups = [];
  for (let i = 0; i < code.length; i += RECOVERY_GROUP_LEN) {
    groups.push(code.slice(i, i + RECOVERY_GROUP_LEN));
  }
  return groups.join('-');
}

/** 没登录时留档的主人；登录之后归到账号 id 那一桶 */
export const LOCAL_OWNER = 'local';

export function normalizeOwner(raw) {
  const text = String(raw == null ? '' : raw).trim();
  return /^[A-Za-z0-9_-]{1,40}$/.test(text) ? text : LOCAL_OWNER;
}

export function normalizeAvatar(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.kind === 'initial') {
    const color = typeof raw.color === 'string' && AVATAR_COLORS.indexOf(raw.color) >= 0 ? raw.color : null;
    return { kind: 'initial', color };
  }
  return null;
}

export function avatarView(user) {
  const name = normalizeName(user && user.name) || '?';
  const avatar = normalizeAvatar(user && user.avatar) || { kind: 'initial', color: null };
  return {
    text: initialChar(name),
    color: avatar.color || avatarColorFor(nameKey(name)),
    label: `${name}：首字母头像`,
  };
}

/** 能发给浏览器的账号信息（服务端那一份也有同名同形的函数，这里留着是为了两边对称） */
export function publicUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    name: user.name,
    createdAt: user.createdAt,
    avatar: normalizeAvatar(user.avatar) || { kind: 'initial', color: null },
  };
}
