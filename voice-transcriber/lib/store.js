/*!
 * 拾音 · 语音转写台 —— 留档落盘（store.js，仅服务端）
 *
 * 一条留档一个 json 文件，写在 data/history/ 下：单条损坏不影响其它记录，
 * 也避免每次保存都重写整个列表。内存里留一份索引供列表检索。
 *
 * 录音原文件单独放在 data/audio/ 下（文件名就是记录 id + 扩展名），
 * 这样「回看历史时再听一遍」是能做到的 —— 只有文字的话，听不出当时到底说了什么、
 * 也就没法判断是哪句听错了。
 *
 * 「一条记录长什么样」不在这里定义，全部来自 lib/record.js。
 */
'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const Record = require('./record.js');

/** 清空 .tmp 残留：进程被强杀时可能留下半截文件 */
async function sweepTemp(dir) {
  let names = [];
  try {
    names = await fsp.readdir(dir);
  } catch {
    return;
  }
  await Promise.all(
    names.filter((n) => n.endsWith('.tmp')).map((n) => fsp.rm(path.join(dir, n), { force: true }))
  );
}

function createStore(options) {
  const opt = options || {};
  const dir = opt.dir || path.join(__dirname, '..', 'data', 'history');
  const audioDir = opt.audioDir || path.join(path.dirname(dir), 'audio');
  const index = new Map();
  let loaded = false;

  const fileOf = (id) => path.join(dir, `${id}.json`);

  /**
   * 原子写：先写 .tmp 再 rename 换过去。
   *
   * 为什么要重试：Windows 上 rename 覆盖一个已存在的文件会偶发 EPERM
   * （杀毒 / 索引服务正巧捏着那个文件）。真撞上时：
   *   · 先退避重试 3 次（30ms / 120ms / 300ms）—— 绝大多数情况下第二次就成了；
   *   · 还不行就直接覆盖写（丢掉一点原子性，但不能让用户的编辑白改）。
   * 这是实测撞到过的问题（保存一条改过的稿子时 rename 报 EPERM），不是预防性代码。
   */
  async function writeAtomic(file, data) {
    const tmp = `${file}.${process.pid}.${Record.randomSuffix()}.tmp`;
    await fsp.writeFile(tmp, data);
    const waits = [30, 120, 300];
    for (let i = 0; i < waits.length; i += 1) {
      try {
        await fsp.rename(tmp, file);
        return;
      } catch (err) {
        const transient = err && (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'EBUSY');
        if (!transient || i === waits.length - 1) {
          // 最后一次还是换不过去：直接写目标文件，别把这次保存丢掉
          await fsp.writeFile(file, data).catch(() => {});
          await fsp.rm(tmp, { force: true }).catch(() => {});
          if (!transient) throw err;
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, waits[i]));
      }
    }
  }

  async function save(record) {
    record.updatedAt = Record.nowIso();
    await writeAtomic(fileOf(record.id), JSON.stringify(record, null, 2));
    index.set(record.id, record);
    return record;
  }

  function sorted(rows) {
    const list = rows === undefined ? Array.from(index.values()) : rows;
    return Record.sortByUpdated(list);
  }

  /** 超出上限时从最旧的开始清，星标的一律留住；连录音一起删 */
  async function trim() {
    const excess = index.size - Record.LIMITS.records;
    if (excess <= 0) return 0;
    const victims = sorted()
      .filter((r) => !r.starred)
      .slice(-excess);
    for (const r of victims) {
      index.delete(r.id);
      await fsp.rm(fileOf(r.id), { force: true }).catch(() => {});
      if (r.audio && r.audio.file) await fsp.rm(path.join(audioDir, r.audio.file), { force: true }).catch(() => {});
    }
    return victims.length;
  }

  async function ready() {
    if (loaded) return;
    loaded = true;
    await fsp.mkdir(dir, { recursive: true });
    await fsp.mkdir(audioDir, { recursive: true });
    await sweepTemp(dir);
    let names = [];
    try {
      names = await fsp.readdir(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      try {
        const raw = await fsp.readFile(path.join(dir, name), 'utf8');
        const record = Record.normalizeRecord(JSON.parse(raw));
        index.set(record.id, record);
      } catch (err) {
        console.warn(`[history] 跳过读不出来的记录 ${name}：${err.message}`);
      }
    }
  }

  /** 列表：先筛选再排序，摘要里不带正文全文 */
  function pageOf(rows, opts) {
    const o = opts || {};
    const all = sorted(rows).filter((r) => Record.matches(r, o));
    const limit = Math.min(Math.max(Number(o.limit) || 50, 1), Record.LIMITS.limitMax);
    const offset = Math.max(0, Number(o.offset) || 0);
    return {
      total: all.length,
      limit,
      offset,
      items: all.slice(offset, offset + limit).map(Record.summarize),
    };
  }

  /** 每个语种各有几条（界面上那个筛选条要用） */
  function languageCounts(rows) {
    const out = new Map();
    for (const r of rows) {
      const key = r.language || '';
      out.set(key, (out.get(key) || 0) + 1);
    }
    return Array.from(out.entries()).map(([code, count]) => ({ code, count }));
  }

  async function createRecord(raw) {
    const record = Record.normalizeRecord(raw);
    if (!record.text.trim()) throw new Error('没有可保存的转写内容');
    await save(record);
    await trim();
    return record;
  }

  /**
   * 改一条留档。
   *
   * 只认 `patch` 里明确给了的字段 —— 没给的**别动**。
   * 这条看起来废话，但页面上有三条并发的写路径（编辑器自动保存正文、
   * 译文/关键词回来时写分析结果、说话人改名），任何一条把别的字段顺手清掉，
   * 用户就会看到「翻译完，我改的说话人名字没了」这种莫名其妙的事。
   */
  async function updateRecord(id, patch) {
    const current = index.get(String(id));
    if (!current) return null;
    const p = patch && typeof patch === 'object' ? patch : {};
    if (typeof p.text === 'string') {
      current.text = Record.clip(p.text, Record.LIMITS.textChars);
      current.edited = current.text !== current.originalText;
    }
    if (typeof p.title === 'string' && p.title.trim()) {
      current.title = Record.clip(p.title.trim(), Record.LIMITS.titleChars);
    }
    if (typeof p.starred === 'boolean') current.starred = p.starred;
    // 转写之后长出来的那几样：给了就换，给 null 就是「清掉」
    if ('segments' in p) current.segments = Record.normalizeSegments(p.segments);
    if ('translation' in p) current.translation = Record.normalizeTranslation(p.translation);
    if ('keywords' in p) current.keywords = Record.normalizeKeywords(p.keywords);
    if ('speakers' in p) current.speakers = Record.normalizeSpeakers(p.speakers);
    if ('speakerNames' in p) current.speakerNames = Record.normalizeSpeakerNames(p.speakerNames);
    return save(current);
  }

  async function removeRecord(id) {
    const key = String(id);
    const record = index.get(key);
    if (!record) return false;
    index.delete(key);
    await fsp.rm(fileOf(key), { force: true });
    if (record.audio && record.audio.file) {
      await fsp.rm(path.join(audioDir, record.audio.file), { force: true }).catch(() => {});
    }
    return true;
  }

  /**
   * 只删录音、留文字。
   *
   * 为什么要有这一档：录音涉及隐私（说了不该说的，但文字有用），或者单纯占地方。
   * 只有「全删」和「全留」两档时，想留文字的人没得选 —— 这一档补的就是中间那个空。
   *
   * @returns {Promise<object|null>} 更新后的记录；本来就没有录音时返回 null
   */
  async function removeAudio(id) {
    const record = index.get(String(id));
    if (!record || !record.audio || !record.audio.file) return null;
    await fsp.rm(path.join(audioDir, record.audio.file), { force: true }).catch(() => {});
    record.audio = null;
    return save(record);
  }

  /** 存原始录音。文件名由记录 id 决定，一条记录只有一个音频文件 */
  async function saveAudio(id, buffer, format) {
    await ready();
    const ext = String(format || 'webm').replace(/[^a-z0-9]/gi, '') || 'webm';
    const file = `${id}.${ext}`;
    await writeAtomic(path.join(audioDir, file), buffer);
    return { file, bytes: buffer.length, format: ext };
  }

  /** 取录音文件的绝对路径（不存在就返回 ''，别把不存在的路径丢给出调用方） */
  async function audioPath(id) {
    await ready();
    const record = index.get(String(id));
    if (!record || !record.audio || !record.audio.file) return '';
    const file = path.join(audioDir, record.audio.file);
    try {
      const stat = await fsp.stat(file);
      return stat.isFile() ? file : '';
    } catch {
      return '';
    }
  }

  return {
    dir,
    audioDir,
    ready,

    async list(opts) {
      await ready();
      const rows = Array.from(index.values());
      return Object.assign(pageOf(rows, opts), { languages: languageCounts(rows) });
    },

    async get(id) {
      await ready();
      return index.get(String(id)) || null;
    },

    async create(raw) {
      await ready();
      return createRecord(raw);
    },

    async update(id, patch) {
      await ready();
      return updateRecord(id, patch);
    },

    async remove(id) {
      await ready();
      return removeRecord(id);
    },

    async removeAudio(id) {
      await ready();
      return removeAudio(id);
    },

    async clear() {
      await ready();
      const rows = Array.from(index.values());
      index.clear();
      await Promise.all(
        rows.map(async (r) => {
          await fsp.rm(fileOf(r.id), { force: true }).catch(() => {});
          if (r.audio && r.audio.file) await fsp.rm(path.join(audioDir, r.audio.file), { force: true }).catch(() => {});
        })
      );
      // 顺手把录音目录扫一遍：万一有一份音频没挂在任何记录上（中途崩过、或者老版本留下的），
      // 用户点了「清空」就该是真的清空 —— 不然磁盘上还躺着几百兆录音，谁也不知道
      try {
        const names = await fsp.readdir(audioDir);
        await Promise.all(
          names
            .filter((n) => !n.endsWith('.tmp'))
            .map((n) => fsp.rm(path.join(audioDir, n), { force: true }).catch(() => {}))
        );
      } catch {
        /* 目录不在就算了 */
      }
      return rows.length;
    },

    async count() {
      await ready();
      return index.size;
    },

    async exportAll(format, opts) {
      await ready();
      const rows = sorted().filter((r) => Record.matches(r, opts || {}));
      return Record.exportBundle(rows, format);
    },

    saveAudio,
    audioPath,

    /** 只给测试和巡检用：已经落盘的记录 id */
    ids() {
      return Array.from(index.keys());
    },
  };
}

