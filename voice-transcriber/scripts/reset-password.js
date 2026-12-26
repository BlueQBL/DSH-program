/*!
 * 拾音 · 语音转写台 —— 账号的本机命令行（scripts/reset-password.js）
 *
 * 三条用法：
 *
 *   node scripts/reset-password.js                列出账号（**只有名字和时间**）
 *   node scripts/reset-password.js 阿黎 新密码     强制重置密码（顺带一把新恢复码）
 *
 * 为什么要有它：这个工具没有邮箱、没有短信，所以「忘了密码」只有两条路 ——
 * 注册时给的恢复码，或者**能在这台机器上读写 data/**（就是本脚本）。
 * 后者的凭证不是密码，而是「你人已经坐在那台机器前面了」，这在这种自用工具上是合理的。
 *
 * 它**不挂任何接口**：一个能重置任何人密码的 HTTP 接口，在别人的电脑上就是一把万能钥匙。
 * 同理，`names()` 那份名录也不挂接口。
 *
 * 用法里的账号名要和注册时一致（大小写不敏感）。
 */
'use strict';

const path = require('node:path');

const Auth = require('../lib/auth.js');

const DATA_DIR = process.env.VT_DATA_DIR || path.join(__dirname, '..', 'data');
const USERS_FILE = process.env.VT_USERS_FILE || path.join(DATA_DIR, 'users.json');

async function main() {
  const [name, newPassword] = process.argv.slice(2);
  const store = Auth.createUserStore({ file: USERS_FILE });

  let count;
  try {
    count = await store.init();
  } catch (err) {
    // 坏文件就明说，别顺手当成空的（见 lib/auth.js 第 3 条底线）
    console.error(`账号文件读不了：${err.message}`);
    console.error('它是坏的（不是空的）。先把它修好或者移走，别在这个状态下重置什么。');
    process.exitCode = 1;
    return;
  }

  console.log(`账号文件：${USERS_FILE}`);
  if (!count) {
    console.log('还没有任何账号。');
    return;
  }

  if (!name) {
    console.log(`共 ${count} 个账号（只列名字和时间 —— 一份能列出 id / 哈希的名录就是一份靶子）：`);
    for (const row of store.names()) {
      console.log(`  ${row.name.padEnd(16)} 注册于 ${row.createdAt}${row.hasRecovery ? '' : '  （没有恢复码）'}`);
    }
    console.log('\n用法：');
    console.log('  node scripts/reset-password.js <名字> <新密码>    重置密码（会顺带换一把新恢复码）');
    return;
  }

  if (!newPassword) {
    // 只给了名字没给密码：**不要猜**。悄悄改成临时密码是最糟的一种「帮忙」——
    // 用户只是想把恢复码找回来，结果密码没了。
    const user = store.byName(name);
    if (!user) {
      console.error(`没有这个账号：${name}`);
    } else {
      console.error('要给新密码。重置密码和换恢复码是同一件事的两面，必须一起做：');
    }
    console.error('\n  node scripts/reset-password.js <名字> <新密码>');
    process.exitCode = 1;
    return;
  }

  const out = await store.forcePassword(name, newPassword);
  if (!out.ok) {
    console.error(out.error || '没成');
    process.exitCode = 1;
    return;
  }
  console.log(`已重置「${out.user.name}」的密码。`);
  console.log(`旧的登录全部失效（tokenVersion → ${out.user.tokenVersion}）。`);
  if (out.recoveryCode) {
    console.log('\n新的恢复码（只显示这一次，抄下来）：');
    console.log(`  ${out.recoveryCode}`);
  }
}

main().catch((err) => {
  console.error('没跑完：', (err && err.message) || err);
  process.exit(1);
});
