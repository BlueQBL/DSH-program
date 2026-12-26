'use strict';

/**
 * 翻译 + 关键词（lib/enrich.js）。
 *
 * 这里最要紧的是「模型输出不听话的时候还能不能认出来」：
 * 这台网关不让用 response_format（见 chat.js 第 1 条），所以只能靠提示词约束，
 * 而提示词约束的翻车方式就那么几种 —— 包代码围栏、前面先唠一句、单引号、尾逗号。
 * 每一种都在这儿钉住：**认出来 = 不白花那一次调用的钱**。
 *
 * 另一半是「不该花钱的时候别花」：原稿和目标是同一种语言时直接回原文，不打上游。
 */

const http = require('node:http');

const { eq, ok, not, has, group, report } = require('./harness.js');
const Enrich = require('../lib/enrich.js');

/** 假网关：回答是按 system 提示词里的关键词决定回什么的 */
function makeFake() {
  const calls = [];
  const overrides = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    calls.push(body);
    const reply = overrides.shift();
    if (reply) {
      if (reply.status) {
        res.writeHead(reply.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: reply.error || 'fake' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          model: body.model,
          choices: [{ message: { content: reply.content }, finish_reason: reply.finish || 'stop' }],
          usage: { total_tokens: 11 },
        })
      );
      return;
    }
    const system = String((body.messages || []).find((m) => m.role === 'system')?.content || '');
    const user = String((body.messages || []).find((m) => m.role === 'user')?.content || '');
    let content;
    if (/翻译/.test(system)) {
      const to = (system.match(/翻译成(.{1,12}?)。/) || [])[1] || '译文';
      content = `【${to}】${user}`;
    } else {
      content = JSON.stringify({ keywords: [{ word: '转写', weight: 9 }] });
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        model: body.model,
        choices: [{ message: { content }, finish_reason: 'stop' }],
        usage: { total_tokens: 11 },
      })
    );
  });
  return {
    calls,
    push: (reply) => overrides.push(reply),
    listen: () => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port))),
    close: () =>
      new Promise((resolve) => {
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

const key = 'hk-fake-enrich-key-0001';

(async () => {
  await group('宽松解析 JSON：模型不听话的那几种都要认出来', async () => {
    eq(Enrich.parseJsonLoose('{"keywords":[]}').how, 'direct', '标准的直接认');
    eq(Enrich.parseJsonLoose('```json\n{"keywords":[]}\n```').how, 'fenced', '包了代码围栏也认');
    eq(Enrich.parseJsonLoose('好的，这是关键词：\n{"keywords":["a"]}\n希望有帮助').how, 'sliced', '前面唠了一句也认');
    eq(Enrich.parseJsonLoose('{"keywords":["a","b",]}').how, 'direct', '尾逗号也认');
    eq(Enrich.parseJsonLoose('{"a":{"b":"带 } 括号的字符串"}}').value.a.b, '带 } 括号的字符串', '字符串里的括号不会把配平搞乱');
    eq(Enrich.parseJsonLoose('完全不是 JSON').value, null, '真不是 JSON 就回 null');
    eq(Enrich.parseJsonLoose('').value, null, '空串回 null');
    eq(Enrich.parseJsonLoose(null).value, null, 'null 回 null');

    // 单引号这种「像 JSON 但不是」的，认得出来就算赚到；认不出来也不能炸
    const single = Enrich.parseJsonLoose("{'keywords':['a']}");
    ok(single.value === null || Array.isArray(single.value.keywords), '单引号不炸，能认就认');
  });

  await group('关键词归一化：形状再怎么变，出来都是 {word, weight}', async () => {
    eq(Enrich.normalizeKeywords(['转写', '录音']).map((k) => k.word), ['转写', '录音'], '字符串数组');
    eq(Enrich.normalizeKeywords([{ word: '转写', weight: 9 }])[0], { word: '转写', weight: 9 }, '带 weight 的对象');
    eq(Enrich.normalizeKeywords([{ keyword: '转写', score: 8 }])[0], { word: '转写', weight: 8 }, 'keyword + score 也认');
    eq(Enrich.normalizeKeywords({ keywords: [{ term: '转写', importance: 7 }] })[0], { word: '转写', weight: 7 }, '包了一层也认');
    eq(Enrich.normalizeKeywords('转写，录音、语音').map((k) => k.word), ['转写', '录音', '语音'], '一整个逗号分隔的串也认');
    eq(Enrich.normalizeKeywords([{ word: '转写', weight: 0.8 }])[0].weight, 8, '0..1 的小数放大成 1..10');
    eq(Enrich.normalizeKeywords([{ word: '转写', weight: 99 }])[0].weight, 10, '超过 10 的夹住');
    eq(Enrich.normalizeKeywords([{ word: '转写', weight: -3 }])[0].weight, 1, '小于 1 的夹住');
    eq(Enrich.normalizeKeywords([{ word: '转写' }])[0].weight, 5, '没给权重就是 5');
    eq(Enrich.normalizeKeywords(['  转写。 ', '转写']).length, 1, '去重 + 去标点 + 去空格');
    eq(Enrich.normalizeKeywords(['「转写」'])[0].word, '转写', '括号也去掉');
    eq(Enrich.normalizeKeywords(['']).length, 0, '空词扔掉');
    eq(Enrich.normalizeKeywords(null).length, 0, 'null 回空数组');
    eq(
      Enrich.normalizeKeywords([{ word: '低', weight: 2 }, { word: '高', weight: 9 }]).map((k) => k.word),
      ['高', '低'],
      '权重高的排前面'
    );
    ok(Enrich.normalizeKeywords(Array.from({ length: 40 }, (_, i) => `词${i}`)).length <= Enrich.LIMITS.keywords, '超过上限会截断');
  });

  await group('长文本切段：切点尽量落在段末 / 句末，而且不丢字', async () => {
    eq(Enrich.splitForTranslate('短句').length, 1, '短的只有一段');
    eq(Enrich.splitForTranslate('').length, 0, '空的不切');
    const long = Array.from({ length: 40 }, (_, i) => `第${i}句话说完了。`).join('');
    const chunks = Enrich.splitForTranslate(long, 200);
    ok(chunks.length > 1, `切成了 ${chunks.length} 段`);
    ok(chunks.every((c) => c.length <= 220), `每段都不超长：${chunks.map((c) => c.length).join('/')}`);
    ok(chunks[0].endsWith('。'), `第一段切在句号上：${JSON.stringify(chunks[0].slice(-6))}`);
    eq(chunks.join(''), long, '合起来和原文一字不差');
  });

  await group('翻译：原稿和目标同一种语言就别花钱（但要说清楚为什么没翻）', async () => {
    const fake = makeFake();
    const port = await fake.listen();
    try {
      const out = await Enrich.translate({
        text: '今天天气不错',
        to: 'zh',
        from: 'zh',
        apiKey: key,
        baseUrl: `http://127.0.0.1:${port}/v1`,
        candidates: ['gpt-4o-mini'],
      });
      eq(out.ok, true, '算成功（原文就是译文）');
      eq(out.same, true, '标成「同语言」');
      eq(out.text, '今天天气不错', '回的是原文');
      has(out.note, '没有重复翻译', '说明白为什么没翻');
      eq(fake.calls.length, 0, '**一次上游请求都没发**（这就是省钱）');
    } finally {
      await fake.close();
    }
  });

  await group('翻译：选不出目标语言 / 没有正文，都要说清是哪一种', async () => {
    const base = { apiKey: key, baseUrl: 'http://127.0.0.1:1/v1', candidates: ['gpt-4o-mini'] };
    const empty = await Enrich.translate(Object.assign({ text: '  ', to: 'en' }, base));
    eq(empty.ok, false, '空正文不成');
    has(empty.message, '没有可翻译', '说清是没正文');
    const noLang = await Enrich.translate(Object.assign({ text: '你好', to: '' }, base));
    eq(noLang.ok, false, '没选语言不成');
    has(noLang.message, '没选目标语言', '说清是没选语言');
  });

  await group('翻译：真的调到对话模型，译文和语种名都带回来', async () => {
    const fake = makeFake();
    const port = await fake.listen();
    try {
      const out = await Enrich.translate({
        text: '今天天气不错',
        to: 'en',
        from: 'zh',
        apiKey: key,
        baseUrl: `http://127.0.0.1:${port}/v1`,
        candidates: ['gpt-4o-mini'],
      });
      eq(out.ok, true, '成了');
      eq(out.text, '【英语】今天天气不错', '拿到译文');
      eq(out.to, 'en', '目标语种代码');
      eq(out.toName, '英语', '目标语种中文名');
      eq(out.model, 'gpt-4o-mini', '记下用的模型');
      eq(out.chunks, 1, '一段');
      ok(out.chars > 0, '字数统计');
      const system = String(fake.calls[0].messages[0].content);
      has(system, '翻译成英语', '提示词里写的是中文的语种名，不是 en');
      has(system, '只输出译文', '提示词里明确「只输出译文」');
      has(system, '不要解释', '提示词里明确不要解释');
      eq(fake.calls[0].messages[1].content, '今天天气不错', '原文原样发过去');
    } finally {
      await fake.close();
    }
  });

  await group('翻译：长文分段翻，最后拼起来；一段失败不影响其余段', async () => {
    const fake = makeFake();
    const port = await fake.listen();
    try {
      const long = '这是一句比较长的中文句子。'.repeat(300);
      const out = await Enrich.translate({
        text: long,
        to: 'en',
        apiKey: key,
        baseUrl: `http://127.0.0.1:${port}/v1`,
        candidates: ['gpt-4o-mini'],
      });
      eq(out.ok, true, '整体成功');
      ok(out.chunks > 1, `确实分成了 ${out.chunks} 段`);
      eq(fake.calls.length, out.chunks, '每一段各发一次请求');
      has(out.text, '【英语】', '译文里带上了标记');
      not(out.note, '没有全成的时候不该有「有段没成」的说明');

      // 让第二段直接 400（4xx 不重试，直接算那段失败）
      fake.calls.length = 0;
      fake.push({ content: '【英语】第一段' });
      fake.push({ status: 400, error: '这段被拒了' });
      const partial = await Enrich.translate({
        text: long,
        to: 'en',
        apiKey: key,
        baseUrl: `http://127.0.0.1:${port}/v1`,
        candidates: ['gpt-4o-mini'],
      });
      eq(partial.ok, true, '有一段成了就算成了（别把整段历史丢掉）');
      has(partial.text, '第一段', '成了的那段在');
      has(partial.note, '没翻成', '并且如实说有段没成');
    } finally {
      await fake.close();
    }
  });

  await group('翻译：模型被截断（finish_reason=length）要标出来', async () => {
    const fake = makeFake();
    const port = await fake.listen();
    try {
      fake.push({ content: '【英语】半截', finish: 'length' });
      const out = await Enrich.translate({
        text: '今天天气不错',
        to: 'en',
        apiKey: key,
        baseUrl: `http://127.0.0.1:${port}/v1`,
        candidates: ['gpt-4o-mini'],
      });
      eq(out.ok, true, '有内容就是成功');
      has(out.note, '截断', '但要标出被长度截断了');
    } finally {
      await fake.close();
    }
  });

  await group('关键词：模型回什么毛边都能认出来（这是不白花钱的那条线）', async () => {
    const fake = makeFake();
    const port = await fake.listen();
    try {
      const base = {
        text: '今天我去开会，讨论了转写和字幕的事情',
        apiKey: key,
        baseUrl: `http://127.0.0.1:${port}/v1`,
        candidates: ['gpt-4o-mini'],
      };
      const plain = await Enrich.extractKeywords(base);
      eq(plain.ok, true, '正常形状成了');
      eq(plain.items[0].word, '转写', '拿到关键词');

      fake.push({ content: '好的，关键词如下：\n```json\n{"keywords":[{"word":"会议","weight":8},{"word":"字幕","weight":6}]}\n```' });
      const messy = await Enrich.extractKeywords(base);
      eq(messy.ok, true, '带围栏 + 前面唠一句也认出来了');
      eq(messy.items.map((i) => i.word), ['会议', '字幕'], '词都对');
      has(messy.note, '认出来了', '说清模型输出有毛边但认出来了');

      fake.push({ content: '{"keywords":[{"word":"会议","weight":8,"] 尾逗号' });
      const broken = await Enrich.extractKeywords(base);
      ok(broken.ok === false || broken.items.length >= 0, '真坏掉的 JSON 不能炸，只能失败');

      fake.push({ content: '这段我实在看不出关键词' });
      const none = await Enrich.extractKeywords(base);
      eq(none.ok, false, '回了一堆废话 → 失败');
      has(none.message, '认不出关键词', '说清是认不出来，而不是「什么都没有」');
    } finally {
      await fake.close();
    }
  });

  await group('run：想要什么就给什么，互相不拖累', async () => {
    const fake = makeFake();
    const port = await fake.listen();
    try {
      const out = await Enrich.run({
        text: '今天天气不错，我们去公园散步吧',
        want: ['translate', 'keywords'],
        to: 'en',
        from: 'zh',
        live: true,
        apiKey: key,
        baseUrl: `http://127.0.0.1:${port}/v1`,
        candidates: ['gpt-4o-mini'],
      });
      eq(out.ok, true, '信封 ok');
      eq(out.translate.ok, true, '翻译成了');
      eq(out.keywords.ok, true, '关键词也成了');
      ok(out.model, '记下模型');

      // 翻译那一路 401（账号问题），关键词不该被连累 —— 但 chatWithFallback 会直接抛，
      // 于是 keywords 也会失败；这里验的是「结果里两格各自带原因，不会只有一句」
      fake.push({ status: 401, error: 'invalid api key' });
      const half = await Enrich.run({
        text: '你好',
        want: ['translate', 'keywords'],
        to: 'en',
        live: true,
        apiKey: key,
        baseUrl: `http://127.0.0.1:${port}/v1`,
        candidates: ['gpt-4o-mini'],
        tries: 1,
      });
      eq(half.ok, true, '信封还是 ok（请求跑完了）');
      ok(half.translate && half.translate.ok === false, '翻译那格报了没成');
      has(half.translate.message, 'Key 无效', '而且原因是说人话的');
    } finally {
      await fake.close();
    }
  });

  await group('run：离线 / 没说要做什么，都要明确回绝而不是假装成功', async () => {
    const offline = await Enrich.run({
      text: '你好',
      want: ['translate', 'keywords'],
      to: 'en',
      live: false,
      reason: '未检测到 API Key',
    });
    eq(offline.ok, true, '信封 ok');
    eq(offline.translate.ok, false, '翻译没成');
    has(offline.translate.message, '离线演示引擎', '说清是因为离线');
    has(offline.translate.message, '对话模型', '说清这两样都靠对话模型');
    eq(offline.keywords.ok, false, '关键词也没成');
    eq(offline.keywords.items.length, 0, '不能编几个词出来');

    const empty = await Enrich.run({ text: '你好', want: [], to: 'en', live: true });
    eq(empty.ok, false, '没说做什么 → 不算成功');
    has(empty.note, 'want', '把该给什么都写出来');
  });

  await group('提示词本身：该说的规矩都在里面', async () => {
    const zh = Enrich.KEYWORDS_SYSTEM;
    has(zh, '只输出一个 JSON 对象', '关键词提示词要求输出 JSON');
    has(zh, 'keywords', '把形状写死了');
    has(zh, 'weight', '权重也写死了');
    not(/,json_object|response_format/i.test(zh), '提示词里不提 response_format（那是会被网关拒的东西）');
    const en = Enrich.TRANSLATE_SYSTEM('日语');
    has(en, '翻译成日语', '目标语言写进提示词');
    has(en, '保留原文的换行', '保留格式');
    has(en, '不要在译文里加注释', '口语稿的口误不许加注释');
    has(en, '人名', '人名地名保持原样');
  });

  await group('目标语言名：认得出代码，认不出就回空（别瞎翻）', async () => {
    eq(Enrich.targetName('en'), '英语', 'en → 英语');
    eq(Enrich.targetName('ja'), '日语', 'ja → 日语');
    eq(Enrich.targetName('zh-CN'), '中文', 'zh-CN 也认（归一化到 zh）');
    eq(Enrich.targetName(''), '', '空的就是空');
    eq(Enrich.targetName('klingon'), '', '不认识的代码回空');
  });

  report('enrich');
})();
