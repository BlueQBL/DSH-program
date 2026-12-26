/*!
 * 拾音 · 语音转写台 —— 上线前自检（scripts/check-live.js）
 *
 * 不用起服务，直接照环境变量里的 Key 去问一遍平台：
 *   1. 账号的模型列表里有没有语音转文字模型（OpenAI-HK 是没有的，只有 tts-*）
 *   2. 候选模型逐个用 1 秒静音探针实测，把「能不能用」摆成一张表
 *   3. **转写之后那四件事在这个平台上到底行不行**（翻译 / 关键词 / 字幕 / 说话人）：
 *        · 对话模型挑得出来吗、真的调得通吗
 *        · whisper 给不给分句时间戳（字幕和说话人都靠它）
 *        · /audio/translations 是不是 404（是的话翻译就只能走对话模型）
 *
 * 为什么会需要这个脚本：这个平台把那句「模型不认识」和「上游抽风」都回成
 * 同一个 500，光看接口返回根本分不清。跑一遍这个，十秒之内就知道
 * 到底哪些模型能转写、哪些不能、不能的原因是什么。
 *
 * 用法：node scripts/check-live.js
 */

'use strict';

const path = require('node:path');

const Upstream = require(path.join(__dirname, '..', 'lib/upstream.js'));
const Models = require(path.join(__dirname, '..', 'lib/models.js'));
const Chat = require(path.join(__dirname, '..', 'lib/chat.js'));
const Audio = require(path.join(__dirname, '..', 'lib/audio.js'));
const Subtitle = require(path.join(__dirname, '..', 'lib/subtitle.js'));
const Speakers = require(path.join(__dirname, '..', 'lib/speakers.js'));

/** 转写之后的四件事，一条条实测（都是真的发请求，但都很便宜） */
async function checkFeatures(config, listed) {
  console.log('\n转写之后的四件事（都不靠猜，实测）：');

  // ① 对话模型：翻译 / 关键词的底座
  const candidates = Chat.pickChatModels(listed.all, process.env.AI_CHAT_MODEL);
  console.log(`  对话模型候选：${candidates.join(' / ')}`);
  let chatModel = '';
  for (const model of candidates.slice(0, 3)) {
    try {
      const out = await Chat.chat({
        apiKey: config.apiKey,
        baseUrl: config.baseUrl,
        model,
        messages: [{ role: 'user', content: '只回一个字：好' }],
        maxTokens: 16,
        tries: 1,
        timeoutMs: 45000,
      });
      chatModel = model;
      console.log(`  ✓ 翻译 / 关键词：用 ${model} 调通了（回了「${out.text.slice(0, 12)}」，${out.ms}ms）`);
      break;
    } catch (err) {
      console.log(`  ✗ ${model} 用不了：${String(err.message).replace(/\s+/g, ' ').slice(0, 80)}`);
    }
  }
  if (!chatModel) {
    console.log('  ！没有任何对话模型能用 —— 翻译和关键词提取会失败（转写本身不受影响）');
    console.log('    这台网关常见原因是「模型在列表里但分组没渠道」，试试设 AI_CHAT_MODEL 指定一个');
  }

  // ② /audio/translations：官方那个「音频直接翻成英文」的老接口
  try {
    const form = new FormData();
    form.append('file', new Blob([Audio.silentWav(1)], { type: 'audio/wav' }), 'probe.wav');
    form.append('model', 'whisper-1');
    const res = await fetch(`${config.baseUrl}/audio/translations`, {
      method: 'POST',
      headers: Upstream.authHeaders(config.apiKey),
      body: form,
    });
    if (res.ok) {
      console.log('  ✓ /audio/translations 能用（本项目仍然走对话模型：那个接口只能翻成英文）');
    } else {
      console.log(`  – /audio/translations 不可用（HTTP ${res.status}）→ 翻译只能走对话模型，这也是现在的做法`);
    }
  } catch (err) {
    console.log(`  – /audio/translations 连不上（${(err && err.message) || err}）`);
  }

  // ③ 分句时间戳：字幕和说话人划分都靠它
  try {
    const out = await Upstream.transcribe({
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
      model: 'whisper-1',
      buffer: Audio.silentWav(2),
      filename: 'probe.wav',
      mime: 'audio/wav',
      responseFormat: 'verbose_json',
      allowEmpty: true,
      timeoutMs: 60000,
      tries: 1,
    });
    const segs = out.segments || [];
    if (segs.length) {
      const srt = Subtitle.build({ segments: segs, format: 'srt' });
      const sp = Speakers.analyse({ segments: segs, buffer: Audio.silentWav(2) });
      console.log(`  ✓ 字幕：whisper-1 回了 ${segs.length} 段分句时间戳 → 能生成真时间轴（${srt.cues} 条）`);
      console.log(
        `  ${sp.ok ? '✓' : '–'} 说话人：分得出 ${sp.speakers.length} 个（${sp.confidence}）—— ` +
          `${sp.note || sp.message || '1 秒静音探针算不出音高是正常的，真录音才有'}`
      );
    } else {
      console.log('  – whisper-1 这次没回分句时间戳：字幕会退成「按字数估」，说话人划分也用不了');
      console.log('    （这多半是上游抽风，再跑一次通常就有）');
    }
  } catch (err) {
    console.log(`  – 分句时间戳没探出来：${String(err.message).replace(/\s+/g, ' ').slice(0, 100)}`);
  }
}

async function main() {
  const config = Upstream.readConfig();
  if (!config.live) {
    console.log(`没有接入上游：${config.reason}`);
    console.log('配一个 Key 再跑：OPENAI_HK_API_KEY=… 或者 OPENAI_API_KEY=…（聚合平台还要设 AI_BASE_URL）');
    process.exitCode = 1;
    return;
  }
  console.log(`上游：${config.baseUrl}`);
  console.log(`Key 来自：${config.keyFrom}（值不会被打印）\n`);

  const registry = Models.createModelRegistry(config, { log: (l) => console.log('  ' + l) });
  const listed = await registry.list(true);
  console.log(`账号模型列表：${listed.all.length} 个`);
  console.log(`列表里的语音转文字模型：${listed.source === 'upstream' ? listed.transcribe.join(' / ') : '0 个'}`);
  if (listed.source === 'known') console.log(`（${listed.note}）`);
  console.log('');

  console.log('逐个实测（每个模型发 1 秒静音 wav，约 0.0001 美元）：');
  console.log('  模型                          结论        说明');
  console.log('  ' + '-'.repeat(76));
  const out = await registry.probeAll({ force: true });
  for (const item of out.models) {
    const verdict = item.ok ? '能用' : '不能用';
    const pad = String(item.model).padEnd(28);
    const short = String(item.message || '').replace(/\s+/g, ' ').slice(0, 60);
    console.log(`  ${pad} ${verdict.padEnd(10)} ${short}`);
  }

  const good = out.models.filter((m) => m.ok).map((m) => m.model);
  console.log('');
  console.log(good.length ? `可以语音转文字的模型：${good.join(' / ')}` : '没有检测通过的模型 —— 检查 Key 与余额');
  if (good.length && !good.includes(config.transcribeModel)) {
    console.log(`注意：你配置的默认模型是 ${config.transcribeModel}，它没通过；建议把 AI_TRANSCRIBE_MODEL 改成 ${good[0]}`);
  }
  if (!good.length) process.exitCode = 1;

  await checkFeatures(config, listed);
}

main().catch((err) => {
  console.error('自检没跑完：', (err && err.message) || err);
  process.exit(1);
});
