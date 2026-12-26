'use strict';

/**
 * 离线模式（没有 API Key 的时候）：服务照样能起，整条链路照样能走一遍。
 *
 * 为什么要专门测这个：这台机器上很可能就没配 Key，而「没配 Key」最忌讳的是
 * 服务起不来、页面一片空白。正确的行为是：录音、上传、编辑、留档、回放、导出全都能用，
 * 只有「变成文字」那一步给的是**标明身份的占位文字**。
 *
 * 另外一条硬规矩：占位结果必须带 offline: true —— 不然将来没人分得清
 * 留档里哪条是真转的、哪条是演示的。
 */

const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { eq, ok, not, has, group, report } = require('./harness.js');
const Audio = require('../lib/audio.js');

(async () => {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vt-offline-'));

  // ↓↓↓ 必须在 require('../server.js') 之前
  process.env.VT_DATA_DIR = dataDir;
  process.env.AI_FORCE_OFFLINE = '1';
  delete process.env.OPENAI_HK_API_KEY;
  delete process.env.OPENAI_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  delete process.env.AI_BASE_URL;
  // 账号文件故意写坏一份：**读不了账号不许把服务拖垮**，也不许把已有账号当成空
  await fsp.writeFile(path.join(dataDir, 'users.json'), '{ 这不是 JSON', 'utf8');

  const Server = require('../server.js');
  const started = await Server.start({ port: 0, banner: false, probe: false });
  const base = `http://127.0.0.1:${started.port}`;

  const getJson = async (p) => {
    const res = await fetch(base + p);
    return { status: res.status, body: await res.json() };
  };
  const sendJson = async (method, p, payload) => {
    const res = await fetch(base + p, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload || {}),
    });
    return { status: res.status, body: await res.json() };
  };

  const WAV = Audio.silentWav(1);

  await group('健康检查说清是离线', async () => {
    const { body } = await getJson('/api/health');
    eq(body.engine.live, false, 'live=false');
    has(body.engine.note, 'AI_FORCE_OFFLINE', '说清是被强制离线的');
    eq(body.engine.model, '离线演示引擎', '引擎名');
  });

  await group('模型清单：离线时不假装有模型', async () => {
    const { body } = await getJson('/api/models');
    eq(body.live, false, 'live=false');
    eq(body.engine, 'offline', 'engine=offline');
    eq(body.models, [], '不列模型（列了就是骗人）');
    eq(body.source, 'offline', '来源 offline');
  });

  await group('检测模型：离线直接说不行，不发请求', async () => {
    const { status, body } = await sendJson('POST', '/api/models/verify', { model: 'whisper-1' });
    eq(status, 200, '请求本身 200');
    eq(body.passed, false, '没通过');
    eq(body.offline, true, '标了 offline');
    has(body.message, 'API Key', '说清是没配 Key');
  });

  await group('转写：给出标明身份的占位文字', async () => {
    const form = new FormData();
    form.append('audio', new Blob([WAV], { type: 'audio/wav' }), 'recording.wav');
    form.append('language', 'zh');
    form.append('durationSec', '2');
    const res = await fetch(`${base}/api/transcribe`, { method: 'POST', body: form });
    const body = await res.json();
    eq(res.status, 200, '200');
    eq(body.ok, true, '成功（演练链路，不是真识别）');
    eq(body.offline, true, '标了 offline');
    has(body.text, '离线演示', '占位文字里第一句就写明这不是你的语音内容');
    has(body.note, '不是你的语音内容', 'note 也说了');
    eq(body.model, '离线演示引擎', '模型名如实写');
    ok(body.record && body.record.offline === true, '留档里这条也带着 offline 标记');
    ok(body.record.audio && body.record.audio.bytes === WAV.length, '录音还是照存');
  });

  await group('英文的占位稿是英文（多语言效果看得出来）', async () => {
    const res = await fetch(`${base}/api/transcribe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ audioBase64: WAV.toString('base64'), language: 'en' }),
    });
    const body = await res.json();
    has(body.text, 'offline demo', '英文占位稿');
  });

  await group('离线也能编辑、留档、回放、导出', async () => {
    const list = await getJson('/api/history');
    ok(list.body.total >= 2, '两条占位记录都在');
    const id = list.body.items[0].id;

    const patched = await sendJson('PATCH', `/api/history/${id}`, { text: '我把它改成自己的话了' });
    eq(patched.body.record.text, '我把它改成自己的话了', '能改');
    eq(patched.body.record.offline, true, '改完仍然标着离线演示（身份别丢）');
    eq(patched.body.record.edited, true, '已编辑');

    const audio = await fetch(`${base}/api/history/${id}/audio`);
    eq(audio.status, 200, '录音能回放');
    ok(Buffer.from(await audio.arrayBuffer()).equals(WAV), '字节一致');

    const exported = await fetch(`${base}/api/history/export?format=md`);
    has(await exported.text(), '离线演示', '导出的 Markdown 里也标着离线演示');
  });

  /**
   * 账号文件坏了：**不许拖垮服务，也不许当作空**。
   *
   * 这一条只能在这个文件里验：账号文件是在 `Server.start()` 里读的，
   * 而「文件坏」得在起服务之前就摆好 —— 和上面那套「没配 Key」一模一样的原因。
   *
   * 正确的行为是：
   *   · 转写照常（这个文件上面那几条已经跑通了）
   *   · 登录 / 注册回 503 + 一句人话
   *   · `/api/auth/me` 老实说「坏了」，界面据此把登录入口关掉
   *   · **绝不能**顺手把文件当成空的（那等于让所有人重新注册一遍，
   *     而且谁都能拿原来的名字占坑 —— 比服务起不来严重得多）
   */
  await group('账号文件坏了：服务照样在，但登录 / 注册明说停用', async () => {
    const me = await getJson('/api/auth/me');
    eq(me.status, 200, 'me 还是 200（它只是报状态）');
    eq(me.body.user, null, '没登录');
    eq(me.body.authBroken, true, '**如实说账号文件坏了**');
    has(me.body.authError, '账号文件', '把原因说出来');

    const reg = await sendJson('POST', '/api/auth/register', { name: 'someone', password: 'longenough1' });
    eq(reg.status, 503, '注册 → 503');
    has(reg.body.message, '账号文件', '说清是账号文件的问题');
    eq(reg.body.code, 'auth_broken', '带 code（客户端据此把入口关掉）');

    const login = await sendJson('POST', '/api/auth/login', { name: 'someone', password: 'longenough1' });
    eq(login.status, 503, '登录也是 503');

    const health = await getJson('/api/health');
    eq(health.body.accounts.broken, true, 'health 里也说坏了');
    eq(health.body.accounts.count, 0, '而且**没有**假装自己有账号');

    // 转写在这条路上照常能用（上面几组已经证明过了，这里再点一句）
    eq(health.body.history.count >= 2, true, '留档还在，转写没受影响');
  });

  await fsp.rm(dataDir, { recursive: true, force: true });
  started.server.close();
  report('offline-server');
})();
