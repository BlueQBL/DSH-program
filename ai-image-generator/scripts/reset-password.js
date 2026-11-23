#!/usr/bin/env node
'use strict';

/**
 * 只在本机用的改密码工具（没有恢复码时的最后一条路）。
 *
 * 它的「凭证」是：**能在这台机器上读写 data/** 这件事本身 —— 能改这个目录的人，
 * 本来就能把整个 data/ 拷走，所以不需要再问密码（也问不出来：密码只在服务端存哈希）。
 *
 * 用法：
 *   node scripts/reset-password.js                   列出所有账号（只有名字，没有 id / 哈希）
 *   node scripts/reset-password.js 小飞 新密码        改密码，并发一把新恢复码
 *   node scripts/reset-password.js 小飞 新密码 --keep-recovery   不发新恢复码
 *
 * 注意：改密码会把 tokenVersion +1，**别处已经登录的浏览器会立刻失效**。
 * 数据目录跟服务一致（AIG_DATA_DIR），所以先停服务再跑最稳（不停也能跑，两个进程各写一次文件）。
 */

const path = require('node:path');
const Users = require('../lib/users.js');

const DATA_DIR = process.env.AIG_DATA_DIR || path.join(__dirname, '..', 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');

async function main() {
  const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  const keepRecovery = process.argv.includes('--keep-recovery');
  const users = Users.createUserStore({ file: USERS_FILE });

  try {
    await users.init();
  } catch (err) {
    console.error(`读不了账号文件：${USERS_FILE}`);
    console.error(`原因：${err.message}`);
    console.error('（文件坏了就得手动修它；这个脚本不会把坏文件当成空表 —— 那等于清空所有账号）');
    process.exitCode = 1;
    return;
  }

  if (!args.length) {
    const names = users.names();
    console.log(`账号文件：${USERS_FILE}`);
    if (!names.length) {
      console.log('还没有账号。打开页面右上角注册一个就行。');
      return;
    }
    console.log(`共 ${names.length} 个账号：`);
    names.forEach((n, i) => {
      console.log(`  ${i + 1}. ${n.name}  注册于 ${n.createdAt || '?'}${n.hasRecovery ? '' : '  （没有恢复码）'}`);
    });
    console.log('\n改密码：node scripts/reset-password.js <名字> <新密码>');
    return;
  }

  const [name, password] = args;
  if (!password) {
    console.error('用法：node scripts/reset-password.js <名字> <新密码>');
    process.exitCode = 1;
    return;
  }

  const out = await users.forcePassword(name, password, { reissueRecovery: !keepRecovery });
  if (!out.ok) {
    console.error(`没改成：${out.error}`);
    process.exitCode = 1;
    return;
  }
  console.log(`已重置「${out.user.name}」的密码。`);
  console.log('别处已经登录的浏览器会立刻失效（需要重新登录）。');
  if (out.recoveryCode) {
    console.log('');
    console.log(`新的恢复码：${out.recoveryCode}`);
    console.log('抄下来收好 —— 它只存哈希，关掉这个窗口就再也看不到了。');
  }
}

main().catch((err) => {
  console.error('脚本自己出错了：', err && err.message ? err.message : err);
  process.exitCode = 1;
});
