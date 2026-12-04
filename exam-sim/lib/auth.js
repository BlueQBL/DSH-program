/*!
 * 账号体系的服务端那一半（lib/auth.js，仅服务端）
 *
 * 只用 node:crypto 和 node:fs —— 这个项目零依赖，账号也不破例。
 *
 * 四条底线（每条都有测试）：
 *   1. **密码永不明文落盘**：scrypt + 随机盐，只存哈希和参数；比较用 timingSafeEqual
 *      （`===` 会在第一个不同字节上早退，等于把哈希一个字节一个字节地漏出去）。
 *   2. **令牌自己签**：HMAC-SHA256，带过期时间和「令牌版本 tv」—— 改密码就把 tv 加一，
 *      所有旧令牌立刻作废，不用维护黑名单。
 *   3. **账号文件坏了就报错，绝不当成空**：静默从零开始 = 清空所有人的账号，
 *      而且谁都能拿原来的名字重新注册一遍，这比服务起不来严重得多。
 *   4. **Cookie 是 HttpOnly + SameSite=Lax**：页面脚本读不到它（XSS 也偷不走）；
 *      本机 http 下不加 Secure（加了这条 Cookie 就永远发不出去，登录会「成功」但立刻失效）。
 *
 * 名字/密码规则和权限判断在 lib/auth-rules.js（浏览器也读同一份）。
 */
'use strict';

const { createHmac, randomBytes, scryptSync, timingSafeEqual } = require('node:crypto');
const fsp = require('node:fs/promises');
const path = require('node:path');

const Rules = require('./auth-rules.js');

/** 会话 Cookie 的名字。改名 = 把所有已登录的人踢下线 */
const TOKEN_COOKIE = 'zhujuan_session';

/** 勾了「记住我」：30 天；不勾就是浏览器会话 Cookie（关掉浏览器就没了） */
const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * scrypt 参数。N=16384 是「本地够用、又不至于让每次登录卡住」的档位（几十毫秒）。
 * 参数**跟着每条记录存**：以后要调高，老记录照样能验证，不用逼所有人改密码。
 */
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64, maxmem: 64 * 1024 * 1024 };

const b64url = (buf) => Buffer.from(buf).toString('base64url');

/* ── 密码 ───────────────────────────────────────────────── */

/** 用随机盐算一次密码哈希。返回值整体就是「密码记录」，直接存进账号条目 */
function hashPassword(password, options) {
  const opt = options || {};
  const salt = typeof opt.salt === 'string' && opt.salt ? opt.salt : randomBytes(16).toString('hex');
  const hash = scryptSync(String(password), salt, SCRYPT.keylen, {
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
    maxmem: SCRYPT.maxmem,
  });
  return { algorithm: 'scrypt', salt, hash: hash.toString('hex'), N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, keylen: SCRYPT.keylen };
}

/**
 * 验证密码。任何形状不对的记录（手改过的、旧版本留下的、根本不是对象）都返回 false，
 * 而不是抛异常 —— 认证路径上「异常」和「失败」必须走同一个出口，
 * 否则一条坏记录就能 500 掉整个登录接口。
 */
