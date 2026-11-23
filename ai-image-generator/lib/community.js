/*!
 * 蓝晒 · AI 图片生成器 —— 社区分享（community.js，仅服务端）
 *
 * 「社区」在这个项目里是**本机的一份展墙**：把一张出过的图挂上去，写下署名和一句说明，
 * 其他人（同一台机器上的其他浏览器 / 局域网里的同事）就能在社区里看到、点赞、
 * 顺手把提示词拿走自己再改一版（remix）。
 *
 * 为什么不做成真正的线上社区：这个项目是零依赖、只跑在本机的，凭空接一个外部服务
 * 会让「下载 / 历史」这些承诺变得不成立。所以：数据留在本机，分享靠链接。
 *
 * 存在 data/community.json：一条分享一个对象（图片本体还在 data/images/ 里，不复制）。
 *
 * 主人（owner）：每条分享记着「是谁挂上去的」（登录后是账号 id，没登录是 local）。
 * 展墙是**所有人一起看**的（这就是社区的意义），但**挂上去 / 撤下来只有本人能做** ——
 * 见 add / remove 里那两行 owner 判断。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const Rules = require('./auth-rules.js');

const LIMITS = {
  count: 500,
  authorMax: 24,
  noteMax: 120,
  likersMax: 2000,
};

function random4() {
  return Math.random().toString(36).slice(2, 6).padEnd(4, '0');
}

function normalizeEntry(input) {
  const e = input || {};
  return {
    id: String(e.id || ''),
    recordId: String(e.recordId || ''),
    // 谁挂的：老分享没有这个字段 → 一律当成本机（local）的
    owner: Rules.normalizeOwner(e.owner),
    file: path.basename(String(e.file || '')),
    mime: String(e.mime || 'image/png').slice(0, 40),
    author: String(e.author || '匿名').replace(/\s+/g, ' ').trim().slice(0, LIMITS.authorMax) || '匿名',
    note: String(e.note || '').replace(/\s+/g, ' ').trim().slice(0, LIMITS.noteMax),
    prompt: String(e.prompt || '').slice(0, 2000),
    hidePrompt: Boolean(e.hidePrompt),
    model: String(e.model || '').slice(0, 80),
    styleId: String(e.styleId || '').slice(0, 24),
    styleLabel: String(e.styleLabel || '').slice(0, 24),
    size: String(e.size || '').slice(0, 24),
    sharedAt: Number(e.sharedAt) || Date.now(),
    likes: Math.max(0, Math.trunc(Number(e.likes) || 0)),
    likers: Array.isArray(e.likers) ? e.likers.map((v) => String(v).slice(0, 64)).slice(0, LIMITS.likersMax) : [],
  };
}

/**
 * 社区存储。
 * @param {object} options { file, log }
 */
