/*!
 * 截图自检（scripts/capture.js）
 *
 * 为什么要这个脚本：栅格错位、字号溢出、JS 报错后页面停在「正在打开卷子…」——
 * 这些读代码看不出来，拍成 PNG 打开一看就知道。
 *
 * 做法：调无头 Chrome / Edge 的 CLI 截图（--screenshot），逐个路由拍一张全页图。
 * 用法：node scripts/capture.js [宽度] [路由关键字...]
 */
'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, '.screens');
const BASE = process.env.EXAM_BASE || 'http://127.0.0.1:5280';
const PROFILE = path.join(OUT, '.chrome-profile');

const CHROME_CANDIDATES = [
  path.join(process.env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe'),
  path.join(process.env.ProgramFiles || '', 'Google/Chrome/Application/chrome.exe'),
  path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft/Edge/Application/msedge.exe'),
  path.join(process.env.ProgramFiles || '', 'Microsoft/Edge/Application/msedge.exe'),
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
];

function findChrome() {
  for (const candidate of CHROME_CANDIDATES) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  throw new Error('没找到 Chrome / Edge');
}

function getJson(url, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, timeout: 8000 }, (res) => {
      let raw = '';
      res.on('data', (chunk) => {
        raw += chunk;
      });
      res.on('end', () => {
        try {
          resolve(raw ? JSON.parse(raw) : {});
        } catch {
          resolve({});
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => reject(new Error('请求超时')));
    req.end();
  });
}

async function main() {
  const width = Number(process.argv[2]) || 1440;
  const height = Number(process.argv[3]) > 100 ? Number(process.argv[3]) : 980;
  const only = process.argv.slice(4);

  await fsp.mkdir(OUT, { recursive: true });

  let banks = [];
  try {
    banks = (await getJson(`${BASE}/api/banks`)).banks || [];
  } catch {
    throw new Error(`连不上 ${BASE}，先 node server.js 起服务`);
  }
  if (!banks.length) {
    await getJson(`${BASE}/api/demo`, 'POST');
    banks = (await getJson(`${BASE}/api/banks`)).banks || [];
  }
  const bankId = banks[0].id;

  const routes = [
    { name: '01-home', hash: '#/' },
    { name: '02-banks', hash: '#/banks' },
    { name: '03-bank', hash: `#/bank/${bankId}` },
    { name: '04-upload', hash: '#/upload' },
    { name: '05-practice', hash: `#/bank/${bankId}/practice?mode=sequential&size=20` },
    { name: '06-exam-config', hash: `#/bank/${bankId}/exam` },
    { name: '07-wrong', hash: `#/bank/${bankId}/wrong` },
    { name: '08-manage', hash: `#/bank/${bankId}/manage` },
    { name: '09-history', hash: `#/bank/${bankId}/history` },
    { name: '10-about', hash: '#/about' },
  ].filter((route) => !only.length || only.some((key) => route.name.includes(key)));

  const chrome = findChrome();
  let failed = 0;

  for (const route of routes) {
    const file = path.join(OUT, `${route.name}.png`);
    if (fs.existsSync(file)) await fsp.rm(file, { force: true });
    const result = spawnSync(
      chrome,
      [
        '--headless=new',
        '--disable-gpu',
        '--hide-scrollbars',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-extensions',
        '--force-device-scale-factor=1',
        `--user-data-dir=${PROFILE}`,
        `--window-size=${width},${height}`,
        '--virtual-time-budget=5000',
        `--screenshot=${file}`,
        `${BASE}/${route.hash}`,
      ],
      { stdio: 'ignore', timeout: 60000 },
    );
    const ok = fs.existsSync(file) && fs.statSync(file).size > 8000;
    if (!ok) failed += 1;
    const size = ok ? Math.round(fs.statSync(file).size / 1024) : 0;
    console.log(`${ok ? '✓' : '✗'} ${route.name.padEnd(16)} ${ok ? `${size}KB` : `截图失败(exit ${result.status})`}  →  ${path.relative(ROOT, file)}`);
  }

  if (failed) {
    console.error(`\n${failed} 个路由没截到图`);
    process.exitCode = 1;
  } else {
    console.log(`\n全部 ${routes.length} 个路由都拍到了（${width}×${height}）`);
  }
}

main().catch((err) => {
  console.error('截图失败：', err.message);
  process.exitCode = 1;
});
