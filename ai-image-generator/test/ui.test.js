'use strict';

/**
 * 界面的「接线」测试。
 *
 * 页面错误在源码里读不出来，但有一类错误能读出来：**接错了**。
 * app.js 里 $('#foo') 指的是一个 HTML 里不存在的 id、用到的样式类没写、
 * 调了 api.js 里没有的函数 —— 这些都会在用户面前变成「点了没反应」。
 * 所以这里把三份文件的约定对齐检查一遍。
 *
 * 运行：node test/ui.test.js
 */

const fs = require('node:fs');
const path = require('node:path');
const { eq, ok, not, has, group, report } = require('./harness.js');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const html = read('public/index.html');
const css = read('public/css/styles.css');
const appJs = read('public/js/app.js');
const apiJs = read('public/js/api.js');

function idsInHtml() {
  const ids = new Set();
  for (const m of html.matchAll(/\bid="([^"]+)"/g)) ids.add(m[1]);
  return ids;
}

function idsUsedInApp() {
  const used = new Set();
  for (const m of appJs.matchAll(/\$\('#([A-Za-z0-9_-]+)'/g)) used.add(m[1]);
  for (const m of appJs.matchAll(/\$\$\('#([A-Za-z0-9_-]+)/g)) used.add(m[1]);
  return used;
}

(async function main() {
  console.log('DOM 接线');

  await group('app.js 用到的每个 id，HTML 里都有', () => {
    const ids = idsInHtml();
    const missing = [...idsUsedInApp()].filter((id) => !ids.has(id));
    eq(missing, [], '没有指空的 id');
    ok(idsUsedInApp().size > 20, `确实在用一批 id（${idsUsedInApp().size} 个）`);
  });

  /*
   * ★ 每个 id 只能出现一次。
   * 重复 id 是**最阴的一类「点了没反应」**：querySelector 只返回文档里第一个，
   * 代码以为拿到的是 A（比如改密码的 <form>），实际拿到的是 B（登录框的 <input>），
   * 于是调 .reset() 抛 TypeError，异常又恰好发生在「把弹窗显示出来」这行之前 ——
   * 页面不报错给人看，只有一个永远打不开的按钮。
   */
  await group('HTML 里没有重复 id，JS 引用的 id 全部唯一', () => {
    const counts = new Map();
    for (const m of html.matchAll(/\bid="([^"]+)"/g)) counts.set(m[1], (counts.get(m[1]) || 0) + 1);
    const dup = [...counts].filter(([, n]) => n > 1).map(([id, n]) => `#${id}×${n}`);
    eq(dup, [], '整份 HTML 没有重名 id');
    const jsIds = new Set([...idsUsedInApp(), ...[...read('public/js/auth.js').matchAll(/\$\('#([A-Za-z0-9_-]+)'\)/g)].map((m) => m[1])]);
    const dupUsed = [...jsIds].filter((id) => (counts.get(id) || 0) > 1);
    eq(dupUsed, [], 'JS 点名要用的 id 更是一个都不能重名');
  });

  await group('HTML 里几个关键的控件都在', () => {
    const ids = idsInHtml();
    ['prompt', 'optimize', 'generate', 'model-select', 'verify-model', 'ratio-group', 'style-group', 'quality-group', 'frames', 'empty', 'history-drawer', 'history-list', 'viewer', 'toast'].forEach(
      (id) => ok(ids.has(id), `#${id} 在`)
    );
  });

  await group('无障碍的基本件：lang / viewport / 焦点可见 / noscript', () => {
    has(html, 'lang="zh-CN"', '声明了中文');
    has(html, 'name="viewport"', '有 viewport');
    has(html, '<noscript>', '有 noscript 兜底');
    has(css, ':focus-visible', '键盘焦点有可见描边');
    has(css, 'prefers-reduced-motion', '尊重「减少动态效果」');
    const labels = [...html.matchAll(/<label[^>]*for="([^"]+)"/g)].map((m) => m[1]);
    ok(labels.includes('prompt'), '描述框有 label');
    ok(labels.includes('model-select'), '模型下拉有 label');
  });

  console.log('取数层接线');

  await group('app.js 调用的接口，api.js 里都定义了', () => {
    const apiNames = new Set();
    for (const m of apiJs.matchAll(/^\s{4}([a-zA-Z]+)\s*[:(]/gm)) apiNames.add(m[1]);
    for (const m of apiJs.matchAll(/^\s{6}([a-zA-Z]+)\(/gm)) apiNames.add(m[1]);
    const used = new Set();
    for (const m of appJs.matchAll(/\bApi\.([a-zA-Z]+)/g)) used.add(m[1]);
    const missing = [...used].filter((name) => !apiNames.has(name));
    eq(missing, [], '没有调用不存在的接口');
    ok(used.has('generate') && used.has('models') && used.has('optimize'), '出图 / 模型 / 优化三个主要接口都在用');
  });

  await group('接口路径与后端对得上', () => {
    has(apiJs, '/api/images/generate', '出图接口');
    has(apiJs, '/api/models', '模型接口');
    has(apiJs, '/api/prompt/optimize', '优化提示词接口');
    has(apiJs, '/api/history', '历史接口');
    has(apiJs, '/download', '下载接口');
    has(apiJs, 'encodeURIComponent', '拼 id 时做了编码');
    const server = read('server.js');
    has(server, "'/api/images/generate'", '服务端有出图路由');
    has(server, "'/api/prompt/optimize'", '服务端有优化提示词路由');
    has(server, 'action === \'download\'', '服务端有下载分支');
  });

  console.log('样式接线');

  await group('app.js 会生成的类名，样式里都有', () => {
    const classes = [
      'frame',
      'frame__perf',
      'frame__body',
      'frame__head',
      'frame__plate',
      'frame__engine',
      'frame__image',
      'frame__prompt',
      'frame__meta',
      'frame__note',
      'frame__actions',
      'frame--fresh',
      'frame--developing',
      'develop',
      'develop__sweep',
      'develop__label',
      'chip',
      'chip__meta',
      'seg',
      'hist',
      'hist__thumb',
      'hist__body',
      'hist__prompt',
      'hist__meta',
      'hist__actions',
      'toast',
      'toast--error',
      'toast--ok',
      'note--warn',
      'note--error',
      'note--ok',
      'pill--live',
      'pill--offline',
      'model__line',
      'size-preview',
    ];
    const missing = classes.filter((name) => !new RegExp('\\.' + name.replace(/[-_]/g, '[-_]') + '\\b').test(css));
    eq(missing, [], '没有漏写的样式');
  });

  await group('版面上那几个关键结构确实存在（相纸 / 齿孔 / 曝光台 / 抽屉 / 看大图）', () => {
    has(html, 'class="console"', '曝光台');
    has(html, 'class="sheet"', '相纸区');
    has(html, 'class="drawer"', '历史抽屉');
    has(html, 'class="viewer"', '看大图');
    has(css, 'repeating-linear-gradient', '齿孔 / 纸面纹理是渐变画出来的（没有外部图片依赖）');
    has(css, '--p700', '普鲁士蓝是变量，不是散落的硬编码色值');
  });

  console.log('安全与卫生');

  await group('前端里没有写死的 Key，脚本都是外链（没有内联事件）', () => {
    [html, appJs, apiJs, css].forEach((text, i) => {
      const label = ['index.html', 'app.js', 'api.js', 'styles.css'][i];
      ok(!/\bsk-[A-Za-z0-9_-]{16,}/.test(text), `${label} 里没有 sk- 密钥`);
      ok(!/\bhk-[A-Za-z0-9]{16,}/.test(text), `${label} 里没有 hk- 密钥`);
    });
    not(/\son[a-z]+\s*=\s*"/i.test(html), '没有 onclick= 这类内联事件');
    const scripts = [...html.matchAll(/<script[^>]*src="([^"]+)"/g)].map((m) => m[1]);
    eq(
      scripts,
      ['/lib/styles.js', '/lib/auth-rules.js', '/js/api.js', '/js/auth.js', '/js/app.js'],
      '外链脚本顺序对（两个共用模块最先，账号模块在 app 之前）'
    );
  });

  await group('页面不会去猜服务端逻辑（尺寸 / 提示词都以后端返回为准）', () => {
    has(appJs, 'Api.generate(', '出图走后端接口');
    ok(!appJs.includes('IMAGE_PREFERRED'), '没有把模型筛选规则复制到前端');
    ok(!appJs.includes('KNOWN_IMAGE_MODELS'), '也没有把兜底模型清单抄一份到前端');
    has(appJs, 'state.modelId || undefined', '模型是「选了才传」，让后端决定默认');
  });

  await group('尺寸表 / 提示词拼法是前后端同一份（styles.js 直接给浏览器用）', () => {
    has(html, '<script src="/lib/styles.js"></script>', '页面加载了共用的 styles.js');
    has(appJs, 'window.LanShaiStyles', '从共用模块取');
    has(appJs, 'Styles.listPresets()', '预设也来自共用模块，不跟后端要第二份');
    has(appJs, 'Styles.composePrompt(', '「最终提示词」预览用的是服务端同一个函数');
    has(appJs, 'Styles.sizeOf(', '尺寸也按共用表算');
    const styles = read('lib/styles.js');
    has(styles, 'globalThis.LanShaiStyles', 'styles.js 确实挂到了全局');
    has(styles, 'module.exports', '同时又给 Node 用');
    has(read('server.js'), "['/lib/styles.js'", '服务端只放行这一个 lib 文件');
  });

  await group('styles.js 在浏览器环境里也能跑（没有 module 变量、不靠 Node）', () => {
    const vm = require('node:vm');
    const source = read('lib/styles.js');
    const sandbox = {};
    vm.createContext(sandbox);
    vm.runInContext(source, sandbox, { filename: 'styles.js' });
    ok(Boolean(sandbox.LanShaiStyles), '挂到了全局');
    eq(typeof sandbox.LanShaiStyles.composePrompt, 'function', '拼提示词的函数在');
    eq(sandbox.LanShaiStyles.sizeOf('16:9', '2K'), '2048x1152', '尺寸算得出');
    has(
      sandbox.LanShaiStyles.composePrompt('一只猫', 'photo', '1024x1024'),
      'photorealistic',
      '拼出来的和服务端一致'
    );
  });

  await group('「没存到本地」的图也能显示（别让已经付过钱的图消失）', () => {
    const app = read('public/js/app.js');
    const server = read('server.js');
    has(app, 'function imageSrc(', '有一个统一的取图地址函数');
    has(app, 'function isRemoteOnly(', '能判断这张有没有落到本地');
    has(app, "'打开原图'", '按钮文案跟着变，不假装能下载');
    has(app, 'out.remoteOnly', '出图返回 remoteOnly 时界面单独提示');
    has(server, 'remoteOnly', '服务端会把这个标记回给界面');
    has(server, 'remote_only', '下载接口单独给出原因码');
    has(server, '没存到本地', '备注里说清为什么没存下来');
  });

  await group('后来的几件事都接好线了（改图 / 配方 / 社区 / 放大）', () => {
    const need = [
      'preset-group',
      'save-preset',
      'edit-bar',
      'edit-source',
      'edit-source-note',
      'edit-cancel',
      'pick-source',
      'source-file',
      'open-community',
      'community-drawer',
      'community-list',
      'community-sort',
      'community-total',
      'community-empty',
      'community-count',
      'share-dialog',
      'share-form',
      'share-thumb',
      'share-author',
      'share-note',
      'share-hide-prompt',
      'share-submit',
      'viewer-stage',
      'zoom-in',
      'zoom-out',
      'zoom-fit',
      'zoom-actual',
      'zoom-level',
      'viewer-edit',
      'viewer-share',
    ];
    const have = idsInHtml();
    eq(need.filter((id) => !have.has(id)), [], '新加的控件都在 HTML 里');

    has(apiJs, 'edit: (payload)', '取数层有改图接口');
    has(apiJs, 'savedPresets', '取数层有预设接口');
    has(apiJs, 'community', '取数层有社区接口');
    has(apiJs, '/api/images/edit', '改图打的是这个路由');
    has(apiJs, '/api/presets/saved', '预设用的是这个路由');

    has(appJs, 'function enterEditMode(', '有进入改图的入口');
    has(appJs, 'sourceB64', '本地图片改图走 base64');
    has(appJs, 'function applyPreset(', '配方能一键套用');
    has(appJs, 'function openShare(', '能分享');
    has(appJs, 'function toggleLike(', '能点赞');
    has(appJs, 'function remix(', '能把别人的提示词拿来改');
    has(appJs, 'function zoomActual(', '有 1:1 看细节');
    has(appJs, 'wheel', '滚轮缩放');
    has(appJs, 'pointerdown', '拖动平移');
    has(appJs, '#share=', '支持分享深链');

    // 批量已经拆掉：界面上不该再有张数这一组，代码里也不该再往上带 n
    not(html.includes('count-group'), '没有「张数」那一组按钮了');
    not(/\bstate\.n\b/.test(appJs), '前端状态里没有 n 了');
    not(html.includes('一次出几张'), '文案里不再承诺一次多张');

    // 这些新块的样式也得在
    const classes = ['editbar', 'chip--preset', 'chip__x', 'badge--edit', 'badge--shared', 'card', 'like', 'dialog', 'viewer__stage', 'viewer__zoom'];
    eq(
      classes.filter((name) => !new RegExp('\\.' + name.replace(/[-_]/g, '[-_]') + '\\b').test(css)),
      [],
      '新加的类名都有样式'
    );
  });

  await group('两个抽屉都能拖宽、各自滚动、标题栏不挤按钮', () => {
    // 1. 把手：两个抽屉各一个，够 tab 到（键盘也能调）
    eq((html.match(/data-grip="/g) || []).length, 2, '历史和社区各有一个拖宽把手');
    has(html, 'data-grip="history"', '历史抽屉有把手');
    has(html, 'data-grip="community"', '社区抽屉有把手');
    ok(/data-grip="history"[\s\S]{0,240}tabindex="0"/.test(html), '把手可以 Tab 到（键盘能调）');

    // 2. 滚动：社区列表也要拿到「自己滚」的类，否则滚的是整页
    ok(
      /id="community-list" class="[^"]*\bcards\b[^"]*\bdrawer__list\b|id="community-list" class="[^"]*\bdrawer__list\b[^"]*\bcards\b/.test(html),
      '社区列表同时带 cards 和 drawer__list（列表自己滚，标题不动）'
    );
    has(css, 'grid-template-rows: 100%', '抽屉行高钉死一屏：内容再长也不会把标题顶走');
    has(css, 'overflow: hidden', '面板自己不留溢出');

    // 3. 宽度可调：变量 + 默认值 + 社区更宽 + 窄屏收掉把手
    has(css, '--drawer-w:', '宽度是一个变量');
    has(css, '.drawer--wide', '社区用一个更宽的默认值');
    has(css, '.drawer__grip', '把手有样式');
    has(css, 'col-resize', '把手是「可拖宽」的光标');
    ok(/@media \(max-width: 720px\)[\s\S]*\.drawer__grip\s*\{[\s\S]*display: none/.test(css), '窄屏收掉把手（一整屏时拖宽度没意义）');

    // 4. 「关闭」不再被挤成竖排
    ok(/\.drawer__head \.btn\s*\{[^}]*white-space:\s*nowrap/.test(css), '标题栏里的按钮不换行');
    ok(/\.drawer__head > div\s*\{[^}]*min-width:\s*0/.test(css), '让标题那半边先让位，而不是挤按钮');

    // 5. 前端真的接上了：拖、存、恢复、双击回默认
    has(appJs, 'function bindDrawerResize(', '有拖宽的绑定');
    has(appJs, 'function restoreDrawerWidths(', '打开页面时恢复上次的宽度');
    has(appJs, 'lan-shai:drawer-w:', '宽度记在本地（键名带前缀，不跟别的设置打架）');
    has(appJs, "grip.addEventListener('dblclick'", '双击恢复默认');
    has(appJs, 'ArrowLeft', '键盘也能调宽度');
    has(appJs, '--drawer-w', '宽度通过 CSS 变量落到样式上');
  });

  await group('曝光台自己滚、配方描述是替换、删配方回初始、社区分页', () => {
    // 1. 曝光台独立滚动 + 曝光按钮常驻底部
    eq(idsInHtml().has('generate'), true, '曝光按钮还在');
    has(html, 'class="expose-dock"', '曝光按钮那一块有专用容器');
    ok(/\.expose-dock\s*\{[^}]*position:\s*sticky[^}]*bottom:\s*0/.test(css), '按钮块贴在曝光台底部（永远够得着）');
    const consoleBlock = (css.match(/\.console \{[\s\S]*?\n\}/) || [''])[0];
    has(consoleBlock, 'overflow-y: auto', '曝光台自己滚');
    has(consoleBlock, 'max-height', '高度封在视口内');
    not(consoleBlock.includes('::before'), '顶部那道渐变换成了背景层，不随内容滚走');

    // 2. 配方描述：替换而不是追加
    has(appJs, 'function applyPreset(', '套用配方的入口在');
    ok(/box\.value = nextText/.test(appJs), '配方自带描述时是「换掉」，不是往后接');
    not(/box\.value = `\$\{current\}/.test(appJs), '不再把新配方拼在旧描述后面');
    has(appJs, 'state.presetText', '记得住「这段字是配方填的」还是用户自己写的');
    has(appJs, "extra: $('#prompt').value.trim()", '存配方时把画面描述也一起存下来');
    has(appJs, 'function resetConsoleToInitial(', '有一键还原初始状态的函数');
    ok(/resetConsoleToInitial\(\);/.test(appJs), '删掉正在用的配方时会调它');
    has(appJs, "state.activePresetId = ''", '还原时清掉选中态');
    has(appJs, 'updatePromptCount();', '描述清空后字数也跟着回 0');

    // 3. 社区分页
    has(html, 'id="community-pager"', '社区抽屉里有分页条');
    has(appJs, 'function renderCommunityPager(', '分页条会渲染');
    has(appJs, "state.community.sort, page", '翻页保留当前排序');
    has(appJs, 'offset:', '取数据时带上 offset');
    has(apiJs, "q.set('offset'", '取数层把 offset 传下去');
    has(appJs, 'out.recordIds', '「已分享」小标认全量 id，不只看当前页');
    has(css, '.pager', '分页条有样式');
    // 注意：文件里有两处出现 `.cards`（滚动条那一组选择器也带它），
    // 所以按「含 grid-template-columns 的那一块」找真正的栅格规则
    const cardsBlock =
      (css.match(/\.cards \{[\s\S]*?\n\}/g) || []).find((block) => block.includes('grid-template-columns')) || '';
    ok(cardsBlock.length > 0, '找得到 .cards 的栅格规则');
    has(cardsBlock, 'align-content: start', '卡片行高按内容走、不拉伸（装不下就滚，不压图）');
    has(cardsBlock, 'overflow-y: auto', '列表自己能滚');
    ok(/\.card__image \{[\s\S]*?max-height/.test(css), '单列很宽时一张图也不会顶掉整屏');

    /*
     * 一页几张：**不许写死**。抽屉能拖宽拖窄，页大小要按实际宽度算出来
     * （列数 × 两行），默认宽度下正好 4 张。
     */
    not(/pageSize:\s*\d/.test(appJs), 'app.js 里没有写死的每页张数');
    not(/pageSize \|\|\s*\d/.test(appJs), '也没有「兜底数字」这第二份来源');
    has(appJs, 'function communityPageSizeNow(', '每页张数由当前宽度算出来');
    has(appJs, 'Styles.communityPageSizeForColumns(', '算法在共用的 styles.js 里');
    has(appJs, 'gridTemplateColumns', '直接读「浏览器实际排了几列」');
    has(appJs, 'ResizeObserver', '盯着列表尺寸变化（拖动 / 打开 / 窗口缩放都不会漏）');
    has(appJs, 'function watchCommunityGrid(', '观察器只在一处挂');
    ok(
      (appJs.match(/watchCommunityGrid\(\)/g) || []).length >= 2,
      '启动时挂一次，打开抽屉时再挂一次（刚可见时才量得准）'
    );
    has(appJs, 'function syncCommunityPageSize(', '尺寸变了会重算（变了才重取）');
    has(appJs, '每页 ${pageSize} 张', '分页条上直接写出「每页几张」，一眼能看出有没有跟着宽度变');
    has(read('lib/styles.js'), 'function communityPageSize(', 'styles.js 里有个纯函数');
    has(read('lib/styles.js'), 'COMMUNITY_GRID', '栅格参数也是常量');

    /*
     * 界面按 196 / 16 算列数，CSS 也按同一套排 —— 这两处一旦不一致，
     * 「一页几张」就和实际排出来的列数对不上（会留半排空位）。对着 CSS 校一遍。
     */
    const grid = require('../lib/styles.js').COMMUNITY_GRID;
    has(css, `minmax(${grid.minCard}px, 1fr)`, `CSS 的卡片最小宽度是 ${grid.minCard}px`);
    has(css, `gap: ${grid.gap}px`, `CSS 的卡片间距是 ${grid.gap}px`);
  });

  await group('复查补的三处：历史截断要说清楚、快捷键不误触发、优化残留要清', () => {
    // 1. 历史「说得数字」和「画的张数」不一致时，要在抽屉里讲明白
    has(html, 'id="history-note"', '历史抽屉里有说明位');
    has(appJs, 'const HISTORY_LIMIT', '一次取多少条是个常量');
    has(appJs, 'Api.history.list({ limit: HISTORY_LIMIT })', '出图相纸按这个常量取');
    not(/Api\.history\.list\(\{ limit: \d+ \}\)/.test(appJs), '不再写死取多少条');
    has(appJs, 'function syncHistoryNote(', '说明文案统一在一处算');
    // 这个数不能超过服务端 list 的上限（lib/store.js），否则永远取不满
    const limitConst = Number((/const HISTORY_LIMIT = (\d+)/.exec(appJs) || [])[1]);
    const storeCss = read('lib/store.js');
    const serverMax = Number((/clampInt\(q\.limit, 1, (\d+),/.exec(storeCss) || [])[1]);
    ok(limitConst > 0 && limitConst <= serverMax, `HISTORY_LIMIT=${limitConst} ≤ 服务端上限 ${serverMax}`);

    // 2. 浮层开着时 Ctrl+Enter 不能开始（要花钱的）出图
    has(appJs, 'function anyOverlayOpen(', '有一个「有没有浮层开着」的判断');
    ok(
      /if \(anyOverlayOpen\(\)\) return;/.test(appJs),
      'Ctrl+Enter 生成前先看有没有浮层'
    );
    has(appJs, '#share-dialog', '浮层里包含分享框');

    // 3. 「优化提示词」的还原按钮，在描述被整段换掉时要收起来
    has(appJs, 'function clearOptimizeState(', '有清优化状态的函数');
    eq(
      (appJs.match(/clearOptimizeState\(\);/g) || []).length >= 3,
      true,
      '套配方 / 还原初始 / 拿来改 都会清'
    );
  });

  await group('账号：入口、对话框、按人隔离的界面表现都接上了', () => {
    // 页头入口
    has(html, 'id="account-chip"', '页头有账号小章');
    has(html, 'id="account-name"', '小章上写着名字');
    has(html, 'id="account-avatar"', '首字母头像');

    // 对话框要的控件都在
    ['auth-dialog', 'auth-form', 'auth-name', 'auth-password', 'auth-submit', 'auth-tab-login', 'auth-tab-register', 'auth-logout', 'auth-recovery', 'auth-recovery-code', 'auth-note', 'auth-current'].forEach(
      (id) => eq(idsInHtml().has(id), true, `#${id} 在 HTML 里`)
    );

    /*
     * 两种视图必须**分成两块**：登录框和「我的账号」混在一起、靠逐个 hidden 控制，
     * 才会出现「已经登录了还摆着登录框、还能再登一次」这种状态。
     */
    ['auth-signed-out', 'auth-signed-in', 'auth-password-form'].forEach((id) =>
      eq(idsInHtml().has(id), true, `#${id} 在 HTML 里`)
    );
    has(html, 'id="auth-signed-in" class="auth__block" hidden', '账号面板默认藏着');
    /*
     * 改密码必须是**独立且唯一**的 form：它以前和登录框的 #auth-password 输入框撞了 id，
     * querySelector 只返回文档里第一个（那个 input），于是 dialog.hidden=false 之前就抛
     * TypeError —— 用户看到的正是「点头像没任何反应」。
     */
    has(html, '<form id="auth-change-form"', '改密码是独立的 form（能 reset、回车能提交）');
    has(appJs, "const pwForm = $('#auth-change-form')", 'app.js 接的是改密码那个 form');
    has(read('public/js/auth.js'), "'#auth-change-form'", 'auth.js 重置的也是改密码那个 form');
    has(appJs, "pwForm.addEventListener('submit'", '改密码的回车走 form submit');
    // 「该显示哪一块」只在一处决定
    const authModule = read('public/js/auth.js');
    has(authModule, 'function renderMode(', 'auth.js 里有一处统一的视图切换');
    has(authModule, "outBlock.hidden = signedIn", '登录了就把登录框藏起来');
    has(authModule, "inBlock.hidden = !signedIn", '没登录就把账号面板藏起来');

    // 取数层：五条账号接口 + 认领
    has(apiJs, '/api/auth/me', 'me');
    has(apiJs, '/api/auth/register', '注册');
    has(apiJs, '/api/auth/login', '登录');
    has(apiJs, '/api/auth/logout', '退出');
    has(apiJs, '/api/auth/password', '改密码');
    has(apiJs, '/api/history/claim', '认领本机作品');

    // 账号模块：规则用共用那份，成功后要通知界面重取
    const authJs = read('public/js/auth.js');
    has(authJs, 'LanShaiAuthRules', '合法性用的是共用规则（前端先挡一道）');
    has(authJs, 'function refresh(', '能问「我是谁」');
    has(authJs, 'function onChange(', '能登记「账号变了」的回调');
    has(authJs, 'Rules.avatarView(', '头像怎么画也问共用规则（颜色按名字算，不存）');

    // 界面侧：只给自己的分享显示「撤下」、认领入口、分享前确认归属
    has(appJs, 'entry.mine === false', '别人的分享不显示「撤下」');
    has(appJs, 'data-claim-local', '抽屉里有「认领本机作品」');
    has(appJs, 'function onAccountChanged(', 'app.js 也接了账号变化');
    ok(
      /loadHistory\(\);\s*loadPresets\(\);\s*loadCommunity\(/.test(appJs),
      '换账号后历史 / 配方 / 社区都重取（不留上一个账号的残影）'
    );
    has(appJs, 'Auth.refresh()', '启动时先问「我是谁」再取数据');

    // 服务端：按主人取用的入口只有一个
    const server = read('server.js');
    has(server, 'function scopeOf(', '取数据统一走 scopeOf(req)');
    has(server, 'function ownerOf(', '主人是「登录账号 id 或 local」');
    has(server, 'function currentUser(', '能认出当前登录的人');
    ok(
      (server.match(/scope\.(list|get|create|remove|clear|stats)\(/g) || []).length >= 4,
      '历史那几条路都走 scope'
    );
    has(server, '/api/history/claim', '认领接口');
  });

  await group('改密码 / 重置密码要有显性成功反馈；删分享过的图要说清后果', () => {
    // 1. 成功条：一块单独的、能滚进视野的地方，而不是一行小字
    has(html, 'id="auth-success"', '对话框里有专门的「成功」位置');
    has(css, '.auth__success', '成功条有样式（和红色错误分开）');
    const authJs = read('public/js/auth.js');
    has(authJs, 'function setSuccess(', '有统一的成功提示入口');
    ok(/state\.done = Boolean\(state\.success\)/.test(authJs), '成功之后主按钮变成「好了」');
    ok(/if \(state\.done\) \{\s*close\(\);/.test(authJs), '点「好了」只是关闭，不会再提交一次');
    has(authJs, "btn.textContent = state.done ? '好了'", '按钮文案跟着成功态走');
    ok(/setSuccess\('密码改好了/.test(authJs), '改密码成功会说出来');
    // 重置密码不能关掉对话框 —— 新的恢复码只出现一次
    const recoverBlock = (authJs.match(/async function recoverSubmit[\s\S]*?\n  \}/) || [''])[0];
    ok(!/await refresh\(\);\s*close\(\);/.test(recoverBlock), '重置成功后不立刻关闭（否则新恢复码看不到）');
    has(recoverBlock, 'setSuccess(', '重置成功也有显性提示');
    has(recoverBlock, 'showRecovery(', '并把新恢复码摆出来');

    // 2. 删除已分享的图：删除 + 一起撤下，并且**说在前面**
    has(appJs, 'const shared = state.sharedRecordIds.has(id)', '删之前先看这张是不是挂着');
    has(appJs, '从社区展墙撤下', '确认框里写明会一起撤下');
    has(appJs, '去社区里点「撤下」', '并给出「只想撤下」的那条路');
    has(appJs, '并从社区展墙撤下了这条分享', '删完的 toast 也说清撤下了');
  });

  report('ui');
})();