function createCommunityStore(options) {
  const opt = options || {};
  const file = opt.file || path.join(process.cwd(), 'data', 'community.json');
  const log = typeof opt.log === 'function' ? opt.log : () => {};
  let data = { version: 1, entries: [] };

  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && Array.isArray(parsed.entries)) {
        data = { version: 1, entries: parsed.entries.map(normalizeEntry).filter((e) => e.recordId) };
      }
    }
  } catch (err) {
    log(`[community] 社区文件读不了，已忽略：${err.message}`);
    data = { version: 1, entries: [] };
  }

  function flush() {
    try {
      const tmp = `${file}.tmp-${process.pid}-${random4()}`;
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
      try {
        fs.renameSync(tmp, file);
      } catch {
        fs.copyFileSync(tmp, file);
        try {
          fs.unlinkSync(tmp);
        } catch {
          /* ignore */
        }
      }
    } catch (err) {
      log(`[community] 社区没写成：${err.message}`);
    }
  }

  /**
   * 给界面看的形状：对外的字段叫 publicView（别把 likers 这种内部细节全甩出去）。
   *
   * `owner` 是**看的人**是谁：用它算出 `mine` —— 界面上「撤下」只给作者本人看。
   * 注意 `owner`（作者）本身也不往外发：谁挂的不需要暴露成 id，署名已经有 author 了。
   */
  function publicView(entry, viewerId, viewerOwner) {
    const viewer = String(viewerId || '');
    return {
      id: entry.id,
      recordId: entry.recordId,
      file: entry.file,
      mime: entry.mime,
      author: entry.author,
      note: entry.note,
      prompt: entry.hidePrompt ? '' : entry.prompt,
      hidePrompt: entry.hidePrompt,
      model: entry.model,
      styleId: entry.styleId,
      styleLabel: entry.styleLabel,
      size: entry.size,
      sharedAt: entry.sharedAt,
      likes: entry.likes,
      liked: viewer ? entry.likers.includes(viewer) : false,
      // 这条是不是我看的人挂的：不是本人就不显示「撤下」
      mine: viewerOwner ? Rules.normalizeOwner(entry.owner) === Rules.normalizeOwner(viewerOwner) : false,
    };
  }

  return {
    file,

    list(query) {
      const q = query || {};
      const sort = q.sort === 'hot' ? 'hot' : 'new';
      const limit = Math.min(60, Math.max(1, Math.trunc(Number(q.limit) || 24)));
      const offset = Math.max(0, Math.trunc(Number(q.offset) || 0));
      const all = data.entries.slice();
      all.sort((a, b) =>
        sort === 'hot' ? b.likes - a.likes || b.sharedAt - a.sharedAt : b.sharedAt - a.sharedAt
      );
      return {
        total: all.length,
        sort,
        limit,
        offset,
        // 界面上的「已分享」小标要认全量，不能只看当前这一页
        recordIds: all.map((e) => e.recordId),
        items: all.slice(offset, offset + limit).map((e) => publicView(e, q.viewerId, q.owner)),
      };
    },

    get(id) {
      const hit = data.entries.find((e) => e.id === String(id || ''));
      return hit ? Object.assign({}, hit) : null;
    },

    byRecord(recordId) {
      const hit = data.entries.find((e) => e.recordId === String(recordId || ''));
      return hit ? Object.assign({}, hit) : null;
    },

    /**
     * 分享一张图。同一张图重复分享就更新署名与说明，不重复占位。
     *
     * 两条归属规矩：
     *   · 新挂上去的条目，owner 以调用方（服务端按当前登录人算出来的）为准 ——
     *     客户端带来的 owner 一律不听；
     *   · 已经挂着的那条**只许本人更新**：别人（或未登录的本机）拿同一个 recordId
     *     改不了你的署名和说明。
     */
    add(input) {
      const e = input || {};
      if (!e.recordId) return { ok: false, message: '缺少要分享的图片' };
      const owner = Rules.normalizeOwner(e.owner);
      const existing = data.entries.find((item) => item.recordId === String(e.recordId));
      if (existing && Rules.normalizeOwner(existing.owner) !== owner) {
        return { ok: false, code: 'not_owner', message: '这张不是你挂上去的，改不了它的署名和说明' };
      }
      const base = normalizeEntry(
        Object.assign({}, existing || {}, {
          id: existing ? existing.id : `sh_${Date.now().toString(36)}_${random4()}`,
          sharedAt: existing ? existing.sharedAt : Date.now(),
          likes: existing ? existing.likes : 0,
          likers: existing ? existing.likers : [],
        }, e, { owner })
      );
      if (!base.file) return { ok: false, message: '这张图没存到本地，分享不了（上游链接会过期）' };
      if (existing) {
        Object.assign(existing, base);
      } else {
        if (data.entries.length >= LIMITS.count) return { ok: false, message: `社区最多挂 ${LIMITS.count} 张` };
        data.entries.unshift(base);
      }
      flush();
      return { ok: true, entry: Object.assign({}, existing || base), updated: Boolean(existing) };
    },

    /** 点赞 / 取消点赞（同一台浏览器点两次就是取消） */
    like(id, viewerId) {
      const entry = data.entries.find((e) => e.id === String(id || ''));
      if (!entry) return { ok: false, message: '这条分享已经不在了' };
      const viewer = String(viewerId || '').slice(0, 40);
      if (!viewer) return { ok: false, message: '缺少点赞标识' };
      const index = entry.likers.indexOf(viewer);
      if (index >= 0) entry.likers.splice(index, 1);
      else entry.likers.push(viewer);
      entry.likes = entry.likers.length;
      flush();
      return { ok: true, likes: entry.likes, liked: index < 0 };
    },

    /**
     * 撤下。**只有作者本人能撤**：给了 owner 就核对主人，对不上就当你没撤。
     * 不传 owner 的那个调用只给「删历史记录时顺手撤掉它的分享」用（那条记录本来就是我的）。
     */
    remove(id, owner) {
      const key = String(id || '');
      const entry = data.entries.find((e) => e.id === key);
      if (!entry) return { ok: false, code: 'not_found', message: '这条分享已经不在了' };
      if (owner !== undefined && owner !== null) {
        const mine = Rules.normalizeOwner(owner);
        if (Rules.normalizeOwner(entry.owner) !== mine) {
          return { ok: false, code: 'not_owner', message: '这条不是你挂上去的，撤不了' };
        }
      }
      data.entries = data.entries.filter((e) => e.id !== key);
      flush();
      return { ok: true, id: key };
    },

    /** 删一张图时顺手撤掉它的分享（记录都删了，分享不该留一个破图） */
    removeByRecord(recordId) {
      const key = String(recordId || '');
      const before = data.entries.length;
      data.entries = data.entries.filter((e) => e.recordId !== key);
      if (data.entries.length === before) return 0;
      flush();
      return before - data.entries.length;
    },

    /**
     * 清空。给了 owner 就只清这个人的（「清空我的历史」不该把别人的分享也抹掉），
     * 不给就是全清（只在整份数据被删掉时用）。
     */
    clear(owner) {
      const hasOwner = owner !== undefined && owner !== null;
      const mine = hasOwner ? Rules.normalizeOwner(owner) : '';
      const keep = hasOwner
        ? data.entries.filter((e) => Rules.normalizeOwner(e.owner) !== mine)
        : [];
      const removed = data.entries.length - keep.length;
      if (!removed) return 0;
      data.entries = keep;
      flush();
      return removed;
    },

    count() {
      return data.entries.length;
    },
  };
}

module.exports = {
  LIMITS,
  normalizeEntry,
  createCommunityStore,
};
