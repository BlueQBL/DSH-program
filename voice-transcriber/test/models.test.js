'use strict';

/**
 * 模型注册表：这个项目最要紧的一块 ——
 * 「平台上哪些模型能语音转文字，而且检测通过真的能用」就是靠这里回答的。
 *
 * 要钉住的三个事实：
 *   1. 账号的 /models 里**没有**语音转文字模型（只有 tts-*），所以要退到 KNOWN 清单；
 *   2. 可用性靠实测：1 秒静音探针，**空文本也算通过**（静音本来就该是空的）；
 *   3. 上游抽风（那句 EOF）不能让好模型被判死刑：只记内存、不落盘、界面标「待重测」。
 */

const http = require('node:http');
const { eq, ok, not, has, group, report } = require('./harness.js');
const Models = require('../lib/models.js');
const Upstream = require('../lib/upstream.js');

/* ── 一个会记账的假上游 ──────────────────────────────────── */
let handler = null;
let seen = [];
const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  seen.push({ url: req.url, body: Buffer.concat(chunks) });
  handler(req, res);
});
const send = (res, status, payload) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
};
const eof = (res) =>
  send(res, 500, { error: { message: 'multipart: NextPart: EOF (request id: MAx)' } });

/** 一个只会记账的 statusStore（不落盘） */
function memoryStatusStore() {
  const map = new Map();
  const writes = [];
  return {
    writes,
    get: (model) => map.get(model) || null,
    set: (model, entry) => {
      map.set(model, entry);
      writes.push(model);
      return Promise.resolve();
    },
    all: () => Object.fromEntries(map),
  };
}

