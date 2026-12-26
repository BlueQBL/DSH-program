'use strict';

/**
 * 跑全部测试：每个文件单独起一个进程。
 *
 * 为什么要分开跑：server.test.js / offline-server.test.js 要占用环境变量并真的起服务，
 * 而 server.js 的配置是**加载模块那一刻**读环境的 —— 混在一个进程里跑会互相串味。
 *
 * 运行：node test/run-tests.js
 */

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const DIR = __dirname;
const files = fs
  .readdirSync(DIR)
  .filter((name) => name.endsWith('.test.js'))
  .sort();

let failed = 0;
const started = Date.now();

for (const file of files) {
  console.log(`\n=== ${file} ===`);
  const out = spawnSync(process.execPath, [path.join(DIR, file)], {
    stdio: 'inherit',
    cwd: path.join(DIR, '..'),
    // 把这台机器上可能存在的真实 Key / 上游地址一律摘掉：
    // 测试要 100% 离线可跑，绝不能因为「碰巧配了 Key」而偷偷打到真上游去花钱
    env: Object.assign({}, process.env, {
      OPENAI_HK_API_KEY: '',
      OPENAI_API_KEY: '',
      DEEPSEEK_API_KEY: '',
      AI_BASE_URL: '',
      OPENAI_BASE_URL: '',
      AI_FORCE_OFFLINE: '',
      AI_FORCE_MOCK: '',
      AI_TRANSCRIBE_MODEL: '',
      AI_CHAT_MODEL: '',
      AI_CHAT_TRIES: '',
      AI_CHAT_TIMEOUT_MS: '',
    }),
  });
  if (out.status !== 0) failed += 1;
}

const seconds = ((Date.now() - started) / 1000).toFixed(1);
console.log(`\n共 ${files.length} 个测试文件，${failed ? `${failed} 个失败` : '全部通过'}（${seconds}s）`);
if (failed) process.exitCode = 1;
