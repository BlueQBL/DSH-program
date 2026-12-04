'use strict';

/**
 * 测试总入口（test/run-tests.js）
 * 一个个跑，全绿才算过；任何一个红了，整体退出码非零。
 * 用法：npm test
 */

const { spawnSync } = require('node:child_process');
const path = require('node:path');

const FILES = [
  'parse.test.js',
  'grade.test.js',
  'judge.test.js',
  'exam.test.js',
  'store.test.js',
  'auth.test.js',
  'server.test.js',
  'launch.test.js',
  'ui.test.js',
];

let failed = 0;
const started = Date.now();

for (const file of FILES) {
  const full = path.join(__dirname, file);
  console.log(`\n══════ ${file} ══════`);
  const result = spawnSync(process.execPath, [full], { stdio: 'inherit' });
  if (result.status !== 0) {
    failed += 1;
    console.log(`\n✗ ${file} 未通过（exit ${result.status}）`);
  }
}

const seconds = ((Date.now() - started) / 1000).toFixed(1);
if (failed) {
  console.log(`\n✗ ${failed}/${FILES.length} 个测试文件未通过（${seconds}s）`);
  process.exitCode = 1;
} else {
  console.log(`\n✓ ${FILES.length} 个测试文件全部通过（${seconds}s）`);
}