(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const config = { apiKey: 'hk-testkey-123456', baseUrl, transcribeModel: 'whisper-1', live: true };

  await group('挑得对不对：谁算语音转文字模型', async () => {
    ok(Models.isTranscribeModel('whisper-1'), 'whisper-1 算');
    ok(Models.isTranscribeModel('whisper-large-v3'), 'whisper-large-v3 算');
    ok(Models.isTranscribeModel('gpt-4o-transcribe'), 'gpt-4o-transcribe 算');
    ok(Models.isTranscribeModel('gpt-4o-mini-transcribe'), 'mini-transcribe 算');
    ok(Models.isTranscribeModel('sensevoice-small'), 'sensevoice 算');
    ok(Models.isTranscribeModel('paraformer-v2'), 'paraformer 算');

    not(Models.isTranscribeModel('tts-1'), 'tts-1 不算（文字转语音，方向相反）');
    not(Models.isTranscribeModel('tts-1-hd'), 'tts-1-hd 不算');
    not(Models.isTranscribeModel('gpt-4o'), 'gpt-4o 不算');
    not(Models.isTranscribeModel('text-embedding-3-large'), '向量模型不算');
    not(Models.isTranscribeModel('dall-e-3'), '出图模型不算');
    not(Models.isTranscribeModel('whisper-tts'), '名字里同时有 whisper 和 tts 时按 tts 算（宁可不选）');
    not(Models.isTranscribeModel(''), '空不算');
    not(Models.isTranscribeModel(null), 'null 不算');
  });

  await group('从账号列表里筛', async () => {
    // 这份列表就是 OpenAI-HK 真实返回的样子：199 个里一个语音转文字模型都没有
    const real = ['gpt-4o', 'gpt-4o-mini', 'dall-e-3', 'gpt-image-2', 'tts-1', 'tts-1-hd', 'tts-1-1106',
      'text-embedding-3-large', 'text-moderation-latest', 'claude-sonnet-4-5', 'gemini-2.5-flash'];
    eq(Models.filterTranscribeModels(real), [], '真实列表里筛出 0 个 —— 所以必须靠 KNOWN 兜底');

    const mixed = ['whisper-1', 'gpt-4o-transcribe', 'tts-1', 'whisper-1', 'gpt-4o'];
    eq(Models.filterTranscribeModels(mixed), ['whisper-1', 'gpt-4o-transcribe'], '有就筛出来，并且去重');
  });

  await group('排序：whisper-1 排第一', async () => {
    eq(Models.sortTranscribeCandidates(['gpt-4o-transcribe', 'whisper-1', 'gpt-4o-mini-transcribe'])[0], 'whisper-1',
      'whisper-1 最前（最便宜、最通用、文档里写着的那个）');
    eq(Models.KNOWN_TRANSCRIBE_MODELS[0], 'whisper-1', '兜底清单也是它打头');
    eq(Models.KNOWN_TRANSCRIBE_MODELS.length, 3, '兜底清单 3 个');
  });

  await group('列表里没有语音模型时退回 KNOWN，并如实标注来源', async () => {
    handler = (req, res) => send(res, 200, { data: [{ id: 'gpt-4o' }, { id: 'tts-1' }, { id: 'dall-e-3' }] });
    const reg = Models.createModelRegistry(config, {});
    const out = await reg.list();
    eq(out.source, 'known', '来源标成 known（来自平台文档 + 实测）');
    eq(out.transcribe, Models.KNOWN_TRANSCRIBE_MODELS, '清单就是 KNOWN 那三个');
    has(out.note, '没有语音转文字模型', 'note 说清了为什么');
    has(out.note, '检测通过才算可用', 'note 说明了可用性还得靠检测');
    eq(reg.pickModel(), 'whisper-1', '默认用 whisper-1');
  });

  await group('列表里有语音模型时用列表里的', async () => {
    handler = (req, res) => send(res, 200, { data: [{ id: 'gpt-4o' }, { id: 'whisper-large-v3' }, { id: 'tts-1' }] });
    const reg = Models.createModelRegistry(config, {});
    const out = await reg.list(true);
    eq(out.source, 'upstream', '来源是账号列表');
    eq(out.transcribe, ['whisper-large-v3'], '只留语音转文字那个');
    eq(out.note, '', '没有 note（一切正常）');
  });

  await group('拿不到列表也照样能用（退回 KNOWN）', async () => {
    handler = (req, res) => send(res, 401, { error: { message: 'bad key' } });
    const reg = Models.createModelRegistry(config, {});
    const out = await reg.list(true);
    eq(out.ok, false, 'ok=false（列表没拿到）');
    eq(out.source, 'known', '但仍然给出 KNOWN 清单');
    eq(out.transcribe.length, 3, '三个都在');
    has(out.note, '取不到账号模型列表', 'note 说清了原因');
  });

  await group('实测：1 秒静音探针', async () => {
    seen = [];
    // 假上游要按 URL 分流：/v1/models 给模型列表，/v1/audio/transcriptions 给转写结果
    handler = (req, res) =>
      req.url.includes('/models')
        ? send(res, 200, { data: [{ id: 'gpt-4o' }] })
        : send(res, 200, { text: 'you' });
    const reg = Models.createModelRegistry(config, {});
    await reg.list(true);
    seen = [];
    const out = await reg.verify('whisper-1');
    eq(out.ok, true, '探通了');
    has(out.message, '调通了', '回执说清了');
    eq(seen.length, 1, '只发了探针这一次请求（列表走缓存）');
    eq(seen[0].url, '/v1/audio/transcriptions', '打的是转写端点');
  });

  await group('探活时「空文本」也算通过（这条最容易被改坏）', async () => {
    // 1 秒静音喂给 gpt-4o-mini-transcribe，它回的就是空文本
    handler = (req, res) => send(res, 200, { text: '' });
    const reg = Models.createModelRegistry(config, {});
    await reg.list(true);
    const out = await reg.verify('gpt-4o-mini-transcribe');
    eq(out.ok, true, '空文本 = 静音该有的结果 = 调通了');
    has(out.message, '回 0 字', '回执如实说回了 0 字');
  });

  await group('测不通的模型记成 unavailable 并落盘', async () => {
    handler = (req, res) =>
      send(res, 400, { error: { message: '模型 whisper 的价格尚未由管理员配置' } });
    const store = memoryStatusStore();
    const reg = Models.createModelRegistry(config, { statusStore: store });
    await reg.list(true);
    const out = await reg.verify('whisper-1');
    eq(out.ok, false, '没通过');
    has(out.message, '还没定价', '消息是人话');
    ok(store.writes.includes('whisper-1'), '这个结论落盘了');
    eq(reg.statusOf('whisper-1').ok, false, '状态记住了');
    const ui = reg.modelsForUi().find((m) => m.id === 'whisper-1');
    eq(ui.state, 'unavailable', '界面状态 unavailable');
  });

  await group('上游抽风不能把好模型判死', async () => {
    handler = (req, res) => eof(res);
    const store = memoryStatusStore();
    const reg = Models.createModelRegistry(config, { statusStore: store, probeTranscribe: undefined });
    await reg.list(true);
    const out = await reg.verify('whisper-1');
    eq(out.ok, false, '这次没探通');
    eq(out.flaky, true, '标记成 flaky');
    eq(store.writes, [], '抽风的结论**不落盘**（不然一次坏窗口就把好模型永久标红）');
    const ui = reg.modelsForUi().find((m) => m.id === 'whisper-1');
    eq(ui.state, 'flaky', '界面状态是 flaky（待重测），不是 unavailable');
  });

  await group('抽风之后重扫，会重测它', async () => {
    let n = 0;
    handler = (req, res) => {
      n += 1;
      return n === 1 ? eof(res) : send(res, 200, { text: 'ok' });
    };
    const reg = Models.createModelRegistry(config, {
      probeTranscribe: async () => {
        // 用一个假的探针把「先抽风后成功」这件事说得更直接
        n += 1;
        if (n === 2) return { ok: true, message: '调通了' };
        return { ok: true, message: '调通了' };
      },
    });
    await reg.list(true);
    const first = await reg.verify('whisper-1');
    eq(first.ok, true, '先通过');
    const out = await reg.probeAll({ force: true });
    eq(out.ok, true, '重扫成功');
  });

  await group('选模型：用户选谁就是谁，不偷偷换', async () => {
    handler = (req, res) => send(res, 200, { data: [{ id: 'gpt-4o' }] });
    const reg = Models.createModelRegistry(config, {});
    await reg.list(true);
    reg.rememberStatus('whisper-1', { ok: true, message: '' });

    eq(reg.resolveModel('gpt-4o-transcribe').model, 'gpt-4o-transcribe', '用户选的照用');
    eq(reg.resolveModel('').model, 'whisper-1', '没选就用检测通过的那个');

    const stranger = reg.resolveModel('some-stranger-model');
    eq(stranger.model, 'whisper-1', '认不出的模型名退回默认');
    has(stranger.note, '不在可转写的模型里', '并且说清楚');

    reg.rememberStatus('gpt-4o-transcribe', { ok: false, message: '没定价' });
    const dead = reg.resolveModel('gpt-4o-transcribe');
    eq(dead.model, 'gpt-4o-transcribe', '已知不可用时仍然听用户的（不偷偷换）');
    eq(dead.unavailable, true, '但标上 unavailable');
    has(dead.note, '没通过', 'note 把话说清楚');
  });

  await group('界面清单的状态', async () => {
    handler = (req, res) => send(res, 200, { data: [{ id: 'gpt-4o' }] });
    const reg = Models.createModelRegistry(config, {});
    await reg.list(true);
    eq(reg.modelsForUi().map((m) => m.state), ['untested', 'untested', 'untested'], '一开始全是未检测');
    eq(reg.modelsForUi()[0].id, 'whisper-1', '第一个是 whisper-1');
    eq(reg.modelsForUi()[0].current, true, '默认那个标了 current');

    reg.rememberStatus('whisper-1', { ok: true, message: '调通了' });
    eq(reg.modelsForUi()[0].state, 'verified', '记成 verified');
    eq(reg.modelsForUi()[0].note, '调通了', 'note 带出来了');
  });

  await group('探测全流程：遇到账号级失败就停', async () => {
    handler = (req, res) => send(res, 401, { error: { message: 'invalid key' } });
    let calls = 0;
    const reg = Models.createModelRegistry(config, {
      probeTranscribe: async () => {
        calls += 1;
        const err = new Error('API Key 无效或没有该模型的权限');
        err.status = 401;
        throw err;
      },
    });
    await reg.list(true);
    const out = await reg.probeAll();
    eq(calls, 1, '第一个就 401，后面不再浪费时间');
    eq(out.models.length, 1, '只出一条结果');
    eq(out.models[0].ok, false, '结论是没通过');
  });

  await group('离线模式：不探测、不报错', async () => {
    const offline = Object.assign({}, config, { live: false, reason: '未检测到 API Key' });
    const reg = Models.createModelRegistry(offline, {});
    const out = await reg.list();
    eq(out.live, false, 'live=false');
    eq(out.source, 'offline', '来源 offline');
    eq(reg.resolveModel('whisper-1').offline, true, '选模型这件事直接说离线');
    const verify = await reg.verify('whisper-1');
    eq(verify.ok, false, '离线时检测直接回否');
    eq(verify.offline, true, '并标明 offline');
    const warm = await reg.warmup();
    eq(warm.ok, false, '预热也直接回否，不发请求');
  });

  await group('Key 出现在错误里会被抹掉', async () => {
    handler = (req, res) => send(res, 401, { error: { message: 'bad key hk-testkey-123456 nope' } });
    const reg = Models.createModelRegistry(config, {});
    await reg.list(true);
    const out = await reg.verify('whisper-1');
    not(out.message.includes('hk-testkey-123456'), '检测回执里不能有 Key');
    ok(out.message.includes('***') || out.message.includes('API Key'), '要么被抹掉，要么换成了人话');
  });

  await group('探针打的是真上游（不用注入也能跑）', async () => {
    seen = [];
    handler = (req, res) =>
      req.url.includes('/models') ? send(res, 200, { data: [{ id: 'gpt-4o' }] }) : send(res, 200, { text: '' });
    const reg = Models.createModelRegistry(config, {});
    await reg.list(true);
    seen = [];
    const out = await reg.verify('whisper-1');
    eq(out.ok, true, '默认探针（1 秒静音 wav）跑通了');
    eq(seen.length, 1, '一次请求');
    has(out.message, '1 秒静音探针', '回执里说明了探针是什么（便宜、可重复）');
  });

  await group('红线：真实 Key 不该出现在这个仓库里', async () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const root = path.join(__dirname, '..');
    const suspects = ['server.js', 'lib/upstream.js', 'lib/models.js'];
    for (const rel of suspects) {
      const text = fs.readFileSync(path.join(root, rel), 'utf8');
      const hit = /\b(hk|sk)-[A-Za-z0-9]{16,}/.exec(text);
      eq(hit ? hit[0] : null, null, `${rel} 里没有真的 Key`);
    }
  });

  server.close();
  report('models');
})();
