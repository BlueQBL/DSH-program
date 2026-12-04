/*!
 * 双击启动器（scripts/launch.js）
 *
 * 为什么要有它：不想让用户每次开终端敲 `node server.js`。
 * 它做三件事：
 *   1. 检查 Node 版本；
 *   2. 端口已经在跑 → 直接开浏览器，不重复启动；
 *   3. 没在跑 → 起服务（输出回到当前控制台），1 秒后自动开浏览器。
 *
 * 为什么中文提示都写在这里、而不是写进 .cmd：
 * cmd.exe 是按**系统代码页**逐行读批处理文件的。中文 Windows 默认 936，
 * 而 .cmd 存的是 UTF-8，中文字节会把后续引号/换行吞掉，命令直接被拆断
 * （实测报错：'本文件即可。' is not recognized as an internal or external command）。
 * 所以 .cmd 只放 ASCII，中文一律由 Node 打印（Node 输出 UTF-8，配合 chcp 65001 正常显示）。
 */
'use strict';

const { spawn } = require('node:child_process');
const net = require('node:net');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_PORT = Number(process.env.PORT || 5280);
const HOST = '127.0.0.1';

/** 各平台「用默认浏览器打开网址」的命令（纯函数，方便测试） */
function openCommand(platform, url) {
  if (platform === 'win32') return { command: 'cmd', args: ['/c', 'start', '', url] };
  if (platform === 'darwin') return { command: 'open', args: [url] };
  return { command: 'xdg-open', args: [url] };
}

/** 端口上有人在听吗？ */
function isPortOpen(port = DEFAULT_PORT, host = HOST, timeout = 700) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeout);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

function openBrowser(url, platform = process.platform) {
  const { command, args } = openCommand(platform, url);
  try {
    const child = spawn(command, args, { stdio: 'ignore', detached: true, windowsHide: true });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

async function main() {
  const major = Number(String(process.versions.node).split('.')[0]);
  const url = `http://${HOST}:${DEFAULT_PORT}`;

  console.log('');
  console.log('  朱卷 · 考试模拟台');
  console.log('  ────────────────────────────────');

  if (major < 18) {
    console.error(`  ✗ Node.js 版本太老（${process.versions.node}），需要 18 以上。`);
    console.error('    到 https://nodejs.org/ 装个新的再来。');
    return 1;
  }

  if (await isPortOpen(DEFAULT_PORT)) {
    console.log(`  服务已经在跑了：${url}`);
    console.log('  直接帮你打开页面（不用再启动一次）。');
    openBrowser(url);
    return 0;
  }

  console.log(`  正在启动本地服务：${url}`);
  console.log('  数据目录：data/（题库、错题本、考试记录都在这儿）');
  console.log('');
  console.log('  · 浏览器会自动打开，不用手动敲地址');
  console.log('  · 关掉这个窗口 = 停止服务');
  console.log('');

  // 1 秒后开浏览器：给服务一点启动时间，免得打开是「无法访问」
  const opener = setTimeout(() => {
    if (!openBrowser(url)) console.log(`  （没能自动打开浏览器，请手动访问 ${url}）`);
  }, 900);
  opener.unref?.();

  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: ROOT, stdio: 'inherit' });
  child.on('error', (err) => {
    console.error(`  启动失败：${err.message}`);
    process.exitCode = 1;
  });
  child.on('exit', (code, signal) => {
    if (signal) console.log(`\n  服务已停止（${signal}）。`);
    else if (code) console.log(`\n  服务退出，退出码 ${code}。`);
    process.exitCode = code || 0;
  });
  return null; // 不自己退出，跟着子进程走
}

if (require.main === module) {
  main().then((code) => {
    if (code !== null && code !== undefined) process.exitCode = code;
  });
}

module.exports = { openCommand, isPortOpen, openBrowser, main, DEFAULT_PORT, HOST };