function verifyPassword(password, record) {
  if (!record || typeof record !== 'object') return false;
  if (typeof record.salt !== 'string' || typeof record.hash !== 'string') return false;
  if (!record.salt || !record.hash) return false;

  const expected = Buffer.from(record.hash, 'hex');
  if (!expected.length) return false;

  let actual;
  try {
    actual = scryptSync(String(password), record.salt, Number(record.keylen) || SCRYPT.keylen, {
      N: Number(record.N) || SCRYPT.N,
      r: Number(record.r) || SCRYPT.r,
      p: Number(record.p) || SCRYPT.p,
      maxmem: SCRYPT.maxmem,
    });
  } catch {
    return false;
  }
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

/**
 * 名字不存在时也要算一次哈希再返回失败。
 * 否则「查无此人」会比「密码错」快几十毫秒，等于把「这个账号存在吗」直接告诉了对方。
 */
const DUMMY_PASSWORD = hashPassword('zhujuan-dummy-password-for-timing');

function burnPasswordCheck(password) {
  verifyPassword(String(password == null ? '' : password), DUMMY_PASSWORD);
  return false;
}

/* ── 令牌 ───────────────────────────────────────────────── */

/**
 * 签一个令牌：`base64url(载荷).base64url(HMAC)`。
 * 载荷是**明文可读的**（uid / tv / iat / exp）—— 刻意不加密：里面没有秘密，
 * 出问题时能直接 base64 解开看一眼。**能不能信全靠签名。**
 */
function signToken(payload, secret) {
  const body = b64url(JSON.stringify(payload));
  return `${body}.${sign(body, secret)}`;
}

function sign(body, secret) {
  return createHmac('sha256', String(secret)).update(body).digest('base64url');
}

/**
 * 验令牌。返回载荷或 null。
 * 形状不对、签名不对、字段不全、过期 —— 一律 null，不区分原因（不给人当探测器用）。
 * `now` 可注入：测试要拿它把「过期」摆到眼前。
 */
function verifyToken(token, secret, options) {
  const now = (options && options.now) || Date.now();
  if (typeof token !== 'string' || !secret) return null;
  const dot = token.indexOf('.');
  if (dot <= 0 || dot === token.length - 1) return null;
  const body = token.slice(0, dot);
  const given = token.slice(dot + 1);

  const expected = sign(body, secret);
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object') return null;
  if (typeof payload.uid !== 'string' || !payload.uid) return null;
  if (!Number.isFinite(payload.exp) || payload.exp <= now) return null;
  return payload;
}

/** 给某个人签一个会话令牌 */
function issueToken(user, secret, options) {
  const opt = options || {};
  const ttl = Number(opt.ttlMs) > 0 ? Number(opt.ttlMs) : TOKEN_TTL_MS;
  const now = typeof opt.now === 'number' ? opt.now : Date.now();
  return {
    token: signToken({ uid: user.id, tv: Number(user.tokenVersion) || 1, iat: now, exp: now + ttl }, secret),
    expiresAt: now + ttl,
    ttlMs: ttl,
  };
}

/* ── Cookie ─────────────────────────────────────────────── */

function readCookie(header, name) {
  const parts = String(header == null ? '' : header).split(';');
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      return '';
    }
  }
  return '';
}

/** 下发会话 Cookie。remember=false 时不带 Max-Age → 关掉浏览器就失效 */
function sessionCookie(token, options) {
  const opt = options || {};
  const parts = [`${TOKEN_COOKIE}=${encodeURIComponent(token)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax'];
  if (Number(opt.maxAgeSeconds) > 0) parts.push(`Max-Age=${Math.floor(opt.maxAgeSeconds)}`);
  if (opt.secure) parts.push('Secure');
  return parts.join('; ');
}

/** 退出登录：用立刻过期的空值覆盖 */
function clearSessionCookie() {
  return `${TOKEN_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

/* ── 登录限速 ───────────────────────────────────────────── */

/**
 * 登录/注册失败限速（只在内存里，进程重启即清零）。
 * 为什么必须有：没有它，一个脚本能对着 8 位密码安静地试一整夜。
 * 为什么不「锁定账号」：那等于给了攻击者一把把别人锁在门外的开关 ——
 * 这里按 **IP + 名字** 计数，试错成本上去了，正常用户换个拼写照常能进。
 */
function createRateLimiter(options) {
  const opt = options || {};
  const max = Number(opt.max) > 0 ? Number(opt.max) : 8;
  const windowMs = Number(opt.windowMs) > 0 ? Number(opt.windowMs) : 10 * 60 * 1000;
  const now = typeof opt.now === 'function' ? opt.now : () => Date.now();
  const hits = new Map();

  const prune = (key, at) => {
    const list = (hits.get(key) || []).filter((t) => at - t < windowMs);
    if (list.length) hits.set(key, list);
    else hits.delete(key);
    return list;
  };

  return {
    check(key) {
      const at = now();
      const list = prune(String(key), at);
      if (list.length < max) return { allowed: true, retryAfterMs: 0 };
      return { allowed: false, retryAfterMs: Math.max(0, windowMs - (at - list[0])) };
    },
    fail(key) {
      const at = now();
      const list = prune(String(key), at);
      list.push(at);
      hits.set(String(key), list);
      return { allowed: list.length < max, retryAfterMs: 0 };
    },
    reset(key) {
      hits.delete(String(key));
    },
  };
}

/* ── 账号存储 ───────────────────────────────────────────── */

async function readJson(file, fallback) {
  let raw;
  try {
    raw = await fsp.readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw err;
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`账号文件不是合法 JSON：${path.basename(file)}`);
  }
}

async function writeJson(file, data) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
  let lastError = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await fsp.rename(tmp, file);
      return;
    } catch (err) {
      lastError = err;
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) break;
      await new Promise((resolve) => setTimeout(resolve, 15 * (attempt + 1)));
    }
  }
  await fsp.rm(tmp, { force: true }).catch(() => {});
  throw lastError;
}

function publicUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    name: user.name,
    createdAt: user.createdAt,
    tokenVersion: Number(user.tokenVersion) || 1,
  };
}

