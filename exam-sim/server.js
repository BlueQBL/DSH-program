/*!
 * 朱卷 · 考试模拟台 —— 服务端（server.js）
 *
 * 零依赖，只干三件事：
 *   1. 托管页面（index.html / css / js）
 *   2. 把用户上传的题库解析成题目（xlsx / docx / csv / txt / json / 粘贴文本）
 *   3. 提供练习、考试、错题本的接口，数据落在 data/ 下的 JSON 里
 *
 * 用法：node server.js [端口]
 */
'use strict';

const http = require('node:http');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const Parse = require('./lib/parse.js');
const Grade = require('./lib/grade.js');
const Exam = require('./lib/exam.js');
const Store = require('./lib/store.js');
const Demo = require('./lib/demo.js');
const Auth = require('./lib/auth.js');
const Rules = require('./lib/auth-rules.js');

const ROOT = __dirname;
const VERSION = require('./package.json').version;
const PORT = Number(process.argv[2] || process.env.PORT || 5280);
const HOST = process.env.HOST || '127.0.0.1';
const DATA_DIR = process.env.EXAM_DATA_DIR || path.join(ROOT, 'data');
const BODY_LIMIT = 48 * 1024 * 1024; // 48MB：够放一个带图的 xlsx（base64 会膨胀 4/3）
const TMP_TTL = 2 * 60 * 60 * 1000; // 解析预览缓存 2 小时
const MAX_QUESTIONS = 50000;

const banks = Store.createBankStore({ dir: path.join(DATA_DIR, 'banks') });
const progressStore = Store.createProgressStore({ dir: path.join(DATA_DIR, 'progress') });
const TMP_DIR = path.join(DATA_DIR, 'tmp');

/* ── 账号（可选）：登录后只看到自己的题库，游客能看到全部 ── */
const users = Auth.createUserStore({ file: path.join(DATA_DIR, 'users.json') });
const SECRET_FILE = path.join(DATA_DIR, 'auth-secret');
const loginLimiter = Auth.createRateLimiter({ max: 8, windowMs: 10 * 60 * 1000 });
const REGISTER_OPEN = process.env.EXAM_ALLOW_REGISTER !== '0';
let authSecret = '';
/** 账号文件坏了就把登录停掉，但题库照常用（不能因为账号坏了把人锁在门外） */
let authBroken = null;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

/* ── 小工具 ─────────────────────────────────────────────── */

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function fail(res, status, message, extra) {
  sendJson(res, status, { error: String(message || '出错了'), ...(extra || {}) });
}

/* ── 身份：每个请求都算一次「你是谁」 ───────────────────── */

/** 客户端 IP（本机服务，取不到就用固定串；只用于登录限速） */
function clientIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || req.socket?.remoteAddress || 'local';
}

/**
 * 从 Cookie 里解出当前用户。
 * 令牌无效 / 过期 / 账号被删 / tokenVersion 对不上（改过密码）—— 一律当游客，不报错。
 */
async function resolveActor(req) {
  if (authBroken || !authSecret) return null;
  const token = Auth.readCookie(req.headers.cookie, Auth.TOKEN_COOKIE);
  if (!token) return null;
  const payload = Auth.verifyToken(token, authSecret);
  if (!payload) return null;
  let user = null;
  try {
    user = await users.byId(payload.uid);
  } catch {
    return null;
  }
  if (!user) return null;
  if ((Number(user.tokenVersion) || 1) !== Number(payload.tv)) return null;
  return { id: user.id, name: user.name };
}

/** 进度文件按人分开：游客用 <bankId>，登录用户用 <bankId>__<uid> */
function progressKeyFor(actor, bankId) {
  return actor && actor.id ? `${bankId}__${actor.id}` : bankId;
}

