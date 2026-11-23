'use strict';

/**
 * 社区分享（lib/community.js）的测试：分享 / 更新 / 点赞去重 / 排序 / 撤下。
 * 运行：node test/community.test.js
 */

const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { eq, ok, not, has, group, report, sleep } = require('./harness.js');
const Community = require('../lib/community.js');

async function withStore(fn) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lanshai-community-'));
  const store = Community.createCommunityStore({ file: path.join(dir, 'community.json'), log: () => {} });
  try {
    await fn(store, dir);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

(async function main() {
  console.log('分享');

  await withStore(async (store) => {
    await group('挂一张上去：署名、说明、提示词都收着了', async () => {
      const out = store.add({
        recordId: 'img_a1',
        file: 'img_a1.png',
        mime: 'image/png',
        author: '  小  飞 ',
        note: '这是我第一个满意的夜景',
        prompt: '霓虹雨夜',
        model: 'gpt-image-2',
        styleId: 'cyberpunk',
        styleLabel: '赛博朋克',
        size: '1280x720',
      });
      eq(out.ok, true, '分享成功');
      ok(out.entry.id.startsWith('sh_'), '有分享 id');
      eq(out.entry.author, '小 飞', '署名压成单空格');
      eq(store.count(), 1, '社区里有一张');

      const listed = store.list({});
      eq(listed.total, 1, '列表里也有');
      eq(listed.items[0].prompt, '霓虹雨夜', '提示词可见');
      eq(listed.items[0].likes, 0, '初始 0 赞');
      eq(listed.items[0].likers, undefined, '对外不透出点赞者名单');
    });

    await group('同一张再分享一次是更新，不是新增', async () => {
      const out = store.add({ recordId: 'img_a1', file: 'img_a1.png', author: '小飞', note: '改了一下说明' });
      eq(out.ok, true, '成功');
      eq(out.updated, true, '标记为更新');
      eq(store.count(), 1, '还是一条');
      eq(store.list({}).items[0].note, '改了一下说明', '说明更新了');
    });

    await group('没存到本地的图不能分享', async () => {
      const out = store.add({ recordId: 'img_remote', file: '', author: 'x' });
      eq(out.ok, false, '拒绝');
      has(out.message, '存到本地', '说明为什么');
      const missing = store.add({ file: 'x.png' });
      eq(missing.ok, false, '没有 recordId 也拒绝');
    });

    await group('不公开提示词：对外只给图，不给描述', async () => {
      store.add({ recordId: 'img_secret', file: 'img_secret.png', prompt: '秘密的提示词', hidePrompt: true });
      const item = store.list({}).items.find((e) => e.recordId === 'img_secret');
      eq(item.prompt, '', '提示词被隐去');
      eq(item.hidePrompt, true, '标记还在，界面才能解释为什么点不了「拿来改」');
    });

    await group('点赞：同一台浏览器点两次就是取消', async () => {
      const entry = store.list({}).items[0];
      const first = store.like(entry.id, 'viewer-a');
      eq(first.ok, true, '点赞成功');
      eq(first.likes, 1, '1 个赞');
      eq(first.liked, true, '标记为已赞');

      const second = store.like(entry.id, 'viewer-a');
      eq(second.likes, 0, '再点一次取消了');
      eq(second.liked, false, '标记为未赞');

      store.like(entry.id, 'viewer-a');
      const other = store.like(entry.id, 'viewer-b');
      eq(other.likes, 2, '两个人各点一次是 2');
      eq(store.like('sh_nope', 'viewer-a').ok, false, '不存在的条目点赞返回失败');
      eq(store.like(entry.id, '').ok, false, '没有点赞标识就拒绝');
    });

    await group('带 viewerId 列表时能看出「我赞过没有」', async () => {
      const forA = store.list({ viewerId: 'viewer-a' }).items[0];
      const forC = store.list({ viewerId: 'viewer-c' }).items[0];
      eq(forA.liked, true, 'A 赞过');
      eq(forC.liked, false, 'C 没赞过');
    });

    await group('排序：最新 / 最热', async () => {
      await sleep(6);
      store.add({ recordId: 'img_newest', file: 'img_newest.png' });
      const newest = store.list({ sort: 'new' });
      eq(newest.items[0].recordId, 'img_newest', '最新的在最前');
      eq(newest.sort, 'new', '排序方式回显');

      const hot = store.list({ sort: 'hot' });
      ok(hot.items[0].likes >= hot.items[1].likes, '最热的点赞数不少于后面的');
      eq(hot.items[0].likes, 2, '点赞最多的那张（被赞了两次）排最前');
      not(hot.items[0].recordId === 'img_newest', '不是最新的那张，而是最热的');
    });

    await group('分页：limit / offset 各取一段，recordIds 给全量', async () => {
      // 前面已经有几张了，再补到 5 张，按 2 张一页取
      for (let i = 0; i < 3; i += 1) {
        await sleep(4);
        store.add({ recordId: `img_p${i}`, file: `img_p${i}.png` });
      }
      const all = store.list({ limit: 60 });
      const total = all.total;
      ok(total >= 5, `总共 ${total} 张`);

      const p1 = store.list({ limit: 2, offset: 0 });
      const p2 = store.list({ limit: 2, offset: 2 });
      eq(p1.items.length, 2, '第一页 2 张');
      eq(p2.items.length, 2, '第二页 2 张');
      eq(p1.total, total, '每页都带回总数');
      eq(p1.limit, 2, '回显 limit');
      eq(p2.offset, 2, '回显 offset');
      ok(!p1.items.some((a) => p2.items.some((b) => b.id === a.id)), '两页不重叠');
      eq(p1.items[0].id, all.items[0].id, '第一页从最新的开始（和 sort=new 一致）');

      // 「已分享」小标要认全量，不能只看这一页
      eq(p1.recordIds.length, total, 'recordIds 是全量，不是当前页');
      ok(p1.recordIds.includes('img_p0'), '别的页上的也在里面');

      // 越界的那一页是空的，但总数照给（前端据此退回一页）
      const beyond = store.list({ limit: 2, offset: total + 4 });
      eq(beyond.items.length, 0, '越界页没有条目');
      eq(beyond.total, total, '总数仍然正确');
    });

    await group('撤下：按条目 / 按图片 / 全清', async () => {
      eq(store.removeByRecord('img_newest'), 1, '按图片撤下返回条数');
      const entry = store.list({}).items[0];
      eq(store.remove(entry.id).ok, true, '按条目撤下成功');
      const again = store.remove(entry.id);
      eq(again.ok, false, '再撤失败');
      eq(again.code, 'not_found', '并说清是「不在了」');
      const left = store.count();
      eq(store.clear(), left, '全清返回条数');
      eq(store.count(), 0, '清干净了');
    });

    await group('归属：只能改 / 撤自己挂的，别人的动不了', async () => {
      await store.clear();
      const mine = store.add({ recordId: 'img_mine', file: 'img_mine.png', owner: 'u_a', author: 'A' });
      eq(mine.ok, true, 'A 挂上去');
      const others = store.add({ recordId: 'img_other', file: 'img_other.png', owner: 'u_b', author: 'B' });
      eq(others.ok, true, 'B 挂上去');

      // 列表：所有人看得到全部（这就是社区），但 mine 只对自己那条为真
      const asA = store.list({ owner: 'u_a' });
      eq(asA.items.length, 2, '展墙是所有人一起看的');
      eq(asA.items.find((e) => e.recordId === 'img_mine').mine, true, '自己的那条 mine=true');
      eq(asA.items.find((e) => e.recordId === 'img_other').mine, false, '别人的 mine=false');

      // 改：拿别人的 recordId 改署名 → 拒
      const hijack = store.add({ recordId: 'img_other', file: 'img_other.png', owner: 'u_a', author: '冒充' });
      eq(hijack.ok, false, '改别人挂的那条要被拒');
      eq(hijack.code, 'not_owner', '原因说清是「不是你挂的」');
      eq(store.get(others.entry.id).author, 'B', 'B 的署名没被改掉');

      // 撤：撤别人的 → 拒；撤自己的 → 行
      const dropOther = store.remove(others.entry.id, 'u_a');
      eq(dropOther.ok, false, '撤别人的要被拒');
      eq(dropOther.code, 'not_owner', '原因说清');
      eq(store.count(), 2, '一条都没少');

      eq(store.remove(mine.entry.id, 'u_a').ok, true, '撤自己的可以');
      eq(store.count(), 1, '少了一条');

      // 清空：只清自己的
      await store.add({ recordId: 'img_a2', file: 'img_a2.png', owner: 'u_a' });
      eq(store.clear('u_a'), 1, 'A 清掉自己那 1 条');
      eq(store.count(), 1, 'B 的那条还在');
      eq(store.list({}).items[0].recordId, 'img_other', '剩下的就是 B 的');
    });
  });

  await group('分享落盘，重启还在（点赞数也留着）', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lanshai-community2-'));
    const file = path.join(dir, 'community.json');
    try {
      const store = Community.createCommunityStore({ file, log: () => {} });
      store.add({ recordId: 'img_keep', file: 'img_keep.png', author: '小飞', prompt: '留着' });
      const id = store.list({}).items[0].id;
      store.like(id, 'viewer-a');

      const again = Community.createCommunityStore({ file, log: () => {} });
      eq(again.count(), 1, '重启后还有一条');
      eq(again.list({}).items[0].likes, 1, '点赞数也还在');
      eq(again.list({ viewerId: 'viewer-a' }).items[0].liked, true, '谁赞过也还在');
    } finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  await group('文件坏了当作空展墙（不崩、还能继续分享）', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lanshai-community3-'));
    const file = path.join(dir, 'community.json');
    try {
      await fsp.writeFile(file, 'not json at all', 'utf8');
      const store = Community.createCommunityStore({ file, log: () => {} });
      eq(store.count(), 0, '空列表');
      eq(store.add({ recordId: 'img_x', file: 'img_x.png' }).ok, true, '还能分享');
    } finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  report('community');
})();
