/*!
 * 拾音 · 语音转写台 —— 上线前自检（scripts/check-live.js）
 *
 * 不用起服务，直接照环境变量里的 Key 去问一遍平台：
 *   1. 账号的模型列表里有没有语音转文字模型（OpenAI-HK 是没有的，只有 tts-*）
 *   2. 候选模型逐个用 1 秒静音探针实测，把「能不能用」摆成一张表
 *
 * 为什么会需要这个脚本：这个平台把那句「模型不认识」和「上游抽风」都回成
 * 同一个 500，光看接口返回根本分不清。跑一遍这个，十秒之内就知道
 * 到底哪些模型能转写、哪些不能、不能的原因是什么。
 *
 * 用法：node scripts/check-live.js
 */

'use strict';

const path = require('node:path');

const Upstream = require(path.join(__dirname, '..', 'lib', 'upstream.js'));
const Models = require(path.join(__dirname, '..', 'lib', 'models.js'));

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
}

main().catch((err) => {
  console.error('自检没跑完：', (err && err.message) || err);
  process.exit(1);
});
