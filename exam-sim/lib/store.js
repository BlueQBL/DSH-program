/*!
 * 数据层（lib/store.js）：题库 + 练习进度
 *
 * 落盘就是 JSON，一天下下来也是一堆好读的文件：
 *   data/banks/index.json      题库目录（列表页只读它，不用把 54 万字的题库全读进来）
 *   data/banks/<bankId>.json   题库本体（meta + questions）
 *   data/progress/<bankId>.json 错题 / 收藏 / 笔记 / 练习进度 / 考试记录
 *
 * 写盘一律「先写 .tmp 再 rename」，中途断电不会留下半个 JSON。
 */
'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const Parse = require('./parse.js');

const MAX_ATTEMPTS = 40; // 考试记录只留最近 40 次，再多也没人看

function newId(prefix) {
  return `${prefix}_${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
}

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
    throw new Error(`文件不是合法 JSON：${path.basename(file)}`);
  }
}

async function writeJson(file, data) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
  // Windows 上 rename 偶尔会被杀软/索引器按住（EPERM/EBUSY），重试几次比丢掉这次写入强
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

/** 同一个 key 上的异步任务排队，避免「读-改-写」互相踩（并发作答时最明显） */
function createQueue() {
  const tails = new Map();
  return function enqueue(key, task) {
    const prev = tails.get(key) || Promise.resolve();
    const next = prev.catch(() => {}).then(task);
    tails.set(key, next);
    return next.finally(() => {
      if (tails.get(key) === next) tails.delete(key);
    });
  };
}

/* ── 题库 ───────────────────────────────────────────────── */

function summaryOf(bank) {
  const questions = Array.isArray(bank.questions) ? bank.questions : [];
  const stats = Parse.summarize(questions);
  return {
    id: bank.id,
    name: bank.name || '未命名题库',
    desc: bank.desc || '',
    author: bank.author || '',
    // '' = 无主题库（装账号功能之前建的，或者游客建的）；谁都能看、谁都能改
    owner: typeof bank.owner === 'string' ? bank.owner : '',
    createdAt: bank.createdAt || '',
    updatedAt: bank.updatedAt || bank.createdAt || '',
    count: stats.total,
    byType: stats.byType,
    types: stats.types,
    chapters: stats.chapters.slice(0, 80),
    hasChapters: stats.hasChapters,
  };
}

/**
 * @param {{dir: string}} options
 */
function createBankStore(options = {}) {
  const dir = options.dir || path.join(process.cwd(), 'data', 'banks');
  const indexFile = path.join(dir, 'index.json');
  const fileOf = (id) => path.join(dir, `${id}.json`);
  let index = null;
  /** 单飞：首页会并发打两个接口，两边同时重建索引会撞 rename（Windows 直接 EPERM） */
  let loading = null;
  /** index.json 的写入排队，绝不并发写同一个文件 */
  let indexWrite = Promise.resolve();
  /** 同一个题库的写盘排队：快速连点两题时，两次 save 不能同时改同一个文件 */
  const writeQueue = createQueue();

  function saveIndex(list) {
    indexWrite = indexWrite
      .catch(() => {})
      .then(() => writeJson(indexFile, list));
    return indexWrite;
  }

  async function rebuildIndex() {
    let names = [];
    try {
      names = await fsp.readdir(dir);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      names = [];
    }
    const list = [];
    for (const name of names) {
      if (!name.endsWith('.json') || name === 'index.json') continue;
      try {
        const bank = await readJson(path.join(dir, name), null);
        if (bank && bank.id && Array.isArray(bank.questions)) list.push(summaryOf(bank));
      } catch {
        // 坏掉的题库文件不影响其它题库
      }
    }
    index = list.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    await saveIndex(index);
    return index;
  }

  async function ensureIndex() {
    if (index) return index;
    if (!loading) {
      loading = (async () => {
        if (index) return index;
        const raw = await readJson(indexFile, null);
        if (Array.isArray(raw)) {
          index = raw;
          return index;
        }
        return rebuildIndex();
      })().finally(() => {
        loading = null;
      });
    }
    return loading;
  }

  async function putSummary(summary) {
    const list = await ensureIndex();
    const at = list.findIndex((item) => item.id === summary.id);
    if (at >= 0) list[at] = summary;
    else list.unshift(summary);
    await saveIndex(list);
    return summary;
  }

  return {
    dir,

    async list() {
      const list = await ensureIndex();
      return list.slice();
    },

    async get(id) {
      if (!/^[A-Za-z0-9_-]+$/.test(String(id || ''))) return null;
      const bank = await readJson(fileOf(id), null);
      if (!bank || !Array.isArray(bank.questions)) return null;
      return bank;
    },

    /**
     * 新建题库。owner 传用户 id 就归他；传 '' 或无主（游客建的、装账号前建的）谁都能看能改。
     */
    async create({ name, desc = '', author = '', owner = '' } = {}) {
      const now = new Date().toISOString();
      const bank = {
        id: newId('bk'),
        name: String(name || '').trim().slice(0, 120) || '未命名题库',
        desc: String(desc || '').slice(0, 500),
        author: String(author || '').slice(0, 60),
        owner: String(owner || ''),
        createdAt: now,
        updatedAt: now,
        seq: 0,
        questions: [],
      };
      await writeJson(fileOf(bank.id), bank);
      await putSummary(summaryOf(bank));
      return bank;
    },

    async save(bank) {
      if (!bank || !bank.id) throw new Error('save：缺少题库 id');
      bank.updatedAt = new Date().toISOString();
      const snapshot = JSON.parse(JSON.stringify(bank));
      await writeQueue(bank.id, async () => {
        await writeJson(fileOf(bank.id), snapshot);
        await putSummary(summaryOf(snapshot));
      });
      return bank;
    },

    async updateMeta(id, patch = {}) {
      const bank = await this.get(id);
      if (!bank) return null;
      if (patch.name !== undefined) bank.name = String(patch.name).trim().slice(0, 120) || bank.name;
      if (patch.desc !== undefined) bank.desc = String(patch.desc).slice(0, 500);
      await this.save(bank);
      return bank;
    },

    async remove(id) {
      const bank = await this.get(id);
      if (!bank) return false;
      await fsp.rm(fileOf(id), { force: true });
      const list = await ensureIndex();
      index = list.filter((item) => item.id !== id);
      await saveIndex(index);
      return true;
    },

    /**
     * 往题库里加题。id 由这里统一发，保证同一题库内永不重复。
     * @param {string} id
     * @param {object[]} questions 解析器产出的题目（可以没有 id）
     * @param {{mode?: 'append'|'replace'}} [opts]
     */
    async addQuestions(id, questions, opts = {}) {
      const bank = await this.get(id);
      if (!bank) return null;
      const mode = opts.mode === 'replace' ? 'replace' : 'append';
      let seq = Number(bank.seq) || 0;

      const incoming = (Array.isArray(questions) ? questions : []).map((q) => {
        seq += 1;
        return { ...q, id: `q${seq}` };
      });

      bank.seq = seq;
      bank.questions = mode === 'replace' ? incoming : bank.questions.concat(incoming);
      await this.save(bank);
      return { added: incoming.length, total: bank.questions.length, bank };
    },

    /**
     * 改一道题。
     * 传了 type / answer 就当成「整题重填」—— 走一遍解析器，答案照旧归一化；
     * 只传 stem / analyze 这类字段就走简单合并。
     */
    async updateQuestion(id, qid, patch = {}) {
      const bank = await this.get(id);
      if (!bank) return null;
      const at = bank.questions.findIndex((q) => q.id === qid);
      if (at < 0) return null;
      const original = bank.questions[at];

      if (patch.type !== undefined || patch.answer !== undefined || patch.options !== undefined) {
        const blankAnswer = Array.isArray(original.answer) ? original.answer.join(Parse.isChoiceType(original.type) ? '' : '；') : String(original.answerRaw || '');
        const built = Parse.makeQuestion({
          type: patch.type || original.type,
          stem: patch.stem !== undefined ? patch.stem : original.stem,
          options: patch.options !== undefined ? patch.options : original.options,
          answer: patch.answer !== undefined ? patch.answer : blankAnswer,
          analyze: patch.analyze !== undefined ? patch.analyze : original.analyze,
          chapter: patch.chapter !== undefined ? patch.chapter : original.chapter,
        });
        if (!built.question) throw new Error(built.error || '这道题改完没法识别');
        bank.questions[at] = { ...built.question, id: qid, from: original.from };
      } else {
        const merged = { ...original };
        for (const key of ['stem', 'analyze', 'chapter', 'answerRaw', 'material']) {
          if (patch[key] !== undefined) merged[key] = String(patch[key]);
        }
        bank.questions[at] = merged;
      }

      await this.save(bank);
      return bank.questions[at];
    },

    async removeQuestion(id, qid) {
      const bank = await this.get(id);
      if (!bank) return null;
      const before = bank.questions.length;
      bank.questions = bank.questions.filter((q) => q.id !== qid);
      if (bank.questions.length === before) return null;
      await this.save(bank);
      return { removed: before - bank.questions.length, total: bank.questions.length };
    },

    async rebuildIndex() {
      index = null;
      return rebuildIndex();
    },
  };
}

/* ── 练习进度 / 错题本 ──────────────────────────────────── */

function emptyProgress(bankId) {
  return {
    bankId,
    updatedAt: new Date().toISOString(),
    sequential: { index: 0, groupSize: 100 },
    random: { groupSize: 100 },
    wrong: {},
    favorites: [],
    notes: {},
    stats: { answered: 0, correct: 0, byType: {} },
    attempts: [],
  };
}

function normalizeProgress(bankId, raw) {
  const base = emptyProgress(bankId);
  if (!raw || typeof raw !== 'object') return base;
  return {
    ...base,
    ...raw,
    bankId,
    sequential: { ...base.sequential, ...(raw.sequential || {}) },
    random: { ...base.random, ...(raw.random || {}) },
    wrong: raw.wrong && typeof raw.wrong === 'object' ? raw.wrong : {},
    favorites: Array.isArray(raw.favorites) ? raw.favorites.filter((x) => typeof x === 'string') : [],
    notes: raw.notes && typeof raw.notes === 'object' ? raw.notes : {},
    stats: {
      answered: Number(raw.stats?.answered) || 0,
      correct: Number(raw.stats?.correct) || 0,
      byType: raw.stats?.byType && typeof raw.stats.byType === 'object' ? raw.stats.byType : {},
    },
    attempts: Array.isArray(raw.attempts) ? raw.attempts.slice(0, MAX_ATTEMPTS) : [],
  };
}

function createProgressStore(options = {}) {
  const dir = options.dir || path.join(process.cwd(), 'data', 'progress');
  const fileOf = (bankId) => path.join(dir, `${bankId}.json`);
  const queue = createQueue();

  return {
    dir,

    async get(bankId) {
      if (!/^[A-Za-z0-9_-]+$/.test(String(bankId || ''))) return emptyProgress(bankId);
      const raw = await readJson(fileOf(bankId), null);
      return normalizeProgress(bankId, raw);
    },

    async save(progress) {
      const next = normalizeProgress(progress.bankId, progress);
      next.updatedAt = new Date().toISOString();
      next.attempts = next.attempts.slice(0, MAX_ATTEMPTS);
      await queue(progress.bankId, () => writeJson(fileOf(progress.bankId), next));
      return next;
    },

    /**
     * 读 → 改 → 写。同一个题库的多次调用会排队执行：
     * 连点两题会发两个请求，如果不排队，第二次读到的还是旧文件，第一次的错题就被覆盖没了。
     */
    async update(bankId, fn) {
      return queue(bankId, async () => {
        const progress = await this.get(bankId);
        await fn(progress);
        const next = normalizeProgress(bankId, progress);
        next.updatedAt = new Date().toISOString();
        next.attempts = next.attempts.slice(0, MAX_ATTEMPTS);
        await writeJson(fileOf(bankId), next);
        return next;
      });
    },

    async remove(bankId) {
      await fsp.rm(fileOf(bankId), { force: true });
    },

    /**
     * 删题库时连带清掉所有相关的进度文件。
     * 进度是按人分开存的：游客是 `<bankId>.json`，登录用户是 `<bankId>__<uid>.json`，
     * 所以这里要把同一题库的所有分片都扫掉，不然会留下孤儿文件。
     */
    async removeAll(bankId) {
      const id = String(bankId || '');
      if (!/^[A-Za-z0-9_-]+$/.test(id)) return 0;
      let removed = 0;
      await fsp.rm(fileOf(id), { force: true });
      removed += 1;
      try {
        const names = await fsp.readdir(dir);
        for (const name of names) {
          if (!name.startsWith(`${id}__`) || !name.endsWith('.json')) continue;
          await fsp.rm(path.join(dir, name), { force: true });
          removed += 1;
        }
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
      return removed;
    },

    /** 记录一次作答：累计统计 + 错题入本 / 答对则从错题本摘掉（可关） */
    async recordAnswer(bankId, { qid, correct, type, keys, keepWrongOnCorrect = true } = {}) {
      if (!qid) return null;
      return this.update(bankId, (progress) => {
        progress.stats.answered += 1;
        if (correct) progress.stats.correct += 1;
        if (type) {
          const bucket = progress.stats.byType[type] || { answered: 0, correct: 0 };
          bucket.answered += 1;
          if (correct) bucket.correct += 1;
          progress.stats.byType[type] = bucket;
        }
        if (correct) {
          if (!keepWrongOnCorrect && progress.wrong[qid]) delete progress.wrong[qid];
        } else if (correct === false) {
          const prev = progress.wrong[qid] || { times: 0 };
          progress.wrong[qid] = {
            times: (Number(prev.times) || 0) + 1,
            lastAt: new Date().toISOString(),
            lastChoice: Array.isArray(keys) ? keys.slice(0, 8) : [],
          };
        }
      });
    },
  };
}

module.exports = { createBankStore, createProgressStore, summaryOf, emptyProgress, normalizeProgress, writeJson, readJson, MAX_ATTEMPTS };
