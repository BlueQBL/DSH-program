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
 *
 * ── 主人（owner）：这是加账号之后的那条线 ─────────────────────────
 *
 * 每条留档记着**它是谁写的** —— 登录后是账号 id，没登录是 'local'。
 *
 * `server.js` **一律走 `store.scope(owner)`**，不许直接调根上的方法。
 * 为什么：把「只看自己的」写进那一层的每一个方法里，跨账号看到别人的留档就
 * 不是「靠每个接口记得传 owner」，而是**根本拿不到**。
 * `test/wiring.test.js` 里有一条静态断言盯着这件事（server.js 里不许出现 history.xxx）。
 *
 * 根上的方法（list / get / create …）看的是**所有桶**，只给测试和本机巡检用。
 */
'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const Record = require('./record.js');

const { LOCAL_OWNER, normalizeOwner } = Record;
/** 这条记录归谁（老记录没有 owner 字段时按 'local' 算） */
const ownerOf = (record) => normalizeOwner(record && record.owner);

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

  /**
   * 超出上限时从最旧的开始清，星标的一律留住；连录音一起删。
   *
   * **按主人各算各的**：整机一个额度的话，一个人狂存 400 条就能把别人最老的记录挤掉。
   */
  async function trim(owner) {
    const key = normalizeOwner(owner);
    const rows = sorted().filter((r) => ownerOf(r) === key);
    const excess = rows.length - Record.LIMITS.records;
    if (excess <= 0) return 0;
    const victims = rows.filter((r) => !r.starred).slice(-excess);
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

  async function createRecord(raw, owner) {
    const record = Record.normalizeRecord(raw);
    if (!record.text.trim()) throw new Error('没有可保存的转写内容');
    // 主人以调用方给的为准：**客户端带来的 owner 字段一律不听**
    record.owner = normalizeOwner(owner === undefined ? (raw && raw.owner) : owner);
    await save(record);
    await trim(record.owner);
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

  /** 删掉一批记录（连它们的录音）—— clear 和 trim 共用 */
  async function removeMany(rows) {
    await Promise.all(
      rows.map(async (r) => {
        index.delete(r.id);
        await fsp.rm(fileOf(r.id), { force: true }).catch(() => {});
        if (r.audio && r.audio.file) {
          await fsp.rm(path.join(audioDir, r.audio.file), { force: true }).catch(() => {});
        }
      })
    );
    return rows.length;
  }

  /**
   * 把录音目录扫一遍，删掉**没有挂在任何记录上**的音频。
   *
   * 为什么还要扫：中途崩过、老版本留下的那种「孤儿音频」，用户点了「清空」就该是真的清空 ——
   * 不然磁盘上还躺着几百兆录音，谁也不知道。
   *
   * 注意是「没挂在任何记录上」，**不是「目录里的全删」**：
   * 加账号之后 clear() 只清自己那一桶，照旧「全删」的话，
   * 一个人点清空就把别人的录音文件删了（记录还在、录音没了）。
   */
  async function sweepOrphanAudio() {
    const inUse = new Set();
    for (const r of index.values()) {
      if (r.audio && r.audio.file) inUse.add(r.audio.file);
    }
    try {
      const names = await fsp.readdir(audioDir);
      await Promise.all(
        names
          .filter((n) => !n.endsWith('.tmp') && !inUse.has(n))
          .map((n) => fsp.rm(path.join(audioDir, n), { force: true }).catch(() => {}))
      );
    } catch {
      /* 目录不在就算了 */
    }
  }

  /**
   * 按主人取用留档的**唯一入口**。
   *
   * 每个方法都只认自己这一桶 —— 这样「跨账号看到别人的留档」不是靠每个接口记得传 owner，
   * 而是根本拿不到。返回值的形状和根上的方法一致（server.js 只调这一份）。
   */
  function scope(rawOwner) {
    const owner = normalizeOwner(rawOwner);
    const mine = () => Array.from(index.values()).filter((r) => ownerOf(r) === owner);
    const reachable = (id) => {
      const record = index.get(String(id));
      return record && ownerOf(record) === owner ? record : null;
    };

    return {
      owner,

      async list(opts) {
        await ready();
        const rows = mine();
        return Object.assign(pageOf(rows, opts), { languages: languageCounts(rows) });
      },

      async get(id) {
        await ready();
        return reachable(id);
      },

      async create(raw) {
        await ready();
        return createRecord(raw, owner);
      },

      async update(id, patch) {
        await ready();
        if (!reachable(id)) return null;
        return updateRecord(id, patch);
      },

      async remove(id) {
        await ready();
        if (!reachable(id)) return false;
        return removeRecord(id);
      },

      async removeAudio(id) {
        await ready();
        if (!reachable(id)) return null;
        return removeAudio(id);
      },

      /** 这桶里的录音文件路径（先过所有权，拿不到别人的） */
      async audioPath(id) {
        await ready();
        if (!reachable(id)) return '';
        return audioPath(id);
      },

      /** 存原始录音（文件名按记录 id 起；此刻记录还没建，所以这一步不过所有权） */
      saveAudio,

      async clear() {
        await ready();
        const removed = await removeMany(mine());
        await sweepOrphanAudio();
        return removed;
      },

      async count() {
        await ready();
        return mine().length;
      },

      async exportAll(format, opts) {
        await ready();
        const rows = sorted(mine()).filter((r) => Record.matches(r, opts || {}));
        return Record.exportBundle(rows, format);
      },

      /**
       * 把「没登录时录的」那些留档认领过来。
       *
       * 登录之后界面上那句「本地还有 N 条」点一下就走这里。
       * 只在**已经登录**时可用：owner 是 local 的话认领等于原地打转。
       * 认领是显式动作、只动这一桶的归属，不删不改别人的东西。
       */
      async claimLocal() {
        await ready();
        if (owner === LOCAL_OWNER) return 0;
        const rows = Array.from(index.values()).filter((r) => ownerOf(r) === LOCAL_OWNER);
        for (const record of rows) {
          record.owner = owner;
          await save(record);
        }
        if (rows.length) await trim(owner);
        return rows.length;
      },
    };
  }

  return {
    dir,
    audioDir,
    ready,
    scope,

    /** 每个主人各有多少条（本机巡检 / 命令行用；**不挂接口**，那等于给别人一份名录） */
    async owners() {
      await ready();
      const out = {};
      for (const r of index.values()) {
        const key = ownerOf(r);
        out[key] = (out[key] || 0) + 1;
      }
      return out;
    },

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
      const removed = await removeMany(Array.from(index.values()));
      await sweepOrphanAudio();
      return removed;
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
