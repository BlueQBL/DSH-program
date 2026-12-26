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

  await group('转写之后长出来的那几样：形状再怎么乱都要存得进去', async () => {
    // 分句
    const segs = Record.normalizeSegments([
      { start: 0, end: 1.23456789, text: ' 第一段 ' },
      { start: 1, end: 1, text: '零长度' },
      { start: 2, end: 3, text: '   ' },
      { start: 3, end: 4, text: '第二段' },
    ]);
    eq(segs.length, 2, '零长度和空文本的扔掉');
    eq(segs[0].text, '第一段', '文字去掉了首尾空格');
    eq(segs[0].end, 1.235, '时间保留三位小数（别再存一长串浮点）');
    eq(Record.normalizeSegments(null).length, 0, 'null 回空数组');
    eq(Record.normalizeSegments([{ start: 'x', end: 'y', text: 'z' }]).length, 0, '时间不是数字就扔掉');

    // 译文
    const tr = Record.normalizeTranslation({ text: 'hello', to: 'en', toName: '英语', sourceChars: 5 });
    eq(tr.to, 'en', '语种代码存住了');
    eq(tr.toName, '英语', '语种名存住了');
    eq(tr.sourceChars, 5, '记下译文对的是多少字的稿子');
    ok(tr.at, '自动补了时间');
    eq(Record.normalizeTranslation({ text: '', to: 'en' }), null, '空译文当没有');
    eq(Record.normalizeTranslation({ text: 'hi', to: '' }), null, '没有目标语种的译文当没有');
    eq(Record.normalizeTranslation('乱传的'), null, '不是对象就当没有');

    // 关键词
    const kw = Record.normalizeKeywords([
      { word: '转写', weight: 9 },
      { word: '转写', weight: 3 },
      { word: '录音', weight: 99 },
      { word: '', weight: 5 },
      '字符串也认',
    ]);
    eq(kw.length, 3, '去重 + 扔掉空词');
    eq(kw[0], { word: '转写', weight: 9 }, '第一个保留（后面的重复项扔了）');
    eq(kw[1].weight, 10, '权重夹到 10');
    eq(kw[2].word, '字符串也认', '字符串形式也收');
    eq(Record.normalizeKeywords(undefined).length, 0, 'undefined 回空数组');

    // 说话人
    const sp = Record.normalizeSpeakers({
      speakers: [{ id: 'S1', label: '说话人 1', f0: 118.44, seconds: 3.26, chars: 12 }],
      turns: [{ speaker: 'S1', start: 0, end: 1.5, text: '喂' }, { speaker: 'S2', text: '' }],
      confidence: '乱写的',
      note: '按音高推的',
    });
    eq(sp.speakers.length, 1, '一个说话人');
    eq(sp.speakers[0].f0, 118.4, '音高留一位小数');
    eq(sp.turns.length, 1, '空对白扔掉');
    eq(sp.guessed, true, '**存进留档时一定标着 guessed**（推定就是推定）');
    eq(sp.confidence, 'weak', '认得的 confidence 只有三档，别的退回 weak');
    eq(Record.normalizeSpeakers({ speakers: [] }), null, '没有说话人当没有');
    eq(Record.normalizeSpeakers(null), null, 'null 当没有');

    // 说话人名字
    const names = Record.normalizeSpeakerNames({ S1: '张工', S2: '  李工 ', bad: 'x', S3: '' });
    eq(names.S1, '张工', '名字存住了');
    eq(names.S2, '李工', '首尾空格去掉');
    eq(names.S4, undefined, '不在 S1..S9 这种形状里的键不收');
    eq(names.bad, undefined, '乱键名不收');
    eq(names.S3, undefined, '空名字不收');
    eq(Object.keys(Record.normalizeSpeakerNames(null)).length, 0, 'null 回空对象');
  });

  await group('这几样存进去之后：改一个字不能把它们冲掉', async () => {
    const store = Store.createStore({ dir: path.join(dir, 'sub'), audioDir: path.join(dir, 'sub-audio') });
    const made = await store.create({
      text: '一条带分析的稿子',
      segments: [{ start: 0, end: 1, text: '第一段' }],
      translation: { text: 'a draft with analysis', to: 'en', toName: '英语', sourceChars: 9 },
      keywords: [{ word: '分析', weight: 8 }],
      speakers: { speakers: [{ id: 'S1', f0: 120 }], turns: [{ speaker: 'S1', start: 0, end: 1, text: '第一段' }], confidence: 'good' },
      speakerNames: { S1: '张工' },
    });
    eq(made.segments.length, 1, '分句存住了');
    eq(made.translation.text, 'a draft with analysis', '译文存住了');
    eq(made.keywords[0].word, '分析', '关键词存住了');
    eq(made.speakers.speakers.length, 1, '说话人存住了');
    eq(made.speakerNames.S1, '张工', '说话人名字存住了');

    // 只改正文（页面上的自动保存就是这么发的）
    const edited = await store.update(made.id, { text: '改了正文' });
    eq(edited.text, '改了正文', '正文改了');
    ok(edited.translation, '**译文没被冲掉**');
    eq(edited.keywords.length, 1, '关键词没被冲掉');
    eq(edited.segments.length, 1, '分句没被冲掉');
    eq(edited.speakerNames.S1, '张工', '说话人名字没被冲掉');

    // 只改说话人名字（三条并发写路径里的另一条）
    const renamed = await store.update(made.id, { speakerNames: { S1: '李工' } });
    eq(renamed.speakerNames.S1, '李工', '名字改了');
    eq(renamed.text, '改了正文', '正文没被冲掉');

    // 摘要里只给「有没有」和「几个」，不给全文。
    // 注意要在这里取：下面那步会把 translation 清成 null，而 store.update 是**就地改**
    // 同一个对象 —— 拿早先那个引用去总结，看到的是改完之后的状态。
    const summary = Record.summarize(renamed);
    eq(summary.segments, 1, '摘要里带分句条数');
    eq(summary.keywords[0], '分析', '摘要里带关键词（前几个）');
    eq(summary.translation.to, 'en', '摘要里带译文目标语种');
    eq(summary.speakerCount, 1, '摘要里带说话人数');
    ok(summary.excerpt.length < 200, '摘要不带正文全文');

    // 给 null 就是清掉
    const dropped = await store.update(made.id, { translation: null });
    eq(dropped.translation, null, '译文能清掉');
    ok(dropped.keywords.length === 1, '清译文不影响关键词');
  });

  await group('导出：译文 / 关键词 / 对白都要跟着出去', async () => {
    const rows = [
      Record.normalizeRecord({
        text: '正文在这里',
        translation: { text: 'the translation', to: 'en', toName: '英语' },
        keywords: [{ word: '关键词甲', weight: 8 }, { word: '关键词乙', weight: 5 }],
        speakers: {
          speakers: [{ id: 'S1', f0: 120 }, { id: 'S2', f0: 220 }],
          turns: [
            { speaker: 'S1', start: 0, end: 1, text: '我先说' },
            { speaker: 'S2', start: 1, end: 2, text: '我再说' },
          ],
          confidence: 'good',
        },
        speakerNames: { S1: '张工' },
      }),
    ];
    const md = Record.exportBundle(rows, 'md').body;
    has(md, 'the translation', 'markdown 里带译文');
    has(md, '关键词甲', 'markdown 里带关键词');
    has(md, '张工：我先说', 'markdown 里的对白用的是改过的名字');
    has(md, '推定', '并且标着「推定」');
    const txt = Record.exportBundle(rows, 'txt').body;
    has(txt, 'the translation', '纯文本里也带译文');
    has(txt, '关键词甲', '纯文本里也带关键词');
    const json = JSON.parse(Record.exportBundle(rows, 'json').body);
    eq(json[0].translation.to, 'en', 'json 导出是最全的（整条记录都在）');
  });

  await group('按主人分桶：scope() 是唯一的入口，跨桶拿不到东西', async () => {
    const store = Store.createStore({ dir: path.join(dir, 'own'), audioDir: path.join(dir, 'own-audio') });
    // 「主人」由调用方给，**客户端带来的 owner 字段一律不听**
    const a = await store.scope('u_alice').create({ text: 'alice 的稿子', owner: 'u_bob' });
    eq(a.owner, 'u_alice', '主人以调用方给的为准（请求体里那个不看）');
    await store.scope('u_bob').create({ text: 'bob 的稿子' });
    await store.scope('local').create({ text: '没登录时录的' });

    // 各看各的
    eq((await store.scope('u_alice').list()).total, 1, 'alice 只看得到自己的 1 条');
    eq((await store.scope('u_bob').list()).total, 1, 'bob 只看得到自己的 1 条');
    eq((await store.scope('local').list()).total, 1, '本地那一桶也是 1 条');
    eq((await store.scope('u_alice').list()).items[0].title, 'alice 的稿子', '看到的是自己的那条');
    eq((await store.list()).total, 3, '根上的 list 看的是**所有桶**（只给测试 / 巡检用）');
    eq(await store.scope('u_carol').count(), 0, '没录过的人看到 0 条（不是报错）');

    // 拿别人的 id 直接问：一律取不到
    eq(await store.scope('u_bob').get(a.id), null, '**别人的 id 取不到**');
    eq(await store.scope('u_bob').update(a.id, { text: '篡改' }), null, '改不了别人的');
    eq(await store.scope('u_bob').remove(a.id), false, '删不了别人的');
    eq(await store.scope('u_bob').removeAudio(a.id), null, '删不了别人的录音');
    eq(await store.scope('u_bob').audioPath(a.id), '', '拿不到别人的录音路径');
    eq((await store.scope('u_alice').get(a.id)).text, 'alice 的稿子', '经过上面那一串，alice 那条一点没动');

    // 导出也跟着分桶
    has((await store.scope('u_alice').exportAll('md')).body, 'alice 的稿子', 'alice 的导出里有自己的');
    not((await store.scope('u_alice').exportAll('md')).body.includes('bob'), '**导不出别人的**');

    // 清空只清自己那一桶
    eq(await store.scope('u_bob').clear(), 1, 'bob 清掉自己那 1 条');
    eq(await store.scope('u_alice').count(), 1, 'alice 的还在');
    eq(await store.scope('local').count(), 1, '本地那桶也还在');
  });

  await group('录的音频也跟着分桶：清空自己那桶不许动别人的录音', async () => {
    const store = Store.createStore({ dir: path.join(dir, 'own2'), audioDir: path.join(dir, 'own2-audio') });
    const wav = Buffer.from('RIFF....WAVEfake-audio-bytes');
    const mine = await store.scope('u_alice').create({ text: 'alice 带录音', durationSec: 2 });
    const saved = await store.saveAudio(mine.id, wav, 'wav');
    await store.scope('u_alice').update(mine.id, {});
    // 直接把 audio 挂上去（正常是服务器建记录前就存好音频）
    const full = await store.scope('u_alice').get(mine.id);
    full.audio = { file: saved.file, bytes: saved.bytes, mime: 'audio/wav', format: 'wav' };
    await store.update(mine.id, {});
    await store.scope('u_bob').create({ text: 'bob 的稿子' });

    ok(await store.scope('u_alice').audioPath(mine.id), 'alice 取得到自己的录音路径');
    eq(await store.scope('u_bob').clear(), 1, 'bob 清空自己那桶');
    // 关键：清空会扫一遍「没挂在任何记录上的音频」—— 但 alice 那份还挂在她的记录上，**不许删**
    ok(await store.scope('u_alice').audioPath(mine.id), '**alice 的录音文件还在**（bob 清空没把它扫走）');
    eq(await store.scope('u_alice').clear(), 1, 'alice 再清自己那桶');
    eq(await store.scope('u_alice').audioPath(mine.id), '', '自己的清完之后录音也该没了');
  });

  await group('条数上限按主人各算各的（一个人存满不该挤掉别人的）', async () => {
    const store = Store.createStore({ dir: path.join(dir, 'own3'), audioDir: path.join(dir, 'own3-audio') });
    const real = Record.LIMITS.records;
    eq(real, 400, '上限是 400（README 里写的就是这个数）');
    try {
      // 不真存 400 条（太慢）：把上限临时调成 3，把「裁剪」这件事真触发一次。
      // trim 是每次 create 之后跑的，所以这条测试验的是**真路径**，不是「按桶计数」这种表面现象。
      Record.LIMITS.records = 3;
      // 时间戳自己给：机器快的时候这四条会落在同一毫秒里，
      // 「谁是最旧的」就只能靠时序猜 —— 这一条测的应该是裁剪规矩，不该是一场和时钟的赛跑。
      const when = (n) => `2020-01-0${n}T00:00:00.000Z`;
      await store.scope('local').create({ text: '本地一', createdAt: when(1) });
      await store.scope('local').create({ text: '本地二', createdAt: when(2) });
      for (const i of [1, 2, 3, 4]) await store.scope('u_alice').create({ text: `alice-${i}`, createdAt: when(i) });

      eq(await store.scope('u_alice').count(), 3, 'alice 被裁到上限 3 条');
      eq(await store.scope('local').count(), 2, '**本地那 2 条一条都没动**（被挤掉的只有 alice 自己的）');
      const aliceTitles = (await store.scope('u_alice').list()).items.map((i) => i.title);
      not(aliceTitles.includes('alice-1'), `最旧的那条被清掉了（现在剩：${aliceTitles.join(' / ')}）`);
      ok(aliceTitles.includes('alice-4'), '最新的那条还在');

      // 星标的一律留住
      const starred = await store.scope('u_alice').create({ text: 'alice-starred', createdAt: when(5) });
      await store.scope('u_alice').update(starred.id, { starred: true });
      await store.scope('u_alice').create({ text: 'alice-6', createdAt: when(6) });
      ok((await store.scope('u_alice').get(starred.id)), '星标的那条没被裁掉');
    } finally {
      Record.LIMITS.records = real;
    }
    eq(Record.LIMITS.records, 400, '上限还原了（别把别人的测试带歪）');
  });

  await group('同一毫秒里存下来的两条：排序要幂等（不然裁剪会删错人）', async () => {
    // 这个坑是测试自己撞出来的：机器快的时候连着存四条会落在同一毫秒，
    // 「谁是最旧的」于是变成看排序的实现细节 —— 而 trim 正是拿排完的尾巴当最旧的删。
    // 判据改成 id（自带时间戳）之后，同一个集合怎么排都是同一个结果。
    const same = '2020-03-03T00:00:00.000Z';
    const older = { id: 'v_k0001_zzzz', updatedAt: same, text: '甲' };
    const newer = { id: 'v_k0001_aaaa', updatedAt: same, text: '乙' };
    const once = Record.sortByUpdated([older, newer]).map((r) => r.id);
    const flipped = Record.sortByUpdated([newer, older]).map((r) => r.id);
    eq(once, flipped, '进来的顺序不该影响结果');
    eq(
      Record.sortByUpdated(Record.sortByUpdated([older, newer])).map((r) => r.id),
      once,
      '排两遍还是同一个顺序（幂等）'
    );
    // 时间戳不同的时候，判据仍然是时间（id 只在打平时才轮得上）
    const olderDay = { id: 'v_k0000_zzzz', updatedAt: '2020-03-02T00:00:00.000Z', text: '丙' };
    eq(
      Record.sortByUpdated([olderDay, older, newer]).map((r) => r.text),
      ['甲', '乙', '丙'],
      'updatedAt 是第一判据：新的在前'
    );
  });

  await group('owners()：每个主人各有多少条（只给巡检和命令行，不挂接口）', async () => {
    const store = Store.createStore({ dir: path.join(dir, 'own3b'), audioDir: path.join(dir, 'own3b-audio') });
    await store.scope('local').create({ text: '本地一' });
    await store.scope('u_alice').create({ text: 'alice 一' });
    await store.scope('u_alice').create({ text: 'alice 二' });
    const owners = await store.owners();
    eq(owners.local, 1, 'local 有 1 条');
    eq(owners.u_alice, 2, 'alice 有 2 条');
    eq(Object.keys(owners).length, 2, '没有多余的空桶');
  });

  await group('把本地留档认领过来（登录之后那句「本地还有 N 条」）', async () => {
    const store = Store.createStore({ dir: path.join(dir, 'own4'), audioDir: path.join(dir, 'own4-audio') });
    await store.scope('local').create({ text: '本地一' });
    await store.scope('local').create({ text: '本地二' });
    await store.scope('u_alice').create({ text: 'alice 自己的' });

    eq(await store.scope('u_alice').claimLocal(), 2, '认领了 2 条');
    eq(await store.scope('u_alice').count(), 3, 'alice 现在有 3 条（自己的 + 认领的）');
    eq(await store.scope('local').count(), 0, '本地桶空了');
    eq(await store.scope('u_bob').count(), 0, '**bob 什么都没多**（认领不是「谁都能拿」）');

    // 没登录的时候认领等于原地打转
    eq(await store.scope('local').claimLocal(), 0, 'owner 是 local 时认领回 0');
    // 已经认领过再来一次
    eq(await store.scope('u_alice').claimLocal(), 0, '本地已经空了，再认领也是 0');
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
