'use strict';

/**
 * 启动器测试（test/launch.test.js）
 *
 * 双击启动这条路，只在用户桌面上才走得通，所以这里钉两件事：
 *   1. .cmd 必须是**纯 ASCII**（否则中文 Windows 上 cmd 会把命令拆断，实测过）；
 *   2. 打开浏览器/判断端口这两个纯逻辑正确。
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const h = require('./harness.js');
const Launch = require('../scripts/launch.js');

const { eq, ok, not, has, section, done } = h;
const ROOT = path.resolve(__dirname, '..');

async function main() {
  section('启动脚本：.cmd 只能有 ASCII');
  const cmdPath = path.join(ROOT, '启动考试模拟台.cmd');
  ok(fs.existsSync(cmdPath), '启动考试模拟台.cmd 在项目根目录');
  const raw = fs.readFileSync(cmdPath);
  const nonAscii = [];
  for (const byte of raw) if (byte > 0x7f) nonAscii.push(byte);
  eq(nonAscii.length, 0, 'cmd 文件里没有非 ASCII 字节（中文会让 cmd 把命令拆断）');
  ok(raw.length > 100, `cmd 文件非空（${raw.length} 字节）`);
  const text = raw.toString('ascii');
  has(text, 'node', 'cmd 里调用 node');
  has(text, 'scripts\\launch.js', 'cmd 里调用启动器脚本');
  has(text, 'chcp 65001', '先把控制台切到 UTF-8，Node 的中文才不会花屏');
  has(text, '%~dp0', '按自身所在目录定位（双击时工作目录不确定）');

  section('启动器：各平台打开浏览器的命令');
  eq(Launch.openCommand('win32', 'http://127.0.0.1:5280'), { command: 'cmd', args: ['/c', 'start', '', 'http://127.0.0.1:5280'] }, 'Windows 用 start');
  eq(Launch.openCommand('darwin', 'http://127.0.0.1:5280'), { command: 'open', args: ['http://127.0.0.1:5280'] }, 'macOS 用 open');
  eq(Launch.openCommand('linux', 'http://127.0.0.1:5280'), { command: 'xdg-open', args: ['http://127.0.0.1:5280'] }, 'Linux 用 xdg-open');

  section('启动器：端口占用判断');
  const server = http.createServer((req, res) => res.end('ok'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  eq(await Launch.isPortOpen(port), true, '有服务在听 → true');
  await new Promise((resolve) => server.close(resolve));
  eq(await Launch.isPortOpen(port), false, '服务关了 → false');
  eq(await Launch.isPortOpen(9), false, '没人用的端口 → false（不会卡住）');

  section('启动脚本：macOS / Linux 的 .command');
  const shPath = path.join(ROOT, '启动考试模拟台.command');
  ok(fs.existsSync(shPath), '启动考试模拟台.command 在项目根目录');
  const shRaw = fs.readFileSync(shPath);
  const shText = shRaw.toString('utf8');

  eq(shText.split('\n')[0], '#!/bin/bash', '第一行是 shebang（macOS 靠它决定用 bash 跑）');
  const crCount = [...shRaw].filter((byte) => byte === 0x0d).length;
  eq(crCount, 0, '没有 CR 字节 —— 有 CRLF 的话 macOS 会报 bad interpreter: /bin/bash^M');
  not(shRaw[0] === 0xef && shRaw[1] === 0xbb && shRaw[2] === 0xbf, '没有 UTF-8 BOM（BOM 会让 shebang 失效）');
  has(shText, 'cd "$(dirname "$0")"', '按自身所在目录定位（Finder 双击时 cwd 是家目录）');
  has(shText, '/opt/homebrew/bin', '补 Apple Silicon 的 Homebrew 路径（Finder 启动时 PATH 极简）');
  has(shText, '/usr/local/bin', '补 Intel Mac 的 Homebrew 路径');
  has(shText, 'nvm.sh', '尝试加载 nvm（很多人用 nvm 装 node）');
  has(shText, 'command -v node', '找不到 node 时能识别出来');
  has(shText, 'scripts/launch.js', '和 Windows 一样调用同一个启动器脚本');
  has(shText, 'exit "$status"', '把启动器的退出码透传出去');

  const shLines = shText.split('\n');
  // 只看代码行：注释和 echo 里的英文句子也含 "then"（"then double-click this file again."）
  const codeLines = shLines.filter((line) => !/^\s*#/.test(line) && !/^\s*echo\s/.test(line));
  const ifCount = codeLines.filter((line) => /^\s*if\s/.test(line)).length;
  const thenCount = codeLines.filter((line) => /\bthen\b/.test(line)).length;
  const fiCount = shLines.filter((line) => /^\s*fi\s*$/.test(line)).length;
  ok(ifCount > 0, `脚本里有 ${ifCount} 个 if`);
  eq(fiCount, ifCount, 'if 与 fi 数量配对（少一个就会整段语法错）');
  eq(thenCount, ifCount, '每个 if 都有 then');

  section('两个启动器共用同一套逻辑');
  const cmdText = fs.readFileSync(cmdPath, 'ascii');
  ok(cmdText.includes('scripts\\launch.js') || cmdText.includes('scripts/launch.js'), 'cmd 走 scripts/launch.js');
  ok(shText.includes('scripts/launch.js'), 'command 也走 scripts/launch.js');

  section('换行：交给 .gitattributes 锁死，不赌每个人的编辑器');
  // 换行规则留在项目自己的 .gitattributes 里：它管的是换行，和「屏蔽上传」不是一回事，
  // 所以没有并进仓库根的 .gitignore（写进去也不会执行）。
  const attrPath = path.join(ROOT, '.gitattributes');
  ok(fs.existsSync(attrPath), '.gitattributes 存在');
  const attrs = fs.readFileSync(attrPath, 'utf8');
  ok(/\*\.command\s+text\s+eol=lf/.test(attrs), '.command 强制 LF（CRLF 会让 macOS 报 bad interpreter）');
  ok(/\*\.sh\s+text\s+eol=lf/.test(attrs), '.sh 强制 LF');
  ok(/\*\.cmd\s+text\s+eol=crlf/.test(attrs), '.cmd 强制 CRLF（Windows 的原生写法）');

  section('约定：屏蔽上传的规则统一写在仓库根 .gitignore');
  ok(!fs.existsSync(path.join(ROOT, '.gitignore')), '项目里没有自己的 .gitignore（已上收到仓库根）');
  const rootIgnore = fs.readFileSync(path.join(ROOT, '..', '.gitignore'), 'utf8');
  ok(/^exam-sim\/data\/\s*$/m.test(rootIgnore), '仓库根的 .gitignore 挡住了 data/（题库 + 进度 + 账号）');
  ok(/^exam-sim\/data-uitest\/\s*$/m.test(rootIgnore), '也挡住了测试的一次性数据目录');

  section('文档：说清楚三个系统的启动方式');
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  has(readme, '启动考试模拟台.cmd', 'README 写了 Windows 的双击启动');
  has(readme, '启动考试模拟台.command', 'README 写了 macOS / Linux 的双击启动');
  has(readme, 'chmod +x', 'README 说清 macOS 需要先加可执行权限');
  has(readme, 'xattr', 'README 提到 Gatekeeper 隔离属性的处理');

  section('启动器：Node 版本门槛');
  const launchCode = await fsp.readFile(path.join(ROOT, 'scripts', 'launch.js'), 'utf8');
  has(launchCode, 'major < 18', '低于 Node 18 时给出明确提示');
  has(launchCode, 'nodejs.org', '提示里给了下载地址');
  ok(/朱卷/.test(launchCode), '中文提示写在 launch.js 里（Node 输出 UTF-8 正常）');

  done('launch');
}

main().catch((err) => {
  console.error('测试崩了：', err);
  process.exitCode = 1;
});