function setCookie(res, cookie) {
  const existing = res.getHeader('Set-Cookie');
  const list = existing === undefined ? [] : Array.isArray(existing) ? existing : [existing];
  list.push(cookie);
  res.setHeader('Set-Cookie', list);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > BODY_LIMIT) {
        reject(new Error(`内容太大了（超过 ${Math.round(BODY_LIMIT / 1024 / 1024)}MB），请拆分后再上传`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('请求内容不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

function pickQuestionForClient(question, order) {
  return { ...question, order: Array.isArray(order) && order.length ? order : (question.options || []).map((o) => o.key) };
}

function progressSummary(progress, bank) {
  const wrongMap = progress.wrong || {};
  const wrongIds = Object.keys(wrongMap);
  const byChapter = new Map();
  const byType = {};
  const times = { 1: 0, 2: 0, 3: 0 };
  const index = new Map((bank.questions || []).map((q) => [q.id, q]));
  const today = new Date().toISOString().slice(0, 10);
  let todayWrong = 0;

  for (const qid of wrongIds) {
    const question = index.get(qid);
    const entry = wrongMap[qid] || {};
    const chapter = (question && question.chapter) || '未分章节';
    byChapter.set(chapter, (byChapter.get(chapter) || 0) + 1);
    if (question) byType[question.type] = (byType[question.type] || 0) + 1;
    const t = Math.min(3, Math.max(1, Number(entry.times) || 1));
    times[t] += 1;
    if (String(entry.lastAt || '').slice(0, 10) === today) todayWrong += 1;
  }

  const answered = Number(progress.stats.answered) || 0;
  const correct = Number(progress.stats.correct) || 0;
  return {
    answered,
    correct,
    rate: answered > 0 ? Math.round((correct / answered) * 1000) / 10 : 0,
    wrongTotal: wrongIds.length,
    todayWrong,
    favoriteTotal: (progress.favorites || []).length,
    noteTotal: Object.keys(progress.notes || {}).length,
    wrongByChapter: [...byChapter.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count),
    wrongByType: byType,
    wrongByTimes: times,
    sequential: progress.sequential || { index: 0, groupSize: 100 },
    attempts: (progress.attempts || []).slice(0, 12),
  };
}

/* ── 上传解析 ───────────────────────────────────────────── */

async function cacheParsed(payload) {
  await fsp.mkdir(TMP_DIR, { recursive: true });
  const token = crypto.randomBytes(9).toString('hex');
  const file = path.join(TMP_DIR, `${token}.json`);
  await fsp.writeFile(file, JSON.stringify({ at: Date.now(), ...payload }), 'utf8');
  return token;
}

async function readParsed(token) {
  if (!/^[a-f0-9]{8,32}$/.test(String(token || ''))) return null;
  try {
    const raw = JSON.parse(await fsp.readFile(path.join(TMP_DIR, `${token}.json`), 'utf8'));
    if (Date.now() - Number(raw.at || 0) > TMP_TTL) return null;
    return raw;
  } catch {
    return null;
  }
}

async function sweepTmp() {
  try {
    const names = await fsp.readdir(TMP_DIR);
    const now = Date.now();
    for (const name of names) {
      const file = path.join(TMP_DIR, name);
      try {
        const stat = await fsp.stat(file);
        if (now - stat.mtimeMs > TMP_TTL) await fsp.rm(file, { force: true });
      } catch {
        /* 忽略：可能刚被别人删了 */
      }
    }
  } catch {
    /* 目录还不存在，无所谓 */
  }
}

/* ── 路由 ───────────────────────────────────────────────── */

async function handleApi(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean); // ['api', 'banks', ':id', ...]
  const method = req.method || 'GET';
  const query = url.searchParams;

  const [, group, id, action, sub] = parts;

  /** 当前身份：null = 游客 */
  const actor = await resolveActor(req);

  /* ── 账号 ── */
  if (group === 'auth') {
    const what = id || '';

    if (what === 'me' && method === 'GET') {
      const list = await banks.list();
      const mine = list.filter((bank) => Rules.isMyBank(actor, bank)).length;
      const publicCount = list.filter((bank) => Rules.isPublicBank(bank)).length;
      return sendJson(res, 200, {
        actor,
        scope: Rules.describeScope(actor),
        available: !authBroken,
        registerOpen: REGISTER_OPEN,
        broken: authBroken,
        counts: {
          total: list.length,
          mine,
          public: publicCount,
          visible: actor ? mine + publicCount : list.length,
        },
      });
    }

    if (what === 'register' && method === 'POST') {
      if (authBroken) return fail(res, 503, authBroken);
      if (!REGISTER_OPEN) return fail(res, 403, '这台机器已经关闭注册（EXAM_ALLOW_REGISTER=0）');
      const body = await readBody(req);
      const name = Rules.normalizeUsername(body.name);
      const gate = loginLimiter.check(`${clientIp(req)}|register|${name.toLowerCase()}`);
      if (!gate.allowed) {
        return fail(res, 429, `试得太频繁了，${Math.ceil(gate.retryAfterMs / 60000)} 分钟后再试`);
      }

      const result = await users.register({ name, password: String(body.password == null ? '' : body.password) });
      if (result.error) {
        loginLimiter.fail(`${clientIp(req)}|register|${name.toLowerCase()}`);
        return fail(res, 400, result.error);
      }
      loginLimiter.reset(`${clientIp(req)}|register|${name.toLowerCase()}`);

      const session = Auth.issueToken(result.record, authSecret);
      setCookie(res, Auth.sessionCookie(session.token, { maxAgeSeconds: Auth.TOKEN_TTL_MS / 1000 }));
      return sendJson(res, 200, { actor: result.user, created: true, scope: Rules.describeScope(result.user) });
    }

    if (what === 'login' && method === 'POST') {
      if (authBroken) return fail(res, 503, authBroken);
      const body = await readBody(req);
      const name = Rules.normalizeUsername(body.name);
      const key = `${clientIp(req)}|login|${name.toLowerCase()}`;
      const gate = loginLimiter.check(key);
      if (!gate.allowed) {
        return fail(res, 429, `试得太频繁了，${Math.ceil(gate.retryAfterMs / 60000)} 分钟后再试`);
      }

      const user = await users.authenticate(name, String(body.password == null ? '' : body.password));
      if (!user) {
        loginLimiter.fail(key);
        // 不区分「没这个人」和「密码错」—— 区分了就是给人在试账号
        return fail(res, 401, '名字或密码不对');
      }
      loginLimiter.reset(key);

      const remember = body.remember !== false;
      const session = Auth.issueToken(user, authSecret, { ttlMs: Auth.TOKEN_TTL_MS });
      setCookie(
        res,
        Auth.sessionCookie(session.token, { maxAgeSeconds: remember ? Auth.TOKEN_TTL_MS / 1000 : 0 }),
      );
      return sendJson(res, 200, { actor: user, scope: Rules.describeScope(user) });
    }

    if (what === 'logout' && method === 'POST') {
      setCookie(res, Auth.clearSessionCookie());
      return sendJson(res, 200, { actor: null });
    }

    return fail(res, 404, '没有这个账号接口');
  }

  if (group === 'meta' && method === 'GET') {
    const list = await banks.list();
    const visible = Rules.visibleBanks(actor, list);
    return sendJson(res, 200, {
      version: VERSION,
      modes: Exam.MODES,
      types: Parse.TYPE_LIST,
      bankCount: visible.length,
      actor,
      scope: Rules.describeScope(actor),
      authAvailable: !authBroken,
      dataDir: DATA_DIR,
    });
  }

  /* /api/parse —— 只解析不入库，先给用户看一眼 */
  if (group === 'parse' && method === 'POST') {
    const body = await readBody(req);
    let parsed;
    try {
      if (body.dataBase64) {
        const buffer = Buffer.from(String(body.dataBase64), 'base64');
        parsed = Parse.parseBuffer({ filename: body.filename || '', buffer });
      } else if (body.text) {
        const result = Parse.parseText(body.text, { filename: body.name || '' });
        parsed = {
          format: result.format,
          suggestedName: Parse.suggestBankName(body.name || '粘贴导入'),
          questions: result.questions,
          warnings: result.warnings,
        };
      } else {
        return fail(res, 400, '没有收到文件内容');
      }
    } catch (err) {
      return fail(res, 400, err.message);
    }

    if (parsed.questions.length > MAX_QUESTIONS) {
      return fail(res, 400, `题目太多了一次导入 ${parsed.questions.length} 道，上限 ${MAX_QUESTIONS} 道，请拆分文件`);
    }

    await sweepTmp();
    const stats = Parse.summarize(parsed.questions);
    const token = await cacheParsed({
      filename: body.filename || body.name || '',
      format: parsed.format,
      suggestedName: parsed.suggestedName,
      questions: parsed.questions,
      warnings: parsed.warnings.slice(0, 60),
    });

    return sendJson(res, 200, {
      token,
      format: parsed.format,
      filename: body.filename || body.name || '',
      suggestedName: parsed.suggestedName,
      difficultyHint: parsed.questions.length ? '' : '一条题目都没解析出来，先看看下面的提示',
      stats,
      warnings: parsed.warnings.slice(0, 60),
      warningTotal: parsed.warnings.length,
      preview: parsed.questions.slice(0, 20),
    });
  }

  /* /api/banks/import —— 确认入库 */
  if (group === 'banks' && id === 'import' && method === 'POST') {
    const body = await readBody(req);
    const cached = await readParsed(body.token);
    if (!cached) return fail(res, 410, '这次解析的结果已经过期了，请重新上传一次');

    let bank;
    let created = false;
    if (body.bankId) {
      bank = await banks.get(body.bankId);
      if (!bank) return fail(res, 404, '目标题库不存在');
      if (!Rules.canViewBank(actor, bank)) return fail(res, 404, '目标题库不存在');
      if (!Rules.canWriteBank(actor, bank)) return fail(res, 403, '这个题库不属于你，不能往里加题');
    } else {
      bank = await banks.create({ name: body.name || cached.suggestedName, desc: body.desc || '', owner: actor ? actor.id : '' });
      created = true;
    }

    const result = await banks.addQuestions(bank.id, cached.questions, { mode: body.mode === 'replace' ? 'replace' : 'append' });
    await fsp.rm(path.join(TMP_DIR, `${body.token}.json`), { force: true });
    return sendJson(res, 200, {
      bankId: bank.id,
      created,
      added: result.added,
      total: result.total,
      meta: Store.summaryOf(result.bank),
    });
  }

  /* /api/demo —— 一键导入内置演示题库 */
  if (group === 'demo' && method === 'POST') {
    const demo = Demo.demoBank();
    const bank = await banks.create({ name: demo.name, desc: demo.desc, author: demo.author, owner: actor ? actor.id : '' });
    const result = await banks.addQuestions(bank.id, demo.questions, { mode: 'append' });
    return sendJson(res, 200, { bankId: bank.id, added: result.added, total: result.total, warnings: demo.warnings });
  }

  if (group !== 'banks') return fail(res, 404, '没有这个接口');

  /* /api/banks/claim —— 把无主题库认领到自己名下 */
  if (id === 'claim' && method === 'POST') {
    if (!actor) return fail(res, 401, '先登录才能认领题库');
    const body = await readBody(req);
    const wanted = Array.isArray(body.ids) && body.ids.length ? body.ids.map(String) : (await banks.list()).filter((bank) => Rules.isPublicBank(bank)).map((bank) => bank.id);
    const claimed = [];
    const skipped = [];
    for (const bankId of wanted) {
      const target = await banks.get(bankId);
      if (!target || !Rules.canClaimBank(actor, target)) {
        skipped.push(bankId);
        continue;
      }
      target.owner = actor.id;
      await banks.save(target);
      claimed.push(bankId);
    }
    return sendJson(res, 200, { claimed: claimed.length, skipped: skipped.length, ids: claimed });
  }

  if (!id) {
    if (method === 'GET') {
      const list = Rules.visibleBanks(actor, await banks.list());
      return sendJson(res, 200, {
        banks: list,
        total: list.length,
        actor,
        scope: Rules.describeScope(actor),
        publicCount: list.filter((bank) => Rules.isPublicBank(bank)).length,
      });
    }
    if (method === 'POST') {
      const body = await readBody(req);
      // 新建的题库归属当前账号；游客建的没有主人（谁都能看、谁都能改，和装登录前一样）
      const bank = await banks.create({ name: body.name, desc: body.desc, author: body.author, owner: actor ? actor.id : '' });
      return sendJson(res, 200, { bank, meta: Store.summaryOf(bank) });
    }
    return fail(res, 405, '不支持的请求方法');
  }

  /* /api/banks/:id —— 看不到的题库一律当不存在（不回 403，免得成了「有没有这个库」的探测器） */
  const bank = await banks.get(id);
  if (!bank) return fail(res, 404, '题库不存在（可能已经被删了）');
  if (!Rules.canViewBank(actor, bank)) return fail(res, 404, '题库不存在（可能已经被删了）');

  /**
   * 写操作统一走这一道：能看到 ≠ 能改。
   * 返回 false 表示「已经回过 403 了，调用方必须立刻 return」。
   *
   * 注意别写成 `if (fail(...)) return;` —— fail() 自己没有返回值（它只是发了响应），
   * 那样判断永远不成立，会在回了 403 之后**继续把写入做完**。
   */
  const ensureWrite = () => {
    if (Rules.canWriteBank(actor, bank)) return true;
    fail(res, 403, '这个题库不属于你，只能看不能改');
    return false;
  };

  const progressKey = progressKeyFor(actor, id);

  if (!action) {
    if (method === 'GET') {
      const summary = Store.summaryOf(bank);
      const progress = await progressStore.get(progressKey);
      return sendJson(res, 200, {
        bank: summary,
        sections: {
          chapters: summary.chapters,
          types: summary.types,
        },
        progress: progressSummary(progress, bank),
        modes: Exam.MODES,
        examConfig: Exam.suggestConfig(summary),
        actor,
        canWrite: Rules.canWriteBank(actor, bank),
        canClaim: Rules.canClaimBank(actor, bank),
      });
    }
    if (method === 'PATCH') {
      if (!ensureWrite()) return;
      const body = await readBody(req);
      const updated = await banks.updateMeta(id, body);
      return sendJson(res, 200, { meta: Store.summaryOf(updated) });
    }
    if (method === 'DELETE') {
      if (!ensureWrite()) return;
      await banks.remove(id);
      await progressStore.removeAll(id);
      return sendJson(res, 200, { removed: true });
    }
    return fail(res, 405, '不支持的请求方法');
  }

  /* ── 题目管理：单题（:id/questions/:qid）要先判，否则会被下面的列表分支吞掉 ── */
  if (action === 'questions' && sub) {
    const qid = sub;
    if (method === 'GET') {
      const question = bank.questions.find((q) => q.id === qid);
      if (!question) return fail(res, 404, '题目不存在');
      return sendJson(res, 200, { question });
    }
    if (method === 'PATCH') {
      if (!ensureWrite()) return;
      const body = await readBody(req);
      let updated;
      try {
        updated = await banks.updateQuestion(id, qid, body);
      } catch (err) {
        return fail(res, 400, err.message);
      }
      if (!updated) return fail(res, 404, '题目不存在');
      return sendJson(res, 200, { question: updated, meta: Store.summaryOf(await banks.get(id)) });
    }
    if (method === 'DELETE') {
      if (!ensureWrite()) return;
      const result = await banks.removeQuestion(id, qid);
      if (!result) return fail(res, 404, '题目不存在');
      return sendJson(res, 200, { ...result, meta: Store.summaryOf(await banks.get(id)) });
    }
    return fail(res, 405, '不支持的请求方法');
  }

  if (action === 'questions') {
    if (method === 'GET') {
      const type = query.get('type') || '';
      const chapter = query.get('chapter') || '';
      const keyword = (query.get('q') || '').trim().toLowerCase();
      const offset = Math.max(0, Number(query.get('offset')) || 0);
      const limit = Math.min(200, Math.max(1, Number(query.get('limit')) || 50));

      let list = bank.questions;
      if (type) list = list.filter((q) => q.type === type);
      if (chapter) list = list.filter((q) => (q.chapter || '未分章节') === chapter);
      if (keyword) list = list.filter((q) => `${q.stem} ${(q.options || []).map((o) => o.text).join(' ')}`.toLowerCase().includes(keyword));

      return sendJson(res, 200, {
        total: list.length,
        offset,
        limit,
        items: list.slice(offset, offset + limit),
      });
    }
    if (method === 'POST') {
      if (!ensureWrite()) return;
      const body = await readBody(req);
      const built = Parse.makeQuestion({
        type: body.type,
        stem: body.stem,
        options: body.options,
        answer: body.answer,
        analyze: body.analyze,
        chapter: body.chapter,
      });
      if (built.error) return fail(res, 400, built.error);
      const result = await banks.addQuestions(id, [built.question], { mode: 'append' });
      return sendJson(res, 200, { added: result.added, total: result.total, meta: Store.summaryOf(result.bank) });
    }
    return fail(res, 405, '不支持的请求方法');
  }

  /* ── 练习 ── */
  if (action === 'practice' && method === 'POST') {
    const body = await readBody(req);
    const progress = await progressStore.get(progressKey);
    const session = Exam.buildSession({
      bank,
      progress,
      mode: body.mode,
      type: body.type,
      chapter: body.chapter,
      size: body.size,
      offset: body.offset,
      groupSize: body.groupSize,
      shuffleOptions: body.shuffleOptions,
      shuffleQuestions: body.shuffleQuestions,
    });
    const index = new Map(bank.questions.map((q) => [q.id, q]));
    const questions = session.items.map((item) => pickQuestionForClient(index.get(item.qid), item.order)).filter(Boolean);
    return sendJson(res, 200, { ...session, questions, favorites: progress.favorites || [] });
  }

  /* ── 作答记录 ── */
  if (action === 'answer' && method === 'POST') {
    const body = await readBody(req);
    const question = bank.questions.find((q) => q.id === body.qid);
    const progress = await progressStore.update(progressKey, (state) => {
      state.stats.answered += 1;
      if (body.correct) state.stats.correct += 1;
      const type = body.type || (question && question.type);
      if (type) {
        const bucket = state.stats.byType[type] || { answered: 0, correct: 0 };
        bucket.answered += 1;
        if (body.correct) bucket.correct += 1;
        state.stats.byType[type] = bucket;
      }
      if (body.correct === false) {
        const prev = state.wrong[body.qid] || { times: 0 };
        state.wrong[body.qid] = {
          times: (Number(prev.times) || 0) + 1,
          lastAt: new Date().toISOString(),
          lastChoice: Array.isArray(body.keys) ? body.keys.slice(0, 8) : [],
        };
      }
      if (Number.isFinite(Number(body.index))) {
        state.sequential = { ...state.sequential, index: Math.max(0, Number(body.index)) };
      }
    });
    return sendJson(res, 200, { progress: progressSummary(progress, bank) });
  }

  /* ── 进度 / 错题本 ── */
  if (action === 'progress' && method === 'GET') {
    const progress = await progressStore.get(progressKey);
    return sendJson(res, 200, { progress: progressSummary(progress, bank), raw: { sequential: progress.sequential, random: progress.random } });
  }

  if (action === 'wrong' && sub) {
    if (method === 'DELETE') {
      const progress = await progressStore.update(progressKey, (state) => {
        delete state.wrong[sub];
      });
      return sendJson(res, 200, { progress: progressSummary(progress, bank) });
    }
    return fail(res, 405, '不支持的请求方法');
  }

  if (action === 'wrong') {
    if (method === 'GET') {
      const progress = await progressStore.get(progressKey);
      const index = new Map(bank.questions.map((q) => [q.id, q]));
      const items = Object.keys(progress.wrong)
        .map((qid) => ({ question: index.get(qid), entry: progress.wrong[qid] }))
        .filter((item) => item.question)
        .sort((a, b) => String(b.entry.lastAt || '').localeCompare(String(a.entry.lastAt || '')));
      return sendJson(res, 200, {
        total: items.length,
        items: items.slice(0, 200).map((item) => ({
          qid: item.question.id,
          type: item.question.type,
          stem: item.question.stem,
          chapter: item.question.chapter || '未分章节',
          times: Number(item.entry.times) || 1,
          lastAt: item.entry.lastAt || '',
          lastChoice: item.entry.lastChoice || [],
          answer: Grade.answerText(item.question),
        })),
        progress: progressSummary(progress, bank),
      });
    }
    if (method === 'DELETE') {
      const progress = await progressStore.update(progressKey, (state) => {
        state.wrong = {};
      });
      return sendJson(res, 200, { progress: progressSummary(progress, bank) });
    }
  }

  /* ── 收藏 / 笔记 ── */
  if (action === 'favorite' && method === 'POST') {
    const body = await readBody(req);
    const progress = await progressStore.update(progressKey, (state) => {
      const set = new Set(state.favorites);
      if (body.on === false) set.delete(body.qid);
      else set.add(body.qid);
      state.favorites = [...set];
    });
    return sendJson(res, 200, { favorites: progress.favorites, progress: progressSummary(progress, bank) });
  }

  if (action === 'note' && method === 'POST') {
    const body = await readBody(req);
    const progress = await progressStore.update(progressKey, (state) => {
      const text = String(body.text == null ? '' : body.text).slice(0, 2000);
      if (text.trim()) state.notes[body.qid] = text;
      else delete state.notes[body.qid];
    });
    return sendJson(res, 200, { notes: progress.notes, progress: progressSummary(progress, bank) });
  }

  /* ── 模拟考试 ── */
  if (action === 'exam') {
    if (method === 'POST' && sub === 'build') {
      const body = await readBody(req);
      const summary = Store.summaryOf(bank);
      const config = Exam.normalizeConfig(body.config, summary);
      if (!config.totalCount) return fail(res, 400, '这张卷子一道题都没抽到，先把「题数」调大一点');
      const progress = await progressStore.get(progressKey);
      const paper = Exam.buildPaper(bank, config, progress);
      const index = new Map(bank.questions.map((q) => [q.id, q]));
      const questions = paper.items.map((item) => pickQuestionForClient(index.get(item.qid), item.order)).filter(Boolean);
      return sendJson(res, 200, { paper, questions, shortage: paper.shortage });
    }

    if (method === 'POST' && sub === 'submit') {
      const body = await readBody(req);
      const paper = body.paper;
      if (!paper || !Array.isArray(paper.items)) return fail(res, 400, '试卷数据不完整，请重新组卷');
      const result = Exam.gradePaper(paper, bank, body.responses);
      const durationSec = Math.max(0, Number(body.durationSec) || 0);

      const progress = await progressStore.update(progressKey, (state) => {
        state.stats.answered += result.items.length;
        state.stats.correct += result.correctCount;
        for (const item of result.items) {
          const bucket = state.stats.byType[item.type] || { answered: 0, correct: 0 };
          bucket.answered += 1;
          if (item.status === 'correct') bucket.correct += 1;
          state.stats.byType[item.type] = bucket;
          if (item.status === 'wrong' || item.status === 'partial') {
            const prev = state.wrong[item.qid] || { times: 0 };
            state.wrong[item.qid] = {
              times: (Number(prev.times) || 0) + 1,
              lastAt: new Date().toISOString(),
              lastChoice: item.keys || [],
            };
          }
        }
        state.attempts = [
          {
            id: paper.id || `att_${Date.now().toString(36)}`,
            at: new Date().toISOString(),
            name: (paper.config && paper.config.name) || '模拟考试',
            earned: result.earned,
            maxScore: result.maxScore,
            passScore: result.passScore,
            pass: result.pass,
            rate: result.rate,
            totalCount: result.items.length,
            correctCount: result.correctCount,
            wrongCount: result.wrongCount + result.partialCount,
            durationSec,
            byType: result.byType,
          },
          ...(state.attempts || []),
        ].slice(0, Store.MAX_ATTEMPTS);
      });

      return sendJson(res, 200, { result, progress: progressSummary(progress, bank) });
    }

    if (method === 'GET' && sub === 'history') {
      const progress = await progressStore.get(progressKey);
      return sendJson(res, 200, { attempts: (progress.attempts || []).slice(0, Store.MAX_ATTEMPTS) });
    }

    return fail(res, 404, '没有这个考试接口');
  }

  /* ── 题库改名 / 删除已在上面的 !action 分支处理 ── */
  return fail(res, 404, `没有这个接口：/api/banks/${id}/${action}`);
}

/* ── 静态文件 ───────────────────────────────────────────── */

const STATIC_ROOTS = new Set(['css', 'js', 'img', 'public']);
/** 前端也要用同一份权限规则（纯函数，没有秘密），所以单独放行这一个文件 */
const SHARED_RULES_FILE = 'lib/auth-rules.js';

async function serveStatic(req, res, url) {
  let pathname = decodeURIComponent(url.pathname);
  if (pathname === '/' || pathname === '') pathname = '/index.html';

  const rel = pathname.replace(/^\/+/, '');
  const first = rel.split('/')[0];
  const allowed = rel === 'index.html' || rel === 'favicon.svg' || rel === SHARED_RULES_FILE || STATIC_ROOTS.has(first);
  if (!allowed) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404');
    return;
  }

  const file = path.join(ROOT, rel);
  if (!file.startsWith(ROOT)) {
    res.writeHead(403).end('403');
    return;
  }

  try {
    const stat = await fsp.stat(file);
    if (!stat.isFile()) throw Object.assign(new Error('not a file'), { code: 'ENOENT' });
    const ext = path.extname(file).toLowerCase();
    const body = await fsp.readFile(file);
    // 页面、脚本、样式一律不缓存：本地工具改完代码刷一下就该看到新版本，
    // 否则很容易出现「明明修好了，页面还是旧的」这种见鬼问题
    const noCache = ext === '.html' || ext === '.css' || ext === '.js';
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': body.length,
      'Cache-Control': noCache ? 'no-cache, must-revalidate' : 'public, max-age=300',
    });
    res.end(body);
  } catch (err) {
    if (err.code === 'ENOENT') {
      // 前端是 hash 路由，未知路径都回 index.html
      try {
        const body = await fsp.readFile(path.join(ROOT, 'index.html'));
        res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
        res.end(body);
        return;
      } catch {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('404');
        return;
      }
    }
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('500');
  }
}