/**
 * 模型可用性记忆：一个 json 文件，记着「哪个模型上次测通了 / 没测通」。
 *
 * 为什么单独存一份而不是塞进留档：留档是用户的东西，删留档不该把检测结果一起删掉；
 * 而 1 秒静音的探针虽然便宜，也没必要每次重启都重测一遍。
 */
function createModelStatusStore(options) {
  const opt = options || {};
  const file = opt.file || path.join(__dirname, '..', 'data', 'model-status.json');
  let map = {};
  let loaded = false;
  let writing = null;

  async function load() {
    if (loaded) return;
    loaded = true;
    try {
      const raw = await fsp.readFile(file, 'utf8');
      const data = JSON.parse(raw);
      if (data && typeof data === 'object') map = data.models && typeof data.models === 'object' ? data.models : {};
    } catch {
      map = {};
    }
  }

  async function flush() {
    const text = JSON.stringify({ updatedAt: Record.nowIso(), models: map }, null, 2);
    try {
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(file, text, 'utf8');
    } catch (err) {
      console.warn(`[model-status] 没写成：${err.message}`);
    }
  }

  return {
    file,
    async ready() {
      await load();
    },
    get(model) {
      return map[String(model)] || null;
    },
    set(model, entry) {
      map[String(model)] = entry;
      // 合并 200 毫秒内的多次写入：开机连探三个模型时不必写三遍盘
      if (writing) return writing;
      writing = new Promise((resolve) => {
        setTimeout(async () => {
          writing = null;
          await flush();
          resolve();
        }, 200);
      });
      return writing;
    },
    async all() {
      await load();
      return Object.assign({}, map);
    },
  };
}

module.exports = { createStore, createModelStatusStore };
