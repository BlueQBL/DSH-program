'use strict';

/**
 * 对话模型客户端（lib/chat.js）。
 *
 * 翻译和关键词都靠它，所以它出问题的表现是「这两个功能一起哑掉」。
 * 这里钉三件事：
 *   ① 选模型：列表里混着 whisper / tts / embedding 那些不是对话的东西，得排掉
 *   ② 抽风要重试：这台网关的连接会被掐（fetch failed），5xx 也常见
 *   ③ 有些模型「在列表里但没渠道」（503 无可用渠道）→ 换下一个，别让用户猜
 *
 * 用的是本地假服务器，不碰网络、不花钱。
 */

const http = require('node:http');

const { eq, ok, not, has, rejects, group, report } = require('./harness.js');
const Chat = require('../lib/chat.js');

/** 假网关：脚本化的响应队列，用完之后按 fallback 默认行为 */
function makeFake() {
  const calls = [];
  const handlers = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString('utf8');
    let parsed = {};
    try {
      parsed = JSON.parse(body || '{}');
    } catch {
      parsed = {};
    }
    calls.push({ url: req.url, model: parsed.model, body: parsed });

    const next = handlers.shift();
    if (next) return next(req, res, parsed);

    const text = JSON.stringify({
      id: 'fake',
      model: parsed.model,
      choices: [{ index: 0, message: { role: 'assistant', content: '好的' }, finish_reason: 'stop' }],
      usage: { total_tokens: 7 },
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(text);
  });
  return {
    calls,
    /** 让下一个请求按它回（返回 status + payload） */
    push(status, payload) {
      handlers.push((req, res) => {
        const text = JSON.stringify(payload);
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(text);
      });
    },
    /** 让下一个请求在 TCP 层断掉（真网关就这样掐过我们） */
    pushDrop() {
      handlers.push((req) => {
        // 注意必须是 socket：只调 req.destroy() 的话客户端会一直等，
        // 等到超时都拿不到结果（实测）。socket 断掉才会立刻 fetch failed。
        req.socket.destroy();
      });
    },
    listen: () =>
      new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port))),
    // 必须先把 keep-alive 的连接全踢掉：fetch 会留着连接不放，
    // 只调 server.close() 会一直等它们 —— 测试就卡死在这儿（踩过）
    close: () =>
      new Promise((resolve) => {
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

const key = 'hk-fake-chat-key-0001';

(async () => {
  await group('选模型：排掉不是对话的那些，按便宜好用的顺序', async () => {
    const listed = [
      'whisper-1',
      'gpt-4o-mini-transcribe',
      'tts-1',
      'tts-1-hd',
      'text-embedding-3-large',
      'text-moderation-latest',
      'gpt-image-1',
      'dall-e-3',
      'gpt-4o-mini',
      'gpt-4o',
      'gpt-4.1-mini',
      'claude-sonnet-4-5',
      'gemini-2.5-flash',
      'deepseek-v3.2',
    ];
    const picked = Chat.pickChatModels(listed, '');
    eq(picked[0], 'gpt-4o-mini', '第一选择是 gpt-4o-mini');
    ok(picked.length <= 6, `候选不超过 6 个（实际 ${picked.length}）`);
    for (const bad of ['whisper-1', 'tts-1', 'text-embedding-3-large', 'dall-e-3']) {
      not(picked.includes(bad), `${bad} 没被当成对话模型`);
    }
    not(Chat.isChatModel('whisper-1'), 'isChatModel 认得出 whisper 不是');
    ok(Chat.isChatModel('gpt-4o-mini'), 'isChatModel 认得出 gpt-4o-mini 是');
  });

  await group('选模型：AI_CHAT_MODEL 指定的排第一；列表空了也兜得住', async () => {
    const forced = Chat.pickChatModels(['gpt-4o-mini', 'gpt-4o'], 'claude-sonnet-4-5');
    eq(forced[0], 'claude-sonnet-4-5', '指定的排第一，哪怕它不在列表里');
    const empty = Chat.pickChatModels([], '');
    eq(empty[0], 'gpt-4o-mini', '列表空的时候回默认那个（实测能用的）');
    const junk = Chat.pickChatModels(['whisper-1', 'tts-1'], '');
    ok(junk.includes('gpt-4o-mini'), '列表里全是非对话模型时也要有兜底');
  });

  await group('哪些失败该换模型，哪些换了也没用', async () => {
    const err = (status, message) => Object.assign(new Error(message || ''), { status });
    ok(Chat.isModelProblem(err(503, '分组 DeepSeek 下模型 deepseek-v4.1 无可用渠道（distributor）')), '「无可用渠道」→ 换一个');
    ok(Chat.isModelProblem(err(404, '模型不存在')), '404 → 换一个');
    not(Chat.isModelProblem(err(401, 'Key 无效')), '401 Key 无效 → 换模型没用');
    not(Chat.isModelProblem(err(402, '余额不足')), '402 余额不足 → 换模型没用');
    not(Chat.isModelProblem(err(429, '太快了')), '429 限流 → 换模型没用');
    not(Chat.isModelProblem(err(500, '上游炸了')), '普通 500 → 是抽风，交给重试，不换模型');
  });

  await group('发一次请求：能解析出文字、用的模型、用量', async () => {
    const fake = makeFake();
    const port = await fake.listen();
    try {
      const out = await Chat.chat({
        apiKey: key,
        baseUrl: `http://127.0.0.1:${port}/v1`,
        model: 'gpt-4o-mini',
        messages: [
          { role: 'system', content: '你是翻译' },
          { role: 'user', content: '你好' },
        ],
        tries: 1,
      });
      eq(out.text, '好的', '拿到了文字');
      eq(out.model, 'gpt-4o-mini', '模型名');
      eq(out.usage.total_tokens, 7, '用量带回来了');
      eq(fake.calls[0].url, '/v1/chat/completions', '打的是 chat/completions');
      eq(fake.calls[0].model, 'gpt-4o-mini', '模型传过去了');
      eq(fake.calls[0].body.messages.length, 2, '消息传过去了');
    } finally {
      await fake.close();
    }
  });

  await group('绝不发 response_format（这个网关会回 400 要求消息里带 json 那个词）', async () => {
    const fake = makeFake();
    const port = await fake.listen();
    try {
      await Chat.chat({
        apiKey: key,
        baseUrl: `http://127.0.0.1:${port}/v1`,
        model: 'gpt-4o-mini',
        messages: [{ role: 'user', content: '提关键词' }],
        tries: 1,
      });
      not('response_format' in fake.calls[0].body, '请求体里没有 response_format');
      not('response_format' in fake.calls[0].body, '（这条是故意重复强调的：别哪天给加回去）');
    } finally {
      await fake.close();
    }
  });

  await group('5xx 要重试；4xx 不重试（重试也不会变好）', async () => {
    const fake = makeFake();
    const port = await fake.listen();
    try {
      const base = `http://127.0.0.1:${port}/v1`;
      // 先挂一次 500，再成功
      fake.push(500, { error: { message: 'upstream boom' } });
      const out = await Chat.chat({ apiKey: key, baseUrl: base, model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'x' }], tries: 2 });
      eq(out.text, '好的', '重试之后成了');
      eq(fake.calls.length, 2, '一共打了两次');

      // 400：一次就停
      fake.calls.length = 0;
      fake.push(400, { error: { message: '这是一句参数错误' } });
      await rejects(
        () => Chat.chat({ apiKey: key, baseUrl: base, model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'x' }], tries: 3 }),
        '400 直接失败'
      );
      eq(fake.calls.length, 1, '400 只打了一次（没有白白重试 3 遍）');
    } finally {
      await fake.close();
    }
  });

  await group('连接被掐（fetch failed）也要重试 —— 真网关就会这样掐', async () => {
    const fake = makeFake();
    const port = await fake.listen();
    try {
      fake.pushDrop();
      const out = await Chat.chat({
        apiKey: key,
        baseUrl: `http://127.0.0.1:${port}/v1`,
        model: 'gpt-4o-mini',
        messages: [{ role: 'user', content: 'x' }],
        tries: 2,
      });
      eq(out.text, '好的', '被掐一次之后重试成功');
      ok(fake.calls.length >= 2, `至少打了两次（实际 ${fake.calls.length}）`);
    } finally {
      await fake.close();
    }
  });

  await group('报错要说人话，而且不能把 Key 带出去', async () => {
    const fake = makeFake();
    const port = await fake.listen();
    try {
      const base = `http://127.0.0.1:${port}/v1`;
      fake.push(401, { error: { message: `Incorrect API key provided: ${key}` } });
      let message = '';
      try {
        await Chat.chat({ apiKey: key, baseUrl: base, model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'x' }], tries: 1 });
      } catch (err) {
        message = err.message;
      }
      has(message, 'Key 无效', '401 说成「Key 无效」');
      not(message.includes(key), `报错里没有把 Key 原样带出来：${message}`);

      fake.push(200, { choices: [{ message: { content: '' } }] });
      let empty = '';
      try {
        await Chat.chat({ apiKey: key, baseUrl: base, model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'x' }], tries: 1 });
      } catch (err) {
        empty = err.message;
      }
      has(empty, '没有内容', '回了空内容要说清是空的');

      fake.push(200, { nope: 1, other: 2 });
      let shape = '';
      try {
        await Chat.chat({ apiKey: key, baseUrl: base, model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'x' }], tries: 1 });
      } catch (err) {
        shape = err.message;
      }
      has(shape, 'nope', '认不出来的时候把返回的字段名说出来（别让人靠猜）');
    } finally {
      await fake.close();
    }
  });

  await group('没有内容 / 没有模型名就别发请求', async () => {
    await rejects(() => Chat.chat({ apiKey: key, baseUrl: 'http://127.0.0.1:1/v1', model: 'gpt-4o-mini', messages: [] }), '空消息不发');
    await rejects(() => Chat.chat({ apiKey: key, baseUrl: 'http://127.0.0.1:1/v1', model: '', messages: [{ role: 'user', content: 'x' }] }), '没模型名不发');
  });

  await group('这个模型没渠道就换下一个（用户不用自己去猜哪个能用）', async () => {
    const fake = makeFake();
    const port = await fake.listen();
    try {
      const base = `http://127.0.0.1:${port}/v1`;
      fake.push(503, { error: { message: '分组 DeepSeek 下模型 deepseek-v3.2 无可用渠道（distributor）' } });
      const out = await Chat.chatWithFallback({
        apiKey: key,
        baseUrl: base,
        candidates: ['deepseek-v3.2', 'gpt-4o-mini'],
        messages: [{ role: 'user', content: 'x' }],
        tries: 1,
      });
      eq(out.model, 'gpt-4o-mini', '换到了能用的那个');
      eq(out.tried, ['deepseek-v3.2', 'gpt-4o-mini'], '记下试过哪些（排查时有用）');
      eq(fake.calls.length, 2, '一共打了两次');
    } finally {
      await fake.close();
    }
  });

  await group('账号级失败不该去试第二个模型（那是白挨几次 401）', async () => {
    const fake = makeFake();
    const port = await fake.listen();
    try {
      fake.push(401, { error: { message: 'invalid api key' } });
      await rejects(
        () =>
          Chat.chatWithFallback({
            apiKey: key,
            baseUrl: `http://127.0.0.1:${port}/v1`,
            candidates: ['gpt-4o-mini', 'gpt-4o'],
            messages: [{ role: 'user', content: 'x' }],
            tries: 1,
          }),
        '401 直接失败'
      );
      eq(fake.calls.length, 1, '只打了第一个，没接着祸害第二个模型');
    } finally {
      await fake.close();
    }
  });

  report('chat');
})();
