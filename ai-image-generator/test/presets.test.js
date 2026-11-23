'use strict';

/**
 * 印相配方（lib/presets.js）的测试：内置配方、用户预设的增删覆盖、落盘与重启。
 * 运行：node test/presets.test.js
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { eq, ok, not, has, group, report } = require('./harness.js');
const Presets = require('../lib/presets.js');
const Styles = require('../lib/styles.js');

async function withStore(fn) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lanshai-presets-'));
  const store = Presets.createPresetStore({ file: path.join(dir, 'presets.json'), log: () => {} });
  try {
    await fn(store, dir);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

(async function main() {
  console.log('内置配方');

  await group('几套开箱即用的配方，参数都是合法的', () => {
    const styleIds = Styles.STYLES.map((s) => s.id);
    const ratios = Styles.SIZE_TABLE.map((r) => r.ratio);
    ok(Presets.BUILTIN_PRESETS.length >= 4, `内置 ${Presets.BUILTIN_PRESETS.length} 套`);
    Presets.BUILTIN_PRESETS.forEach((p) => {
      const one = Presets.normalizePreset(p);
      ok(styleIds.includes(one.styleId), `${p.name} 的风格存在`);
      ok(ratios.includes(one.ratio), `${p.name} 的画幅存在`);
      ok(Styles.TIERS.includes(one.tier), `${p.name} 的清晰度合法`);
      eq(one.builtin, false, 'normalize 之后 builtin 标记由 store 决定');
      ok(one.extra.length > 10, `${p.name} 带了附加词`);
    });
    eq(Presets.normalizePreset(Presets.BUILTIN_PRESETS[0]).builtin, false, '规范化时会清掉 builtin（内置标记由 list 负责）');
  });

  await group('填错的值一律退回默认，不让坏数据进界面', () => {
    const one = Presets.normalizePreset({ name: '随便', styleId: '不存在', ratio: '9:99', tier: '9K', quality: 'ultra' });
    eq(one.styleId, Styles.STYLES[0].id, '风格退回第一个');
    eq(one.ratio, Styles.DEFAULT_RATIO, '画幅退回默认');
    eq(one.tier, Styles.DEFAULT_TIER, '清晰度退回默认');
    eq(one.quality, Styles.DEFAULT_QUALITY, '画质退回默认');
    eq(Presets.normalizePreset({ name: '  多个   空格  ' }).name, '多个 空格', '名字压成单空格');
    eq(Presets.normalizePreset({ name: 'x'.repeat(40) }).name.length, Presets.LIMITS.nameMax, '名字有长度上限');
  });

  await group('描述也是配方的一部分：能存长一点的提示词', () => {
    // 以前 extra 只当「附加词」，上限 300；现在它是套用时直接替换描述的那段话，
    // 所以上限跟描述框一致（2000），不然长一点的描述存进配方就被悄悄截短了
    eq(Presets.LIMITS.extraMax, 2000, '和描述框同一个上限');
    const long = '雨后的老城区，一个人撑着红伞走过积水，路灯刚亮，'.repeat(15);
    ok(long.length > 300 && long.length < 2000, `这段有 ${long.length} 字，介于旧上限和新上限之间`);
    const kept = Presets.normalizePreset({ name: '长描述', extra: long });
    eq(kept.extra.length, long.length, '整段都留下了，没被截成 300');

    const tooLong = Presets.normalizePreset({ name: '超长', extra: 'x'.repeat(2600) });
    eq(tooLong.extra.length, Presets.LIMITS.extraMax, '超过 2000 才截断');
  });

  await group('没有名字的预设存不了', () => {
    const out = Presets.validatePreset({ styleId: 'photo' });
    eq(out.ok, false, '拒绝');
    has(out.message, '名字', '说清楚缺什么');
    eq(Presets.validatePreset({ name: '夜' }).ok, false, '一个字太短，也拒绝');
    eq(Presets.validatePreset({ name: '夜景' }).ok, true, '两个字就行');
  });

  console.log('用户预设');

  await withStore(async (store) => {
    await group('存一个、列出来、再重启还认得', async () => {
      const out = store.add({ name: '我的夜景', styleId: 'cyberpunk', ratio: '16:9', tier: '2K', quality: 'medium', model: 'gpt-image-2' });
      eq(out.ok, true, '存下了');
      ok(out.preset.id.startsWith('ps_'), '有 id');
      eq(out.replaced, false, '不是覆盖');

      const listed = store.list();
      eq(listed.saved.length, 1, '列表里有一条');
      eq(listed.builtin.length, Presets.BUILTIN_PRESETS.length, '内置的还在');
      eq(listed.saved[0].name, '我的夜景', '名字对');
      eq(listed.saved[0].ratio, '16:9', '画幅对');

      const again = Presets.createPresetStore({ file: store.file, log: () => {} });
      eq(again.list().saved.length, 1, '新实例（等价于重启）读得到');
    });

    await group('同名就覆盖，不重复堆', async () => {
      const out = store.add({ name: '我的夜景', styleId: 'photo', ratio: '1:1', tier: '1K', quality: 'low' });
      eq(out.ok, true, '成功');
      eq(out.replaced, true, '标记为覆盖');
      eq(store.list().saved.length, 1, '还是一条');
      eq(store.list().saved[0].styleId, 'photo', '内容更新了');
    });

    await group('删一个；删不存在的说清楚', async () => {
      const id = store.list().saved[0].id;
      eq(store.remove(id).ok, true, '删掉了');
      eq(store.list().saved.length, 0, '列表空了');
      const again = store.remove(id);
      eq(again.ok, false, '再删失败');
      eq(again.code, 'not_found', '并说清是「不在了」而不是「不是你的」');
    });

    await group('存到上限就不让存了', async () => {
      for (let i = 0; i < Presets.LIMITS.count; i += 1) {
        store.add({ name: `预设${i}`, styleId: 'photo' });
      }
      eq(store.list().saved.length, Presets.LIMITS.count, `存满 ${Presets.LIMITS.count} 条`);
      const extra = store.add({ name: '再来一个' });
      eq(extra.ok, false, '超限拒绝');
      has(extra.message, '最多', '说明为什么');
    });

    await group('归属：自己的配方只有自己看得到，别人的动不了', async () => {
      // 换一个干净的 store
      const dir2 = await fsp.mkdtemp(path.join(os.tmpdir(), 'lanshai-presets-own-'));
      const store2 = Presets.createPresetStore({ file: path.join(dir2, 'presets.json'), log: () => {} });
      try {
        const a = store2.add({ name: '我的夜景', styleId: 'cyberpunk' }, 'u_a');
        eq(a.ok, true, 'A 存了一套');
        const b = store2.add({ name: '我的夜景', styleId: 'photo' }, 'u_b');
        eq(b.ok, true, 'B 存同名的一套（不算覆盖别人的）');
        not(a.preset.id === b.preset.id, '各有各的 id');

        eq(store2.list('u_a').saved.length, 1, 'A 只看得到自己的 1 套');
        eq(store2.list('u_a').saved[0].styleId, 'cyberpunk', '是 A 那套');
        eq(store2.list('u_b').saved[0].styleId, 'photo', 'B 看到的是自己的');
        ok(store2.list('u_a').builtin.length > 0, '内置配方所有人共用');

        // 同名覆盖只在「自己的」里面找
        const a2 = store2.add({ name: '我的夜景', styleId: 'cinema' }, 'u_a');
        eq(a2.replaced, true, 'A 覆盖自己的同名配方');
        eq(store2.list('u_b').saved[0].styleId, 'photo', 'B 的同名配方没被牵连');

        eq(store2.remove(b.preset.id, 'u_a').ok, false, '删别人的配方删不掉');
        eq(store2.remove(b.preset.id, 'u_a').code, 'not_owner', '原因说清');
        eq(store2.list('u_b').saved.length, 1, 'B 的还在');

        eq(store2.remove(b.preset.id, 'u_b').ok, true, '删自己的可以');
        eq(store2.list('u_b').saved.length, 0, 'B 空了，A 不受影响');
        eq(store2.list('u_a').saved.length, 1, 'A 的还是 1 套');
      } finally {
        await fsp.rm(dir2, { recursive: true, force: true }).catch(() => {});
      }
    });
  });

  await group('文件坏了当作没有预设（不把整本当空数据之外的东西）', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lanshai-presets-bad-'));
    const file = path.join(dir, 'presets.json');
    try {
      await fsp.writeFile(file, '{ 这不是 JSON', 'utf8');
      const store = Presets.createPresetStore({ file, log: () => {} });
      eq(store.list().saved, [], '读不了就是空列表');
      eq(store.list().builtin.length > 0, true, '内置配方照常可用');
      const out = store.add({ name: '恢复后存的' });
      eq(out.ok, true, '还能继续存');
      has(fs.readFileSync(file, 'utf8'), '恢复后存的', '写回去了');
    } finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  report('presets');
})();