/* ── 启动 ───────────────────────────────────────────────── */

async function createServer() {
  await fsp.mkdir(path.join(DATA_DIR, 'banks'), { recursive: true });
  await fsp.mkdir(path.join(DATA_DIR, 'progress'), { recursive: true });

  // 签名密钥：不在就别登录，而不是把所有人都锁在门外
  try {
    authSecret = await Auth.loadSecret(SECRET_FILE);
    authBroken = null;
  } catch (err) {
    authSecret = '';
    authBroken = `账号系统起不来（${err.message}）。为了不把已有账号当成空，登录暂时停用 —— 题库照常能用。`;
    console.warn('[auth]', authBroken);
  }

  return http.createServer((req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (url.pathname.startsWith('/api/')) {
      handleApi(req, res, url).catch((err) => {
        console.error('[api]', url.pathname, err);
        if (!res.headersSent) fail(res, 500, err.message || '服务端出错了');
      });
      return;
    }
    serveStatic(req, res, url).catch(() => {
      if (!res.headersSent) res.writeHead(500).end('500');
    });
  });
}

if (require.main === module) {
  createServer()
    .then((server) => {
      server.listen(PORT, HOST, () => {
        console.log('');
        console.log('  朱卷 · 考试模拟台');
        console.log(`  → http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}`);
        console.log(`  数据目录：${DATA_DIR}`);
        console.log('');
      });
    })
    .catch((err) => {
      console.error('启动失败：', err.message);
      process.exit(1);
    });
}

module.exports = { createServer, handleApi, DATA_DIR };
