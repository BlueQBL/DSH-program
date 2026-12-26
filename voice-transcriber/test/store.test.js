'use strict';

/**
 * 留档落盘：一 record 一 json、一条一条独立、录音文件跟着记录走。
 *
 * 这一层最该钉住的是「删干净」：删一条记录要连它的录音一起删，
 * 清空要把录音目录也清空 —— 不然用户以为删了，磁盘上还躺着几百兆录音。
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { eq, ok, not, has, group, report } = require('./harness.js');
const Store = require('../lib/store.js');
const Record = require('../lib/record.js');

(async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vt-store-'));
  const historyDir = path.join(dir, 'history');
  const audioDir = path.join(dir, 'audio');
  const store = Store.createStore({ dir: historyDir, audioDir });

  await group('建一条', async () => {
    const record = await store.create({ text: '第一段转写内容\n第二行', language: 'zh', languageName: '中文', model: 'whisper-1' });
    ok(record.id.startsWith('v_'), 'id 有前缀');
    eq(record.title, '第一段转写内容', '标题取第一行');
    eq(record.text, '第一段转写内容\n第二行', '正文留着换行');
    eq(record.originalText, record.text, '原稿 = 第一次的文本');
    eq(record.edited, false, '一开始没改过');
    ok(fs.existsSync(path.join(historyDir, `${record.id}.json`)), '真的落盘了');
    eq(await store.count(), 1, '计数 1');
  });

  await group('空内容不许存', async () => {
    let err = null;
    try {
      await store.create({ text: '   ' });
    } catch (e) {
      err = e;
    }
    ok(err, '空文本要抛错');
    has(err.message, '没有可保存', '错误说清楚');
    eq(await store.count(), 1, '没有多出一条');
  });

  await group('改正文 = 变成「已编辑」', async () => {
    const out = await store.list();
    const id = out.items[0].id;
    const before = await store.get(id);
    const updated = await store.update(id, { text: '改过的内容' });
    eq(updated.text, '改过的内容', '正文改了');
    eq(updated.originalText, before.originalText, '原稿没动');
    eq(updated.edited, true, '标成已编辑');
    eq(updated.title, before.title, '标题不会被顺手改掉');
    ok(updated.updatedAt >= updated.createdAt, 'updatedAt 更新了');
  });

  await group('标题 / 星标', async () => {
    const out = await store.list();
    const id = out.items[0].id;
    await store.update(id, { title: '我自己起的名字', starred: true });
    const after = await store.get(id);
    eq(after.title, '我自己起的名字', '标题改了');
    eq(after.starred, true, '星标存住了');
    await store.update(id, { title: '   ' });
    eq((await store.get(id)).title, '我自己起的名字', '空标题不覆盖原来的');
  });

  await group('录音文件跟着记录走', async () => {
    const record = await store.create({ text: '带录音的一条' });
    const saved = await store.saveAudio(record.id, Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 9, 9]), 'webm');
    eq(saved.file, `${record.id}.webm`, '文件名就是 记录id.扩展名');
    eq(saved.bytes, 6, '字节数');
    await store.update(record.id, {}); // 触发一次保存（audio 字段由调用方写）
    const current = await store.get(record.id);
    current.audio = { file: saved.file, bytes: saved.bytes, mime: 'audio/webm', format: 'webm' };
    await store.update(record.id, {});
    const p = await store.audioPath(record.id);
    ok(p.endsWith(`${record.id}.webm`), 'audioPath 指到那个文件');
    ok(fs.existsSync(p), '文件确实在');

    await store.remove(record.id);
    not(fs.existsSync(p), '删记录要把录音一起删掉');
    eq(await store.audioPath(record.id), '', '删掉之后 audioPath 是空');
  });

  await group('只删录音、留文字', async () => {
    const record = await store.create({ text: '这条要留着文字', language: 'zh', languageName: '中文' });
    const saved = await store.saveAudio(record.id, Buffer.from([1, 2, 3, 4, 5]), 'webm');
    const current = await store.get(record.id);
    current.audio = { file: saved.file, bytes: saved.bytes, mime: 'audio/webm', format: 'webm' };
    await store.update(record.id, {});
    const file = path.join(audioDir, saved.file);
    ok(fs.existsSync(file), '先确认录音文件真的在');

    const after = await store.removeAudio(record.id);
    eq(after.audio, null, 'audio 字段清掉了');
    eq(after.text, '这条要留着文字', '文字留着');
    not(fs.existsSync(file), '磁盘上的录音文件删了');
    eq(await store.audioPath(record.id), '', 'audioPath 也指不到东西了');
    ok(await store.get(record.id), '记录本身还在（只删录音，不是删记录）');

    const again = await store.removeAudio(record.id);
    eq(again, null, '本来没有录音时返回 null（不是抛错）');
    eq(await store.removeAudio('v_nope_1'), null, '记录不存在也返回 null');
    await store.remove(record.id);
  });

  await group('筛选：关键词 / 星标', async () => {
    await store.create({ text: '第二条：下午开会讨论语音转写的方案' });
    await store.create({ text: '第三条：买菜清单，西红柿两个' });
    const all = await store.list();
    ok(all.total >= 2, '有几条了');
    const hit = await store.list({ q: '改过的' });
    eq(hit.total, 1, '按正文关键词搜到 1 条');
    const none = await store.list({ q: '这句话谁也没说过' });
    eq(none.total, 0, '搜不到就是 0');
    const starred = await store.list({ starred: true });
    eq(starred.total, 1, '星标筛选 1 条');
    const multi = await store.list({ q: '改过 内容' });
    ok(multi.total >= 1, '多个词是「都要有」');
  });

  await group('每条独立，坏一条不影响别人', async () => {
    const bad = path.join(historyDir, 'v_broken_1.json');
    await fsp.writeFile(bad, '{ 这不是 JSON', 'utf8');
    // 重新起一个 store（模拟重启）
    const store2 = Store.createStore({ dir: historyDir, audioDir });
    const out = await store2.list();
    ok(out.total >= 2, '其余记录都还在');
    await fsp.rm(bad, { force: true });
  });

  await group('重启之后还在', async () => {
    const store3 = Store.createStore({ dir: historyDir, audioDir });
    const out = await store3.list();
    ok(out.total >= 2, '重新读盘之后记录还在');
    ok(out.items[0].excerpt.length > 0, '列表带摘要');
    ok(!('text' in out.items[0]) || out.items[0].text === undefined, '列表里不带全文（省带宽）');
  });

  await group('导出', async () => {
    const md = await store.exportAll('md');
    eq(md.ext, 'md', 'md 扩展名');
    has(md.mime, 'markdown', 'md 的 mime');
    has(md.body, '拾音', 'md 有标题');

    const txt = await store.exportAll('txt');
    eq(txt.ext, 'txt', 'txt 扩展名');
    has(txt.mime, 'text/plain', 'txt 的 mime');

    const json = await store.exportAll('json');
    ok(Array.isArray(JSON.parse(json.body)), 'json 导出是数组');

    const filtered = await store.exportAll('md', { q: '改过' });
    ok(filtered.body.length < md.body.length, '带关键词的导出更短');
  });

  await group('清空：记录和录音都要没了', async () => {
    const r1 = await store.create({ text: '清空用的一条' });
    const saved = await store.saveAudio(r1.id, Buffer.from([1, 2, 3, 4]), 'wav');
    const file = path.join(audioDir, saved.file);
    ok(fs.existsSync(file), '先确认文件在');
    const removed = await store.clear();
    ok(removed >= 3, '清掉若干条');
    eq(await store.count(), 0, '计数归零');
    not(fs.existsSync(file), '录音文件也删了');
    eq((await fsp.readdir(historyDir)).filter((n) => n.endsWith('.json')).length, 0, 'history 目录里没有残留 json');
  });

  await group('条数上限：清最旧的，星标留着', async () => {
    const small = Store.createStore({ dir: path.join(dir, 'h2'), audioDir: path.join(dir, 'a2') });
    // 直接改 Record.LIMITS 来测裁剪逻辑，不然要造 400 条
    const original = Record.LIMITS.records;
    Record.LIMITS.records = 3;
    try {
      const made = [];
      for (let i = 0; i < 5; i += 1) {
        const r = await small.create({ text: `第 ${i} 条` });
        await new Promise((res) => setTimeout(res, 5)); // 保证 updatedAt 有先后
        made.push(r);
        // 第一条一建出来就加星：不然它在第 4 条进来的时候就已经被裁掉了
        if (i === 0) await small.update(r.id, { starred: true });
      }
      const out = await small.list();
      eq(out.total, 3, '裁剪到上限 3 条');
      const ids = out.items.map((i) => i.id);
      ok(ids.includes(made[0].id), '星标的那条（最旧）没被清掉');
      ok(ids.includes(made[4].id), '最新的那条在');
      not(ids.includes(made[1].id), '最旧的未星标那条被清掉了');
    } finally {
      Record.LIMITS.records = original;
    }
  });

  await group('record 形状的规范化', async () => {
    const r = Record.normalizeRecord({ text: 'x', source: 'weird', durationSec: 999999, language: 'a'.repeat(50) });
    eq(r.source, 'mic', '不认识的 source 退回 mic');
    eq(r.durationSec, 3600, '时长被夹到上限');
    ok(r.language.length <= 12, '语言代码被截断');
    eq(Record.normalizeRecord({ text: '' }).offline, false, 'offline 默认 false');
    eq(Record.normalizeRecord({ text: '', offline: 1 }).offline, true, 'offline 认真值');
    eq(Record.titleFromText(''), '未命名转写', '没有正文时的标题');
    ok(Record.titleFromText('a'.repeat(100)).endsWith('…'), '太长的标题截断加省略号');
    eq(Record.normalizeId('../../etc/passwd').includes('..'), false, '非法 id 里的路径符号被清掉（不能拿它拼文件名）');
    ok(/^v_/.test(Record.normalizeId('../../etc/passwd')), '非法 id 换成 v_ 开头的新 id');
    eq(Record.normalizeId('v_good_1'), 'v_good_1', '合法 id 原样留着');
    ok(/^v_/.test(Record.normalizeId('')), '空 id 也会给一个新的');
  });

  await group('模型状态记忆（落盘那份）', async () => {
    const file = path.join(dir, 'model-status.json');
    const s1 = await Store.createModelStatusStore({ file });
    await s1.ready();
    eq(s1.get('whisper-1'), null, '一开始没有记录');
    await s1.set('whisper-1', { ok: true, message: '调通了', at: 123 });
    await new Promise((res) => setTimeout(res, 400));
    ok(fs.existsSync(file), '写盘了');

    const s2 = Store.createModelStatusStore({ file });
    await s2.ready();
    eq(s2.get('whisper-1').ok, true, '重启之后还记得');
    eq(s2.get('whisper-1').at, 123, '连时间戳都在');
  });

  await fsp.rm(dir, { recursive: true, force: true });
  report('store');
})();