function newId() {
  return `u_${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;
}

/**
 * 账号表。结构：{ version: 1, users: [ {id, name, nameKey, password, createdAt, tokenVersion} ] }
 * nameKey 是 normalize 之后的小写名：查重和登录都靠它，避免「张三」和「张三 」是两个人。
 */
function createUserStore(options) {
  const opt = options || {};
  const file = opt.file || path.join(process.cwd(), 'data', 'users.json');
  let cache = null;
  let loading = null;
  let writeChain = Promise.resolve();

  async function load() {
    if (cache) return cache;
    if (!loading) {
      loading = (async () => {
        const raw = await readJson(file, null);
        if (raw === null) {
          cache = { version: 1, users: [] };
          return cache;
        }
        if (!raw || typeof raw !== 'object' || !Array.isArray(raw.users)) {
          // 坏文件不当空 —— 见文件头第 3 条
          throw new Error('账号文件结构不对（缺 users 数组），为了不把已有账号当空，先停用登录');
        }
        cache = { version: Number(raw.version) || 1, users: raw.users };
        return cache;
      })().finally(() => {
        loading = null;
      });
    }
    return loading;
  }

  function save() {
    const snapshot = JSON.parse(JSON.stringify(cache));
    writeChain = writeChain.catch(() => {}).then(() => writeJson(file, snapshot));
    return writeChain;
  }

  const store = {
    file,

    async all() {
      const data = await load();
      return data.users.slice();
    },

    async count() {
      const data = await load();
      return data.users.length;
    },

    async byId(id) {
      const data = await load();
      return data.users.find((user) => user.id === id) || null;
    },

    async byName(name) {
      const data = await load();
      const key = Rules.normalizeUsername(name).toLowerCase();
      return data.users.find((user) => user.nameKey === key) || null;
    },

    /**
     * 注册。名字已存在返回 { error }（不抛异常：这是预期内的失败）。
     * @returns {{user?: object, error?: string}}
     */
    async register({ name, password }) {
      const nameCheck = Rules.validateUsername(name);
      if (!nameCheck.ok) return { error: nameCheck.message };
      const passCheck = Rules.validatePassword(password);
      if (!passCheck.ok) return { error: passCheck.message };

      const data = await load();
      const nameKey = nameCheck.name.toLowerCase();
      if (data.users.some((user) => user.nameKey === nameKey)) {
        return { error: `「${nameCheck.name}」这个名字已经有人用了，换一个` };
      }

      const user = {
        id: newId(),
        name: nameCheck.name,
        nameKey,
        password: hashPassword(password),
        createdAt: new Date().toISOString(),
        tokenVersion: 1,
      };
      data.users.push(user);
      await save();
      return { user: publicUser(user), record: user };
    },

    /**
     * 校验名字 + 密码。成功返回 user，失败返回 null（不区分「没这人」和「密码错」）。
     */
    async authenticate(name, password) {
      const user = await store.byName(name);
      if (!user) {
        burnPasswordCheck(password);
        return null;
      }
      if (!verifyPassword(password, user.password)) return null;
      return publicUser(user);
    },

    /** 改密码 / 强制下线：tokenVersion +1，旧令牌全部作废 */
    async bumpTokenVersion(id) {
      const data = await load();
      const user = data.users.find((item) => item.id === id);
      if (!user) return null;
      user.tokenVersion = (Number(user.tokenVersion) || 1) + 1;
      await save();
      return publicUser(user);
    },

    async setPassword(id, password) {
      const check = Rules.validatePassword(password);
      if (!check.ok) return { error: check.message };
      const data = await load();
      const user = data.users.find((item) => item.id === id);
      if (!user) return { error: '账号不存在' };
      user.password = hashPassword(password);
      user.tokenVersion = (Number(user.tokenVersion) || 1) + 1;
      await save();
      return { user: publicUser(user) };
    },

    publicUser,
  };

  return store;
}

/** 读或生成签名密钥（落在 data/auth-secret，不进账号文件） */
async function loadSecret(file) {
  try {
    const existing = (await fsp.readFile(file, 'utf8')).trim();
    if (existing.length >= 32) return existing;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const secret = randomBytes(32).toString('hex');
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, secret, 'utf8');
  return secret;
}

module.exports = {
  TOKEN_COOKIE,
  TOKEN_TTL_MS,
  hashPassword,
  verifyPassword,
  signToken,
  verifyToken,
  issueToken,
  readCookie,
  sessionCookie,
  clearSessionCookie,
  createRateLimiter,
  createUserStore,
  loadSecret,
  publicUser,
};
