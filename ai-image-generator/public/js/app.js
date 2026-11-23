/*!
 * 蓝晒 · AI 图片生成器 —— 界面逻辑（app.js）
 *
 * 一条主线：写下画面 → （可选）优化提示词 → 选画幅 / 风格 / 画质 → 曝光
 *          → 相纸上的小样显影 → 自动存档 → 随时下载。
 *
 * 这里只做「把状态画到界面上」和「把点击变成请求」两件事，
 * 提示词怎么拼、尺寸怎么换、模型能不能用，都以服务端为准 —— 界面不重复实现一遍。
 */
(function () {
  'use strict';

  const Api = window.LanShai;
  const Styles = window.LanShaiStyles;
  // 账号模块是可选的：它挂了也不该把出图带下水（下面所有 Auth.xxx 都先判断）
  const Auth = window.LanShaiAuth || null;
  if (!Api || !Styles) {
    console.error('styles.js / api.js 没有加载成功，界面无法工作');
    return;
  }

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const PREF_KEY = 'lan-shai:prefs';
  // 一次从服务端取多少条历史（服务端 list 的上限就是 200）；取不完时界面会说明「只显示最近 N 张」
  const HISTORY_LIMIT = 200;

  const state = {
    presets: null,
    models: null,
    engine: null,
    ratio: '1:1',
    tier: '1K',
    styleId: 'photo',
    quality: 'medium',
    modelId: '',
    busy: false,
    optimizing: false,
    optimizedFrom: '',
    records: [],
    byId: new Map(),
    plates: new Map(),
    nextPlate: 1,
    viewer: null,
    lastFocus: null,
    // 改图：source = {kind:'record'|'file', id, file, dataUrl, label}
    source: null,
    // 印相配方（内置 + 自己存的）
    recipes: { builtin: [], saved: [] },
    activePresetId: '',
    // 上一次由配方填进「画面描述」的那段词：用来判断框里的字是配方填的还是用户自己写的
    presetText: '',
    // 本机那一桶里还有几张没归属账号（登录后才会有值，抽屉里据此给「认领」入口）
    localCount: 0,
    // 社区（一页几张按抽屉实际宽度算：能排几列 × 两行，见 communityPageSizeNow()）
    // pageSize 先留 null：第一次量出来之前没有「张数」这个概念
    community: { sort: 'new', items: [], total: 0, page: 1, pageSize: null },
    shareRecord: null,
    sharedRecordIds: new Set(),
    // 看大图的缩放
    zoom: { scale: 1, x: 0, y: 0, mode: 'fit' },
  };

  /* ── 小工具 ───────────────────────────────────────────── */

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function formatTime(ts) {
    const d = new Date(Number(ts) || Date.now());
    return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(0) + ' KB';
    return (n / 1024 / 1024).toFixed(1) + ' MB';
  }

  function sizeLabel(size) {
    const parsed = Styles.parseSize(String(size || ''));
    return parsed ? `${parsed.width} × ${parsed.height}` : String(size || '');
  }

  function ratioOf(size) {
    const parsed = Styles.parseSize(String(size || ''));
    return parsed ? (parsed.width / parsed.height).toFixed(4) : '1';
  }

  function debounce(fn, ms) {
    let timer = 0;
    return function run(...args) {
      clearTimeout(timer);
      timer = setTimeout(() => fn.apply(null, args), ms);
    };
  }

  function loadPrefs() {
    try {
      const raw = window.localStorage.getItem(PREF_KEY);
      if (!raw) return {};
      const data = JSON.parse(raw);
      return data && typeof data === 'object' ? data : {};
    } catch {
      return {};
    }
  }

  function savePrefs() {
    try {
      window.localStorage.setItem(
        PREF_KEY,
        JSON.stringify({
          ratio: state.ratio,
          tier: state.tier,
          styleId: state.styleId,
          quality: state.quality,
          modelId: state.modelId,
        })
      );
    } catch {
      /* 隐私模式下写不了，不影响使用 */
    }
  }

  function toast(message, kind, ms) {
    const el = $('#toast');
    el.textContent = message;
    el.className = 'toast' + (kind ? ` toast--${kind}` : '');
    el.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => {
      el.hidden = true;
    }, ms || 4200);
  }

  function setNote(sel, text, kind) {
    const el = $(sel);
    if (!el) return;
    el.textContent = text || '';
    el.className = 'note' + (kind ? ` note--${kind}` : '');
    el.hidden = !text;
  }

  /* ── 画面描述 ─────────────────────────────────────────── */

  function currentPrompt() {
    return $('#prompt').value.trim();
  }

  function updatePromptCount() {
    const n = $('#prompt').value.length;
    $('#prompt-count').textContent = `${n} / 2000`;
  }

  function selectedStyle() {
    const list = (state.presets && state.presets.styles) || [];
    return list.find((s) => s.id === state.styleId) || list[0] || { id: 'photo', label: '摄影写实', en: '' };
  }

  function requestedSize() {
    return Styles.sizeOf(state.ratio, state.tier) || '1024x1024';
  }

  function selectedModel() {
    const list = (state.models && state.models.image) || [];
    return list.find((m) => m.id === state.modelId) || null;
  }

  /** 与服务端同一个函数拼（styles.js 前后端共用），预览不会和发出去的对不上 */
  function composeFinalPrompt() {
    return Styles.composePrompt(currentPrompt(), state.styleId, requestedSize());
  }

  function syncFinalPrompt() {
    const text = composeFinalPrompt();
    $('#final-prompt').textContent = text || '（还没写描述）';
  }

  /* ── 选择器 ───────────────────────────────────────────── */

  function chipButton(label, meta, pressed, onPick) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'chip';
    btn.setAttribute('aria-pressed', String(Boolean(pressed)));
    btn.innerHTML = `<span>${esc(label)}</span>${meta ? `<span class="chip__meta">${esc(meta)}</span>` : ''}`;
    btn.addEventListener('click', onPick);
    return btn;
  }

  function segButton(label, pressed, onPick, title) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'seg';
    btn.textContent = label;
    if (title) btn.title = title;
    btn.setAttribute('aria-pressed', String(Boolean(pressed)));
    btn.addEventListener('click', onPick);
    return btn;
  }

  function renderChoosers() {
    const presets = state.presets;
    if (!presets) return;

    const ratioGroup = $('#ratio-group');
    ratioGroup.innerHTML = '';
    presets.ratios.forEach((row) => {
      const btn = chipButton(row.label, row.ratio, row.ratio === state.ratio, () => {
        state.ratio = row.ratio;
        afterChoice();
      });
      btn.title = `${row.label} ${row.ratio} · ${sizeLabel(row.sizes[state.tier])}`;
      ratioGroup.appendChild(btn);
    });

    const tierGroup = $('#tier-group');
    tierGroup.innerHTML = '';
    presets.tiers.forEach((tier) => {
      tierGroup.appendChild(
        segButton(tier, tier === state.tier, () => {
          state.tier = tier;
          afterChoice();
        }, `${tier} 清晰度`)
      );
    });

    const styleGroup = $('#style-group');
    styleGroup.innerHTML = '';
    presets.styles.forEach((style) => {
      const btn = chipButton(style.label, '', style.id === state.styleId, () => {
        state.styleId = style.id;
        afterChoice();
      });
      btn.title = style.hint || style.label;
      styleGroup.appendChild(btn);
    });

    const qualityGroup = $('#quality-group');
    qualityGroup.innerHTML = '';
    presets.qualities.forEach((q) => {
      qualityGroup.appendChild(
        segButton(q.label, q.id === state.quality, () => {
          state.quality = q.id;
          afterChoice();
        }, q.note)
      );
    });

    renderPresets();
  }

  /** 优化过的痕迹一起清掉（「还原原文」按钮 + 记住的原文） */
  function clearOptimizeState() {
    state.optimizedFrom = '';
    const revert = $('#revert-prompt');
    if (revert) revert.hidden = true;
    setNote('#optimize-note', '');
  }

  /* ── 印相配方（预设） ─────────────────────────────────── */

  function renderPresets() {
    const group = $('#preset-group');
    if (!group) return;
    group.innerHTML = '';
    const all = (state.recipes.builtin || []).concat(state.recipes.saved || []);
    if (!all.length) return;
    all.forEach((preset) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'chip chip--preset';
      btn.dataset.presetId = preset.id;
      btn.setAttribute('aria-pressed', String(preset.id === state.activePresetId));
      btn.title = preset.note || `${preset.styleId} · ${preset.ratio} · ${preset.tier} · 画质 ${preset.quality}`;
      btn.innerHTML =
        `<span>${esc(preset.name)}</span>` +
        (preset.builtin ? '' : `<span class="chip__x" data-preset-remove="${esc(preset.id)}" role="button" aria-label="删除这个预设">×</span>`);
      group.appendChild(btn);
    });
  }

  /**
   * 套用一个配方：风格 / 画幅 / 清晰度 / 画质 / 模型 + 描述。
   *
   * 描述是**替换**不是追加：配方自带的那段词就是这张图的描述；点第二个配方还留着
   * 上一个配方的词，拼出来的提示词既不干净、也说不清是谁的。
   * 具体怎么换由 Styles.nextPresetPrompt() 决定（纯函数，有测试钉着）：
   * 配方有描述就用它的；没有描述而框里正好是上一套配方填的，就清空；
   * 框里是用户自己打的字，就不动。
   */
  function applyPreset(preset) {
    if (!preset) return;
    state.styleId = preset.styleId;
    state.ratio = preset.ratio;
    state.tier = preset.tier;
    state.quality = preset.quality;
    if (preset.model) state.modelId = preset.model;

    const box = $('#prompt');
    const applied = String(preset.extra || '').trim();
    const hadInjected = Boolean(String(state.presetText || '').trim());
    const nextText = Styles.nextPresetPrompt(box.value, state.presetText, preset.extra);
    box.value = nextText;
    // 描述被整段换掉了：「还原成优化前那句」已经没有意义，按钮跟着收掉
    clearOptimizeState();
    state.presetText = applied;
    state.activePresetId = preset.id;
    updatePromptCount();
    renderChoosers();
    syncSelectionUi();
    renderPresets();
    updateSizeLine();
    syncFinalPrompt();
    savePrefs();
    const message = applied
      ? `已套用「${preset.name}」，描述也换成了这套配方的`
      : hadInjected && !nextText
        ? `已套用「${preset.name}」，描述已清空（这套配方没有预设描述）`
        : `已套用「${preset.name}」（你的描述保留）`;
    toast(message, 'ok', 3200);
  }

  async function loadPresets() {
    try {
      const out = await Api.savedPresets.list();
      state.recipes = { builtin: out.builtin || [], saved: out.saved || [] };
      renderPresets();
    } catch (err) {
      toast('预设读不了：' + err.message, 'error', 6000);
    }
  }

  async function saveCurrentPreset() {
    const name = window.prompt('给这组设置起个名字（例如：我的夜景）', '');
    if (!name) return;
    try {
      const out = await Api.savedPresets.save({
        preset: {
          name,
          styleId: state.styleId,
          ratio: state.ratio,
          tier: state.tier,
          quality: state.quality,
          model: state.modelId,
          // 描述也算配方的一部分：存下来，套用时才能「一键回到那组设置」
          extra: $('#prompt').value.trim(),
        },
      });
      state.recipes = { builtin: out.builtin || [], saved: out.saved || [] };
      renderPresets();
      toast(out.replaced ? `已更新「${name}」` : `已存下「${name}」`, 'ok');
    } catch (err) {
      toast(err.message || '预设没存成', 'error', 6000);
    }
  }

  async function removePreset(id) {
    try {
      const out = await Api.savedPresets.remove(id);
      state.recipes = { builtin: out.builtin || [], saved: out.saved || [] };
      // 删掉的正是当前选中的那套：把曝光台还原成初始状态。
      // 否则会留下一副「配方已经没了、但它设的画幅/描述还在」的半截样子，
      // 看的人会以为还有一套配方在生效。
      if (state.activePresetId === id) {
        resetConsoleToInitial();
        toast('已删除这套配方，曝光台已还原成初始设置', 'ok', 3600);
      } else {
        toast('已删除这个预设', 'ok', 2400);
      }
      renderPresets();
    } catch (err) {
      toast(err.message || '删不掉', 'error', 5000);
    }
  }

  /** 曝光台回到「刚打开页面」的样子：空描述 + 默认画幅 / 清晰度 / 风格 / 画质 */
  function resetConsoleToInitial() {
    const preset = state.presets || {};
    state.activePresetId = '';
    state.presetText = '';
    state.ratio = preset.defaultRatio || '1:1';
    state.tier = preset.defaultTier || '1K';
    state.styleId = preset.defaultStyle || 'photo';
    state.quality = preset.defaultQuality || 'medium';
    const box = $('#prompt');
    box.value = '';
    clearOptimizeState();
    updatePromptCount();
    renderChoosers();
    syncSelectionUi();
    updateSizeLine();
    syncFinalPrompt();
    savePrefs();
  }

  /** 只刷新「选中的是哪个」的视觉状态（不重建 DOM） */
  function syncSelectionUi() {
    if (!state.presets) return;
    $$('#ratio-group .chip').forEach((btn, i) => {
      btn.setAttribute('aria-pressed', String(state.presets.ratios[i].ratio === state.ratio));
    });
    $$('#tier-group .seg').forEach((btn, i) => {
      btn.setAttribute('aria-pressed', String(state.presets.tiers[i] === state.tier));
    });
    $$('#style-group .chip').forEach((btn, i) => {
      btn.setAttribute('aria-pressed', String(state.presets.styles[i].id === state.styleId));
    });
    $$('#quality-group .seg').forEach((btn, i) => {
      btn.setAttribute('aria-pressed', String(state.presets.qualities[i].id === state.quality));
    });
  }

  function afterChoice() {
    state.activePresetId = '';
    syncSelectionUi();
    renderPresets();
    updateSizeLine();
    syncFinalPrompt();
    savePrefs();
  }

  function updateSizeLine() {
    const size = requestedSize();
    $('#size-preview').textContent = sizeLabel(size);
    const model = selectedModel();
    const rule = model && model.sizeRule;
    if (rule && rule.kind === 'fixed') {
      setNote('#size-note', `${model.id} 只有固定几档尺寸：${rule.allowed.map(sizeLabel).join(' / ')}。按下曝光会就近换成最接近的一档，界面上会写明换成了哪个。`, 'warn');
    } else {
      setNote('#size-note', '');
    }
    const quality = (state.presets.qualities || []).find((q) => q.id === state.quality);
    setNote('#quality-note', quality ? `当前：${quality.label} —— ${quality.note}` : '');
  }

  /* ── 模型 ─────────────────────────────────────────────── */

  function renderModels() {
    const select = $('#model-select');
    const info = state.models;
    select.innerHTML = '';

    if (!info || !info.live) {
      const option = document.createElement('option');
      option.value = '';
      option.textContent = '离线显影引擎';
      select.appendChild(option);
      select.disabled = true;
      state.modelId = '';
      $('#verify-model').disabled = true;
      $('#model-line').textContent = (state.engine && state.engine.note) || '未接入上游模型，正在用离线显影引擎出图';
      $('#model-line').className = 'model__line mono note--warn';
      return;
    }

    select.disabled = false;
    $('#verify-model').disabled = false;

    const usable = (info.image || []).filter((m) => m.state !== 'unavailable');
    const blocked = (info.image || []).filter((m) => m.state === 'unavailable');

    if (!usable.length && !blocked.length) {
      const option = document.createElement('option');
      option.value = '';
      option.textContent = '没有认出来能出图的模型';
      select.appendChild(option);
      select.disabled = true;
    }

    usable.forEach((model) => {
      const option = document.createElement('option');
      option.value = model.id;
      option.textContent = `${model.id}${model.state === 'verified' ? ' · 已验证' : ' · 待检测'}`;
      select.appendChild(option);
    });

    if (blocked.length) {
      const group = document.createElement('optgroup');
      group.label = `检测没通过（${blocked.length}）`;
      blocked.forEach((model) => {
        const option = document.createElement('option');
        option.value = model.id;
        option.textContent = `${model.id} · 调不通`;
        option.title = model.note || '';
        option.disabled = true;
        group.appendChild(option);
      });
      select.appendChild(group);
    }

    const keep = state.modelId && usable.some((m) => m.id === state.modelId) ? state.modelId : null;
    const preferred =
      keep ||
      (info.current && usable.some((m) => m.id === info.current) ? info.current : '') ||
      (usable[0] ? usable[0].id : '');
    state.modelId = preferred;
    select.value = preferred;

    const counts = info.counts || {};
    const parts = [];
    if (info.source === 'upstream') {
      parts.push(`上游 ${counts.all} 个模型`);
      parts.push(`能出图 ${counts.image} 个`);
    } else if (info.source === 'known') {
      parts.push('账号列表里没认出能出图的模型');
      parts.push(`先按平台文档列 ${counts.image} 个`);
    }
    parts.push(`已验证 ${counts.verified || 0} 个`);
    if (counts.unavailable) parts.push(`调不通 ${counts.unavailable} 个`);
    if (info.chat && info.chat.model) {
      parts.push(`优化提示词用 ${info.chat.model}${info.chat.verified ? '' : '（未实测）'}`);
    }
    $('#model-line').textContent = parts.join(' · ') + (info.note ? ` —— ${info.note}` : '');
    $('#model-line').className = 'model__line mono' + (info.error ? ' note--warn' : '');

    updateSizeLine();
  }

  function renderEngine() {
    const engine = state.engine || {};
    const badge = $('#engine-badge');
    const live = Boolean(engine.live);
    badge.className = 'pill ' + (live ? 'pill--live' : 'pill--offline');
    badge.textContent = live ? '上游出图' : '离线显影';
    badge.title = live ? `上游：${engine.baseUrl}（Key 来自 ${engine.keyFrom}）` : engine.note || '';
  }

  async function refreshModels(force) {
    try {
      const info = await Api.models(force);
      state.models = info;
      renderModels();
      return info;
    } catch (err) {
      state.models = { ok: false, live: (state.engine && state.engine.live) || false, image: [], counts: {}, error: err.message };
      renderModels();
      $('#model-line').textContent = '取模型列表失败：' + err.message;
      return null;
    }
  }

  async function verifySelected() {
    const model = state.modelId;
    if (!model) {
      toast('先选一个模型', 'error');
      return;
    }
    const ok = window.confirm(
      `检测「${model}」会真的生成一张最低画质的图（1024×1024、低画质），会消耗一点额度。继续？`
    );
    if (!ok) return;
    const btn = $('#verify-model');
    btn.disabled = true;
    btn.textContent = '检测中…';
    try {
      const out = await Api.verifyModel(model);
      toast(`${model}：${out.message || '调通了'}`, out.ok ? 'ok' : 'error', 6000);
    } catch (err) {
      toast(`${model}：${err.message}`, 'error', 8000);
    } finally {
      btn.disabled = false;
      btn.textContent = '检测';
      await refreshModels(false);
    }
  }

  /* ── 相纸（出图） ─────────────────────────────────────── */

  function plateNumber(id) {
    if (!state.plates.has(id)) {
      state.plates.set(id, state.nextPlate);
      state.nextPlate += 1;
    }
    return state.plates.get(id);
  }

  /**
   * 这张图的地址。
   * 正常情况下指向我们自己的 /api/images/<file>；如果当时没存到本地（只拿到上游的临时链接），
   * 就退回那个链接 —— 宁可显示一个会过期的地址，也别让已经付过钱的图凭空消失。
   */
  function imageSrc(record) {
    if (record && record.file) return Api.imageUrl(record.file);
    if (record && /^https?:\/\//i.test(record.remoteUrl || '')) return record.remoteUrl;
    return '';
  }

  function isRemoteOnly(record) {
    return Boolean(record && !record.file && /^https?:\/\//i.test(record.remoteUrl || ''));
  }

  function frameImageMarkup(record) {
    const src = imageSrc(record);
    if (!src) return '';
    return `<img src="${esc(src)}" alt="${esc(record.prompt)}" loading="lazy" decoding="async">`;
  }

  function frameElement(record, options) {
    const opts = options || {};
    const plate = plateNumber(record.id);
    const el = document.createElement('article');
    el.className = 'frame' + (opts.fresh ? ' frame--fresh' : '');
    el.dataset.id = record.id;

    const meta = [
      sizeLabel(record.size && record.size.actual),
      record.style && record.style.label ? record.style.label : '',
      record.quality ? `画质 ${record.quality}` : '',
      record.elapsedMs ? `${(record.elapsedMs / 1000).toFixed(1)}s` : '',
    ].filter(Boolean);

    const notes = Array.isArray(record.notes) ? record.notes.filter(Boolean) : [];
    const badges = [];
    if (record.kind === 'edit') {
      const parentPlate = record.parentId ? ` · 源 PLATE ${pad2(plateNumber(record.parentId))}` : '';
      badges.push(`<span class="badge badge--edit">改图${esc(parentPlate)}</span>`);
    }
    if (state.sharedRecordIds.has(record.id)) {
      badges.push('<span class="badge badge--shared">已分享</span>');
    }

    el.innerHTML = `
      <div class="frame__perf" aria-hidden="true"></div>
      <div class="frame__body">
        <header class="frame__head">
          <span class="frame__plate mono">PLATE ${pad2(plate)}</span>
          <span class="frame__engine mono">${esc(record.model || '')}</span>
        </header>
        <button class="frame__image" type="button" data-act="view" style="--frame-ratio:${ratioOf(record.size && record.size.actual)}" aria-label="看大图（可放大看细节）">
          ${frameImageMarkup(record)}
        </button>
        ${badges.length ? `<div class="frame__badges">${badges.join('')}</div>` : ''}
        <p class="frame__prompt">${esc(record.prompt)}</p>
        <p class="frame__meta mono">${esc(meta.join(' · '))}</p>
        <p class="frame__meta mono">${formatTime(record.createdAt)} · ${record.engine === 'offline' ? '离线显影' : '上游出图'}</p>
        ${notes.length ? `<p class="frame__note">${esc(notes.join('；'))}</p>` : ''}
        <div class="frame__actions">
          <button class="btn btn--tiny btn--ghost" type="button" data-act="download">${isRemoteOnly(record) ? '打开原图' : '下载'}</button>
          <button class="btn btn--tiny btn--ghost" type="button" data-act="edit" ${isRemoteOnly(record) ? 'disabled title="没存到本地，不能作为原图"' : ''}>改这张</button>
          <button class="btn btn--tiny btn--ghost" type="button" data-act="share" ${isRemoteOnly(record) ? 'disabled title="没存到本地，分享会失效"' : ''}>分享</button>
          <button class="btn btn--tiny btn--ghost" type="button" data-act="copy">复制描述</button>
          <button class="btn btn--tiny btn--danger" type="button" data-act="delete">删除</button>
        </div>
      </div>`;
    return el;
  }

  function developingElement(payload) {
    const el = document.createElement('article');
    el.className = 'frame frame--developing';
    el.dataset.busy = '1';
    const style = selectedStyle();
    el.innerHTML = `
      <div class="frame__perf" aria-hidden="true"></div>
      <div class="frame__body">
        <header class="frame__head">
          <span class="frame__plate mono">PLATE --</span>
          <span class="frame__engine mono">${esc(payload.model || '离线显影引擎')}</span>
        </header>
        <div class="frame__image" style="--frame-ratio:${ratioOf(payload.size)}">
          <div class="develop" aria-hidden="true">
            <span class="develop__sweep"></span>
            <span class="develop__label">显影中</span>
          </div>
        </div>
        <p class="frame__prompt">${esc(payload.prompt)}</p>
        <p class="frame__meta mono">${sizeLabel(payload.size)} · ${esc(style.label)} · 正在等上游出图</p>
      </div>`;
    return el;
  }

  function updateCounts(stats) {
    const list = stats || state.stats || { count: state.records.length, bytes: 0 };
    $('#sheet-count').textContent = String(list.count || 0);
    $('#sheet-size').textContent = list.bytes ? `· ${formatBytes(list.bytes)}` : '';
    $('#history-count').textContent = String(list.count || 0);
    $('#empty').hidden = state.records.length > 0;
    // 数字是「一共多少张」，但页面上只画得下取回来的这些 —— 两者不一致时必须说清楚
    syncHistoryNote();
  }

  /**
   * 历史抽屉里那行说明。三种情况：
   *   1. 搜索被截断 → 说清「匹配 N 条、只列了前 M 条」；
   *   2. 历史被截断 → 说清「共 N 张、这里最近 M 张」；
   *   3. 登录着、而本机那一桶里还有图 → 给一个「认领」按钮（不点就一直是本机的）。
   * 不说清楚的话，用户会以为图丢了。
   */
  function syncHistoryNote(query, total, shown) {
    const note = $('#history-note');
    if (!note) return;
    const keyword = query === undefined ? currentHistoryQuery() : query;
    const all = Number(total === undefined ? (state.stats && state.stats.count) || 0 : total) || 0;
    const rows = Number(shown === undefined ? state.records.length : shown) || 0;
    const localCount = Number(state.localCount) || 0;

    if (keyword && all > rows) {
      note.textContent = `匹配 ${all} 张，只列出前 ${rows} 张 —— 把关键词写具体一点`;
      note.hidden = false;
      return;
    }
    if (!keyword && all > rows) {
      note.textContent = `历史共 ${all} 张，这里显示最近 ${rows} 张（更早的用上面搜索）`;
      note.hidden = false;
      return;
    }
    if (!keyword && localCount > 0) {
      note.innerHTML = `本机还有 ${localCount} 张没归属账号（没登录时做的）<button class="btn btn--link btn--tiny" type="button" data-claim-local>认领到我的账号</button>`;
      note.hidden = false;
      return;
    }
    note.textContent = '';
    note.hidden = true;
  }

  function currentHistoryQuery() {
    const box = $('#history-search');
    return box ? box.value.trim() : '';
  }

  /** 有没有浮层开着（分享框 / 看大图 / 历史 / 社区）：开着就别让快捷键去点「曝光」 */
  function anyOverlayOpen() {
    return ['#share-dialog', '#viewer', '#history-drawer', '#community-drawer', '#auth-dialog'].some((sel) => {
      const el = $(sel);
      return el && !el.hidden;
    });
  }

  /** 把新记录塞到相纸最前面 */
  function absorbRecords(records) {
    const list = (records || []).filter(Boolean);
    if (!list.length) return;
    const before = $('#frames').firstChild;
    list.forEach((record) => {
      state.records.unshift(record);
      state.byId.set(record.id, record);
      $('#frames').insertBefore(frameElement(record, { fresh: true }), before);
    });
    state.stats = {
      count: (state.stats ? state.stats.count : 0) + list.length,
      bytes: ((state.stats && state.stats.bytes) || 0) + list.reduce((sum, r) => sum + (r.bytes || 0), 0),
    };
    updateCounts();
  }

  /**
   * 曝光 / 改图：共用一个流程。
   * 走哪条路由看有没有原图（state.source）：有原图就是「基于这张改」，没有就是新出一张。
   */
  async function generate() {
    if (state.busy) return;
    const prompt = currentPrompt();
    const editing = Boolean(state.source);
    if (prompt.length < 2) {
      toast(editing ? '写一句「要怎么改」，例如：把背景换成夜景' : '先写一句你想看到的画面，再按「曝光」', 'error');
      $('#prompt').focus();
      return;
    }

    state.busy = true;
    const btn = $('#generate');
    const label = $('.btn__label', btn);
    btn.disabled = true;
    label.textContent = editing ? '改性中…' : '显影中…';
    const startedAt = Date.now();
    const hint = $('#generate-hint');
    hint.textContent = '0s';
    const timer = setInterval(() => {
      const seconds = Math.round((Date.now() - startedAt) / 1000);
      // 高画质本来就慢，别让人以为卡死了
      const tip = seconds >= 45 && state.quality === 'high' ? '（高画质可能要几分钟，别关页面）' : '';
      hint.textContent = `${seconds}s${tip}`;
    }, 500);

    const size = requestedSize();
    const placeholder = developingElement({
      prompt,
      size,
      model: state.modelId || (state.models && !state.models.live ? '离线显影引擎' : ''),
    });
    $('#frames').prepend(placeholder);
    $('#empty').hidden = true;
    const clearPlaceholders = () => placeholder.remove();

    try {
      const payload = {
        prompt,
        styleId: state.styleId,
        size,
        quality: state.quality,
        model: state.modelId || undefined,
      };
      const out = editing
        ? await Api.edit(
            Object.assign({}, payload, state.source.kind === 'record' ? { sourceId: state.source.id } : { sourceB64: state.source.dataUrl })
          )
        : await Api.generate(payload);

      clearPlaceholders();
      const records = out.records && out.records.length ? out.records : out.record ? [out.record] : [];
      absorbRecords(records);
      const note = (out.notes || []).filter(Boolean).join('；');
      const head = editing ? '改好了' : '出图完成';
      if (out.remoteOnly) {
        toast(`${head}，但${note || '有图没存到本地'}`, 'error', 10000);
      } else {
        toast(
          `${head}${okCount && records.length > 1 ? `（${okCount} 张已存）` : ''}${note ? ` —— ${note}` : ''}`,
          'ok',
          6000
        );
      }
      // 模型可用性可能刚刚变了（成功 = 已验证），顺手刷一下下拉框上的标记
      refreshModels(false);
    } catch (err) {
      clearPlaceholders();
      updateCounts();
      toast(err.message || (editing ? '改图失败' : '出图失败'), 'error', 9000);
      if (err.code === 'model_unavailable') refreshModels(false);
    } finally {
      clearInterval(timer);
      state.busy = false;
      btn.disabled = false;
      label.textContent = state.source ? '改这张' : '曝光';
      hint.textContent = '';
    }
  }

  /* ── 改图：进入 / 退出 ───────────────────────────────── */

  function enterEditMode(source) {
    state.source = source;
    const bar = $('#edit-bar');
    const thumb = $('#edit-source');
    thumb.src = source.thumb || '';
    bar.hidden = false;
    $('#edit-source-note').textContent = source.label || '';
    const label = $('.btn__label', $('#generate'));
    label.textContent = '改这张';
    $('#prompt').placeholder = '写要改什么，例如：把背景换成夜景，人物保留，光线更暖';
    $('#prompt').focus();
    syncFinalPrompt();
  }

  function exitEditMode() {
    state.source = null;
    $('#edit-bar').hidden = true;
    $('#edit-source').removeAttribute('src');
    const label = $('.btn__label', $('#generate'));
    label.textContent = '曝光';
    $('#prompt').placeholder = '例：雨后的老城区，一个人撑着红伞走过积水，路灯刚亮';
    syncFinalPrompt();
  }

  function editRecord(record) {
    if (!record) return;
    if (isRemoteOnly(record)) {
      toast('这张没存到本地，不能作为原图', 'error', 5000);
      return;
    }
    enterEditMode({
      kind: 'record',
      id: record.id,
      thumb: imageSrc(record),
      label: `PLATE ${pad2(plateNumber(record.id))} · ${sizeLabel(record.size && record.size.actual)} · ${record.model || ''}`,
    });
    $('#prompt').scrollIntoView({ block: 'center', behavior: 'smooth' });
    toast('已进入改图：描述里写要改什么', 'ok', 4200);
  }

  function editLocalFile(file) {
    if (!file) return;
    if (!/^image\//.test(file.type || '')) {
      toast('选一张图片文件（PNG / JPEG / WebP）', 'error');
      return;
    }
    if (file.size > 12 * 1024 * 1024) {
      toast('图片太大了（超过 12MB），换一张', 'error');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      enterEditMode({
        kind: 'file',
        dataUrl: String(reader.result || ''),
        thumb: String(reader.result || ''),
        label: `${file.name} · ${Math.round(file.size / 1024)} KB`,
      });
      toast('已载入本地图片，写一句要怎么改', 'ok', 4200);
    };
    reader.onerror = () => toast('这张图片读不出来', 'error');
    reader.readAsDataURL(file);
  }

  /* ── 优化提示词 ───────────────────────────────────────── */

  async function optimizePrompt() {
    if (state.optimizing) return;
    const before = currentPrompt();
    if (before.length < 2) {
      toast('先写一句描述，再让 AI 帮你扩写', 'error');
      $('#prompt').focus();
      return;
    }

    state.optimizing = true;
    const btn = $('#optimize');
    btn.disabled = true;
    btn.textContent = '扩写中…';
    setNote('#optimize-note', '');
    try {
      const out = await Api.optimize({ prompt: before, styleId: state.styleId, size: requestedSize() });
      state.optimizedFrom = out.before || before;
      $('#prompt').value = out.prompt;
      $('#revert-prompt').hidden = false;
      updatePromptCount();
      syncFinalPrompt();
      const head = out.engine === 'live' ? `已由 ${out.model} 扩写` : '已离线扩写';
      const detail = [out.notes, out.note].filter(Boolean).join('；');
      setNote('#optimize-note', head + (detail ? `：${detail}` : ''), out.engine === 'live' ? 'ok' : '');
    } catch (err) {
      setNote('#optimize-note', err.message || '优化失败', 'error');
      toast(err.message || '优化失败', 'error', 7000);
    } finally {
      state.optimizing = false;
      btn.disabled = false;
      btn.textContent = '✦ 优化提示词';
    }
  }

  /* ── 历史记录 ─────────────────────────────────────────── */

  async function loadHistory() {
    try {
      const out = await Api.history.list({ limit: HISTORY_LIMIT });
      state.stats = out.stats || { count: out.total, bytes: 0 };
      // 登录着的时候，服务端还会告诉我们「本机那一桶里还有几张没归属账号」
      state.localCount = Number(out.localCount) || 0;
      state.records = out.items.slice();
      state.byId = new Map(state.records.map((r) => [r.id, r]));
      // 编号按时间顺序给：PLATE 01 是最早的一张，像印相纸上按顺序排的小样
      const ascending = out.items.slice().sort((a, b) => a.createdAt - b.createdAt);
      state.plates = new Map();
      state.nextPlate = 1;
      ascending.forEach((r) => plateNumber(r.id));
      $('#frames').innerHTML = '';
      state.records
        .slice()
        .sort((a, b) => b.createdAt - a.createdAt)
        .forEach((r) => $('#frames').appendChild(frameElement(r)));
      updateCounts(state.stats);
    } catch (err) {
      setNote('#optimize-note', '');
      $('#empty').hidden = false;
      toast('历史记录读不了：' + err.message, 'error', 7000);
    }
  }

  async function removeRecord(id) {
    /*
     * 删除 = 两件事一起做：从相纸/历史里删掉（图片文件也删）+ 从社区展墙撤下。
     *
     * 为什么不禁止「删除已分享的图、只许先撤下」：
     *   · 那会变成「点删除 → 报错 → 再去社区撤 → 回来再删」三步，多数人只是想删；
     *   · 留着一条指向已删图片的分享，展墙上就是一个破图，比一起撤下更糟。
     * 但「一起撤下」必须**说在前面** —— 所以这张正在展墙上时，确认框里把两件事都列出来，
     * 顺便告诉他「只想撤下、图留着」该点哪里。
     */
    const shared = state.sharedRecordIds.has(id);
    const message = shared
      ? '这张正挂在社区展墙上。\n\n删掉会一起做两件事：\n· 从相纸和历史里删掉（图片文件也删）\n· 从社区展墙撤下\n\n确认删除？（只想撤下、图继续留着 → 点「取消」，去社区里点「撤下」）'
      : '删掉这张？图片文件也会一起删除。';
    if (!window.confirm(message)) return;
    try {
      const out = await Api.history.remove(id);
      state.records = state.records.filter((r) => r.id !== id);
      state.byId.delete(id);
      const frame = $(`.frame[data-id="${id}"]`);
      if (frame) frame.remove();
      const row = $(`.hist[data-id="${id}"]`);
      if (row) row.remove();
      state.stats = {
        count: Math.max(0, (state.stats ? state.stats.count : 1) - 1),
        bytes: state.stats ? state.stats.bytes : 0,
      };
      updateCounts();
      // 保着搜索词：删完之后列表不该突然变回「全部」
      renderHistoryList(currentHistoryQuery());
      if (state.viewer && state.viewer.id === id) closeViewer();
      loadCommunity(state.community.sort);
      // 服务端会说「顺手撤了几条」；撤过就明说，别让人以为展墙上还留着
      const unshared = Number(out && out.unshared) || 0;
      toast(unshared ? `已删除，并从社区展墙撤下了这条分享` : '已删除', 'ok');
    } catch (err) {
      toast(err.message || '删除失败', 'error');
    }
  }

  async function clearHistory() {
    if (
      !window.confirm(
        '清空你的全部历史？\n\n图片文件会一起删除，挂在这些图上的社区分享也会一起撤下，不能撤销。'
      )
    ) {
      return;
    }
    try {
      const out = await Api.history.clear();
      state.records = [];
      state.byId.clear();
      state.plates = new Map();
      state.nextPlate = 1;
      state.stats = { count: 0, bytes: 0 };
      $('#frames').innerHTML = '';
      updateCounts();
      renderHistoryList(currentHistoryQuery());
      // 清空历史时服务端把挂到社区的那几条也撤了，这里同步一下数字与展墙
      state.sharedRecordIds = new Set();
      loadCommunity(state.community.sort, 1);
      toast(`已清空 ${out.removed || 0} 张`, 'ok');
    } catch (err) {
      toast(err.message || '清空失败', 'error');
    }
  }

  function histRow(record) {
    const el = document.createElement('div');
    el.className = 'hist';
    el.dataset.id = record.id;
    el.innerHTML = `
      <button class="hist__thumb" type="button" data-act="view" aria-label="看大图">
        <img src="${esc(imageSrc(record))}" alt="" loading="lazy">
      </button>
      <div class="hist__body">
        <p class="hist__prompt">${esc(record.prompt)}</p>
        <p class="hist__meta mono">${esc(sizeLabel(record.size && record.size.actual))} · ${esc(record.style && record.style.label)} · ${esc(record.model || '')} · ${formatTime(record.createdAt)}</p>
        <div class="hist__actions">
          <button class="btn btn--tiny btn--ghost" type="button" data-act="download">${isRemoteOnly(record) ? '打开原图' : '下载'}</button>
          <button class="btn btn--tiny btn--danger" type="button" data-act="delete">删除</button>
        </div>
      </div>`;
    return el;
  }

  // 搜索是「输入 → 打接口 → 渲染」：慢的那次不能盖掉快的（改了关键词却看到旧结果最迷惑）
  let historyReqSeq = 0;

  async function renderHistoryList(query) {
    const list = $('#history-list');
    const empty = $('#history-empty');
    const seq = (historyReqSeq += 1);
    let items;
    let matched = 0;
    if (query) {
      try {
        const out = await Api.history.list({ q: query, limit: HISTORY_LIMIT });
        if (seq !== historyReqSeq) return; // 已经有更新的搜索在跑
        items = out.items;
        matched = Number(out.total) || items.length;
      } catch {
        if (seq !== historyReqSeq) return;
        items = state.records.filter((r) => `${r.prompt} ${r.model}`.toLowerCase().includes(String(query).toLowerCase()));
        matched = items.length;
      }
    } else {
      items = state.records.slice().sort((a, b) => b.createdAt - a.createdAt);
      matched = (state.stats && state.stats.count) || items.length;
    }
    if (seq !== historyReqSeq) return;
    list.innerHTML = '';
    items.forEach((record) => {
      state.byId.set(record.id, record);
      plateNumber(record.id);
      list.appendChild(histRow(record));
    });
    empty.hidden = items.length > 0;
    syncHistoryNote(query, matched, items.length);
  }

  function openDrawer() {
    state.lastFocus = document.activeElement;
    $('#history-drawer').hidden = false;
    renderHistoryList($('#history-search').value.trim());
    $('#history-search').focus();
  }

  function closeDrawer() {
    $('#history-drawer').hidden = true;
    if (state.lastFocus && state.lastFocus.focus) state.lastFocus.focus();
  }

  /* ── 抽屉宽度：拖左沿把手改，宽度记在本地 ───────────────── */

  /*
   * 为什么不写死宽度：历史是清单，窄一点看得清；社区是展墙，宽一点才铺得开。
   * 这个偏好只有用户自己知道，所以做成可拖 + 记住。
   * 实现上用 CSS 变量 `--drawer-w`（见 styles.css 顶部 .drawer），
   * 拖动只改变量，不动布局逻辑。
   */
  const DRAWER_DOM = { history: '#history-drawer', community: '#community-drawer' };
  const DRAWER_DEFAULTS = { history: 440, community: 560 };
  const DRAWER_MIN = 320;
  const DRAWER_MAX = 1100;
  const drawerWidthKey = (key) => `lan-shai:drawer-w:${key}`;

  /** 允许的最大宽度：给左边留点相纸，别让抽屉变成全屏 */
  function drawerMaxWidth() {
    return Math.max(DRAWER_MIN, Math.min(DRAWER_MAX, Math.round(window.innerWidth * 0.92)));
  }

  /** 设宽（并收进允许范围）；返回真正生效的像素值 */
  function applyDrawerWidth(key, px) {
    const el = $(DRAWER_DOM[key]);
    if (!el) return 0;
    const width = Math.max(DRAWER_MIN, Math.min(drawerMaxWidth(), Math.round(Number(px) || 0)));
    el.style.setProperty('--drawer-w', `${width}px`);
    return width;
  }

  /** 恢复默认：清掉行内变量和本地记录，回到 CSS 里的默认宽度 */
  function resetDrawerWidth(key) {
    const el = $(DRAWER_DOM[key]);
    if (el) el.style.removeProperty('--drawer-w');
    try {
      window.localStorage.removeItem(drawerWidthKey(key));
    } catch {
      /* 隐私模式下存不了，不影响本次 */
    }
  }

  function saveDrawerWidth(key, width) {
    try {
      window.localStorage.setItem(drawerWidthKey(key), String(width));
    } catch {
      /* 同上 */
    }
  }

  function restoreDrawerWidths() {
    Object.keys(DRAWER_DEFAULTS).forEach((key) => {
      let saved = 0;
      try {
        saved = Number(window.localStorage.getItem(drawerWidthKey(key))) || 0;
      } catch {
        saved = 0;
      }
      if (saved) applyDrawerWidth(key, saved);
    });
  }

  function bindDrawerResize() {
    $$('.drawer__grip').forEach((grip) => {
      const key = grip.dataset.grip;
      const panel = grip.parentElement;
      let dragging = false;
      let startX = 0;
      let startWidth = 0;

      const currentWidth = () => Math.round(panel.getBoundingClientRect().width);

      const finish = (event) => {
        if (!dragging) return;
        dragging = false;
        grip.classList.remove('drawer__grip--active');
        document.body.classList.remove('drawer-resizing');
        if (event && grip.hasPointerCapture && grip.hasPointerCapture(event.pointerId)) {
          grip.releasePointerCapture(event.pointerId);
        }
        saveDrawerWidth(key, currentWidth());
        // 抽屉变宽/变窄 → 社区列表能排的列数变了 → 每页张数重算（变了才重取）
        syncCommunityPageSize();
      };

      grip.addEventListener('pointerdown', (event) => {
        if (event.button !== 0) return;
        // 不 preventDefault 的话会在拖动时选中标题文字
        event.preventDefault();
        dragging = true;
        startX = event.clientX;
        startWidth = currentWidth();
        grip.classList.add('drawer__grip--active');
        document.body.classList.add('drawer-resizing');
        grip.focus();
        grip.setPointerCapture(event.pointerId);
      });

      grip.addEventListener('pointermove', (event) => {
        if (!dragging) return;
        // 把手在面板左沿：往左拖 = 变宽
        applyDrawerWidth(key, startWidth + (startX - event.clientX));
      });

      grip.addEventListener('pointerup', finish);
      grip.addEventListener('pointercancel', finish);

      // 双击回默认，别让人拖坏了没退路
      grip.addEventListener('dblclick', () => {
        resetDrawerWidth(key);
        toast(`已恢复默认宽度（${DRAWER_DEFAULTS[key]}px）`, 'ok', 2400);
      });

      // 键盘：左右箭头一档 24px，Home 回默认（把手可以 Tab 到）
      grip.addEventListener('keydown', (event) => {
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault();
          const step = event.key === 'ArrowLeft' ? 24 : -24;
          saveDrawerWidth(key, applyDrawerWidth(key, currentWidth() + step));
        } else if (event.key === 'Home') {
          event.preventDefault();
          resetDrawerWidth(key);
        }
      });
    });

    // 窗口变窄时，把已经设过的宽度重新收进允许范围（不然会溢出屏幕）
    window.addEventListener('resize', () => {
      Object.keys(DRAWER_DEFAULTS).forEach((key) => {
        const el = $(DRAWER_DOM[key]);
        if (!el) return;
        const set = el.style.getPropertyValue('--drawer-w');
        if (set) applyDrawerWidth(key, parseFloat(set));
      });
      syncCommunityPageSize();
    });
  }

  /* ── 看大图 ───────────────────────────────────────────── */

  function openViewer(record) {
    if (!record) return;
    state.lastFocus = document.activeElement;
    state.viewer = record;
    const img = $('#viewer-image');
    img.src = imageSrc(record);
    img.alt = record.prompt || '';
    const meta = [
      sizeLabel(record.size && record.size.actual),
      record.style && record.style.label,
      record.quality ? `画质 ${record.quality}` : '',
      record.model,
      formatTime(record.createdAt),
    ].filter(Boolean);
    $('#viewer-caption').textContent = `${meta.join(' · ')} —— ${record.prompt}`;
    $('#viewer-download').textContent = isRemoteOnly(record) ? '打开原图' : '下载这张';
    // 社区里的条目没有本地记录，不能改也不能再分享一次
    const owned = Boolean(state.byId.get(record.id));
    $('#viewer-edit').disabled = !owned || isRemoteOnly(record);
    $('#viewer-share').disabled = !owned || isRemoteOnly(record);
    $('#viewer').hidden = false;
    resetZoom();
    $('#viewer-download').focus();
  }

  function closeViewer() {
    $('#viewer').hidden = true;
    state.viewer = null;
    resetZoom();
    if (state.lastFocus && state.lastFocus.focus) state.lastFocus.focus();
  }

  /* ── 看大图的放大（看细节用） ─────────────────────────── */

  /** 把当前的缩放 / 平移画到 img 上；mode='fit' 时退回 CSS 的自然适配 */
  function applyZoom() {
    const stage = $('#viewer-stage');
    const img = $('#viewer-image');
    const z = state.zoom;
    const fit = z.mode === 'fit';
    stage.classList.toggle('is-actual', !fit);
    stage.classList.toggle('is-zoomed', !fit && z.scale > 1);
    if (fit) {
      img.style.transform = '';
      $('#zoom-level').textContent = '适应';
      return;
    }
    img.style.transform = `translate(${z.x}px, ${z.y}px) scale(${z.scale})`;
    $('#zoom-level').textContent = `${Math.round(z.scale * 100)}%`;
  }

  function resetZoom() {
    state.zoom = { scale: 1, x: 0, y: 0, mode: 'fit' };
    applyZoom();
  }

  function zoomBy(factor) {
    const z = state.zoom;
    if (z.mode === 'fit') {
      z.mode = 'zoom';
      z.scale = 1;
    }
    z.scale = Math.max(1, Math.min(8, z.scale * factor));
    if (z.scale <= 1.001) {
      z.x = 0;
      z.y = 0;
    }
    applyZoom();
  }

  /** 1:1 = 按原始像素看（能看出噪点、睫毛、文字边缘） */
  function zoomActual() {
    const img = $('#viewer-image');
    const natural = img.naturalWidth || 1024;
    const stage = $('#viewer-stage');
    const boxWidth = stage.clientWidth || natural;
    state.zoom = { scale: Math.max(1, natural / boxWidth), x: 0, y: 0, mode: 'zoom' };
    applyZoom();
  }

  function toggleZoom() {
    if (state.zoom.mode === 'fit') zoomActual();
    else resetZoom();
  }

  function bindZoom() {
    const stage = $('#viewer-stage');
    const img = $('#viewer-image');

    stage.addEventListener(
      'wheel',
      (event) => {
        if ($('#viewer').hidden) return;
        event.preventDefault();
        if (state.zoom.mode === 'fit') {
          state.zoom.mode = 'zoom';
          state.zoom.scale = 1;
        }
        const factor = event.deltaY < 0 ? 1.14 : 1 / 1.14;
        state.zoom.scale = Math.max(1, Math.min(8, state.zoom.scale * factor));
        if (state.zoom.scale <= 1.001) {
          state.zoom.x = 0;
          state.zoom.y = 0;
        }
        applyZoom();
      },
      { passive: false }
    );

    // 拖动平移：只有放大之后才需要
    let dragging = false;
    let startX = 0;
    let startY = 0;
    let originX = 0;
    let originY = 0;

    stage.addEventListener('pointerdown', (event) => {
      if (state.zoom.mode === 'fit' || state.zoom.scale <= 1) return;
      dragging = true;
      startX = event.clientX;
      startY = event.clientY;
      originX = state.zoom.x;
      originY = state.zoom.y;
      stage.classList.add('is-dragging');
      stage.setPointerCapture(event.pointerId);
    });

    stage.addEventListener('pointermove', (event) => {
      if (!dragging) return;
      state.zoom.x = originX + (event.clientX - startX);
      state.zoom.y = originY + (event.clientY - startY);
      applyZoom();
    });

    const endDrag = (event) => {
      if (!dragging) return;
      dragging = false;
      stage.classList.remove('is-dragging');
      try {
        stage.releasePointerCapture(event.pointerId);
      } catch {
        /* 指针已经没了 */
      }
    };
    stage.addEventListener('pointerup', endDrag);
    stage.addEventListener('pointercancel', endDrag);

    stage.addEventListener('dblclick', toggleZoom);
    img.addEventListener('load', () => {
      if (state.zoom.mode === 'zoom') applyZoom();
    });

    $('#zoom-in').addEventListener('click', () => zoomBy(1.5));
    $('#zoom-out').addEventListener('click', () => zoomBy(1 / 1.5));
    $('#zoom-fit').addEventListener('click', resetZoom);
    $('#zoom-actual').addEventListener('click', zoomActual);
  }

  /* ── 社区：分享 / 点赞 / 拿来改 ───────────────────────── */

  function openShare(record) {
    if (!record) return;
    if (isRemoteOnly(record)) {
      toast('这张没存到本地，分享出去会失效', 'error', 5000);
      return;
    }
    // 分享的永远是**自己的**作品：历史本来就只看得到自己的，这里再确认一次归属
    if (record.owner && Auth && Auth.state.owner && record.owner !== Auth.state.owner) {
      toast('这张不是你做的，分享不了', 'error', 5000);
      return;
    }
    state.shareRecord = record;
    $('#share-thumb').src = imageSrc(record);
    const savedAuthor = (() => {
      try {
        return window.localStorage.getItem('lan-shai:author') || '';
      } catch {
        return '';
      }
    })();
    // 登录了就默认用账号名（署名可以改，但「谁挂的」是账号说了算）
    const accountName = Auth && Auth.state.user ? Auth.state.user.name : '';
    $('#share-author').value = accountName || savedAuthor;
    $('#share-note').value = '';
    $('#share-hide-prompt').checked = false;
    setNote('#share-scope', accountName ? `会挂在「${accountName}」名下；只有你能撤下它` : '没登录：会挂在本机名下（只有本机模式能撤）');
    $('#share-dialog').hidden = false;
    $('#share-author').focus();
  }

  function closeShare() {
    $('#share-dialog').hidden = true;
    state.shareRecord = null;
  }

  async function submitShare(event) {
    event.preventDefault();
    const record = state.shareRecord;
    if (!record) return;
    const author = $('#share-author').value.trim() || '匿名';
    const note = $('#share-note').value.trim();
    const hidePrompt = $('#share-hide-prompt').checked;
    try {
      window.localStorage.setItem('lan-shai:author', author);
    } catch {
      /* 隐私模式下写不了，不影响分享 */
    }
    const btn = $('#share-submit');
    btn.disabled = true;
    btn.textContent = '挂上去…';
    try {
      const out = await Api.community.share({ recordId: record.id, author, note, hidePrompt });
      state.sharedRecordIds.add(record.id);
      closeShare();
      renderFramesBadges();
      // 刚挂上去的是最新的一条，回第一页才看得见（不然停在第三页会以为没成功）
      await loadCommunity(state.community.sort, 1);
      toast(out.updated ? '分享信息已更新' : '已挂到社区墙上', 'ok');
    } catch (err) {
      toast(err.message || '分享失败', 'error', 7000);
    } finally {
      btn.disabled = false;
      btn.textContent = '挂上去';
    }
  }

  /** 分享之后要更新相纸上的「已分享」小标 */
  function renderFramesBadges() {
    const frames = $$('#frames .frame[data-id]');
    frames.forEach((frame) => {
      const record = state.byId.get(frame.dataset.id);
      if (!record) return;
      const wantsShared = state.sharedRecordIds.has(record.id);
      const hasBadge = Boolean(frame.querySelector('.badge--shared'));
      if (wantsShared && !hasBadge) {
        const box = frame.querySelector('.frame__badges') || document.createElement('div');
        box.className = 'frame__badges';
        box.insertAdjacentHTML('beforeend', '<span class="badge badge--shared">已分享</span>');
        const image = frame.querySelector('.frame__image');
        if (image && !box.parentNode) image.after(box);
      } else if (!wantsShared && hasBadge) {
        const badge = frame.querySelector('.badge--shared');
        if (badge) badge.remove();
      }
    });
  }

  /**
   * 社区列表现在这个宽度下，一页放几张。
   *
   * 取的是**浏览器实际排了几列**（`gridTemplateColumns` 是 auto-fill 算完的结果），
   * 再乘行数 —— 这样「每页张数」和眼睛看到的排版永远一致。
   * 量不出来（抽屉还没打开）时退回按宽度估，估算结果就是默认宽度那副「4 张」的样子。
   */
  function communityPageSizeNow() {
    const list = $('#community-list');
    if (!list) return Styles.communityPageSizeForColumns(0);
    const columns = communityColumnsNow(list);
    if (columns > 0) return Styles.communityPageSizeForColumns(columns);
    const style = window.getComputedStyle(list);
    const available =
      list.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
    return Styles.communityPageSize(available);
  }

  /** 这一屏排了几列：问浏览器（auto-fill 已经算好了），量不出来返回 0 */
  function communityColumnsNow(list) {
    const el = list || $('#community-list');
    if (!el) return 0;
    const tracks = window.getComputedStyle(el).gridTemplateColumns || '';
    // 还没解析成实际列宽（'none' / 或者原样返回 'repeat(auto-fill, minmax(...))'）时，
    // 数不出列数，交给调用方按宽度估算
    if (!tracks || tracks === 'none' || /minmax\(|repeat\(/.test(tracks)) return 0;
    return tracks.split(/\s+/).filter((t) => t && parseFloat(t) > 0).length;
  }

  /**
   * 抽屉宽度一变（拖动 / 打开 / 窗口缩放），每页张数就可能变：
   * 变了就回第一页重新取。
   */
  function syncCommunityPageSize() {
    if ($('#community-drawer').hidden) return;
    const next = communityPageSizeNow();
    if (next === state.community.pageSize) return;
    loadCommunity(state.community.sort, 1);
  }

  let communityGridObserver = null;

  /**
   * 盯着社区列表自己的尺寸：拖宽拖窄、打开抽屉、窗口缩放，都只需要这一处。
   *
   * 之前只挂在「拖拽结束」上，一旦 pointerup 没落在把手上（或者用户是双击/键盘改的宽度），
   * 分页就停在旧张数上 —— 显示跟着 CSS 变了，分页没变，对不上。ResizeObserver 不会漏。
   */
  function watchCommunityGrid() {
    const list = $('#community-list');
    if (!list || typeof window.ResizeObserver !== 'function') return;
    if (communityGridObserver) communityGridObserver.disconnect();
    let timer = 0;
    communityGridObserver = new window.ResizeObserver(() => {
      clearTimeout(timer);
      // 拖动时尺寸每帧都在变，抖一下再算，免得连着发一串请求
      timer = setTimeout(() => syncCommunityPageSize(), 140);
    });
    communityGridObserver.observe(list);
  }

  // 拖动时可能连着发几次请求：只让「最后一次」的结果落地，免得旧响应把新状态盖回去
  let communityReqSeq = 0;

  async function loadCommunity(sort, page) {
    const nextSort = sort || state.community.sort;
    const pageSize = communityPageSizeNow();
    if (pageSize !== state.community.pageSize) {
      console.log(
        `[社区] 一页 ${pageSize} 张（${communityColumnsNow() || '?'} 列 × ${Styles.COMMUNITY_GRID.rows} 行）`
      );
    }
    const nextPage = Math.max(1, Math.trunc(Number(page) || state.community.page || 1));
    const seq = (communityReqSeq += 1);
    try {
      const out = await Api.community.list({
        sort: nextSort,
        limit: pageSize,
        offset: (nextPage - 1) * pageSize,
      });
      if (seq !== communityReqSeq) return; // 已经有更新的请求在跑，这次的结果作废
      const total = Number(out.total) || 0;
      const pages = Math.max(1, Math.ceil(total / pageSize));
      state.community = {
        sort: out.sort || nextSort,
        items: out.items || [],
        total,
        page: Math.min(nextPage, pages),
        pageSize,
      };
      // 撤下最后一张后可能落到空页上：退回一页再看
      if (!state.community.items.length && nextPage > 1) {
        return loadCommunity(nextSort, state.community.page);
      }
      // 「已分享」标记要看**全部**条目，不能只看当前这一页
      state.sharedRecordIds = new Set(out.recordIds || (out.items || []).map((e) => e.recordId));
      renderCommunity();
      renderCommunitySort();
      renderFramesBadges();
      $('#community-count').textContent = String(total);
    } catch (err) {
      toast('社区读不了：' + err.message, 'error', 6000);
    }
  }

  function renderCommunitySort() {
    const group = $('#community-sort');
    if (!group) return;
    group.innerHTML = '';
    [
      { id: 'new', label: '最新' },
      { id: 'hot', label: '最热' },
    ].forEach((option) => {
      group.appendChild(
        segButton(option.label, option.id === state.community.sort, () => {
          state.community.sort = option.id;
          // 换排序回到第一页
          loadCommunity(option.id, 1);
        }, option.id === 'hot' ? '按点赞数排' : '按分享时间排')
      );
    });
    $('#community-total').textContent = `${state.community.total} 张`;
  }

  /** 分页条：图多了翻页看，而不是把每张都缩成一小块 */
  function renderCommunityPager() {
    const pager = $('#community-pager');
    if (!pager) return;
    const { total, page } = state.community;
    // 每页张数随时可能因为抽屉宽度变化而变，别用可能为 0 的旧值去除
    const pageSize = state.community.pageSize || communityPageSizeNow();
    const pages = Math.max(1, Math.ceil(total / pageSize));
    if (total <= pageSize) {
      pager.hidden = true;
      pager.innerHTML = '';
      return;
    }
    pager.hidden = false;
    pager.innerHTML = `
      <button class="btn btn--quiet btn--small" type="button" data-page="${page - 1}" ${page <= 1 ? 'disabled' : ''}>← 上一页</button>
      <span class="pager__pages">第 ${page} / ${pages} 页 · 每页 ${pageSize} 张 · 共 ${total} 张</span>
      <button class="btn btn--quiet btn--small" type="button" data-page="${page + 1}" ${page >= pages ? 'disabled' : ''}>下一页 →</button>`;
  }

  function renderCommunity() {
    const list = $('#community-list');
    if (!list) return;
    list.innerHTML = '';
    state.community.items.forEach((entry) => {
      const card = document.createElement('article');
      card.className = 'card';
      card.dataset.entryId = entry.id;
      card.dataset.recordId = entry.recordId;
      card.innerHTML = `
        <button class="card__image" type="button" data-act="view-share" aria-label="看大图">
          <img src="${esc(Api.imageUrl(entry.file))}" alt="${esc(entry.note || entry.prompt || entry.author)}" loading="lazy">
        </button>
        <div class="card__body">
          <p class="card__author"><span>${esc(entry.author)}</span><span class="card__meta mono">${formatTime(entry.sharedAt)}</span></p>
          ${entry.note ? `<p class="card__note">${esc(entry.note)}</p>` : ''}
          <p class="card__meta mono">${esc([sizeLabel(entry.size), entry.styleLabel, entry.model].filter(Boolean).join(' · '))}</p>
          <div class="card__actions">
            <button class="like" type="button" data-act="like" aria-pressed="${entry.liked ? 'true' : 'false'}" title="点一下点赞，再点一下取消">
              ♥ <span>${entry.likes}</span>
            </button>
            <button class="btn btn--tiny btn--ghost" type="button" data-act="remix" ${entry.hidePrompt || !entry.prompt ? 'disabled title="作者没公开提示词"' : ''}>拿来改</button>
            ${
              // 「撤下」只给作者本人：别人的作品在这里根本不是你的，别摆一个点了会报错的按钮
              entry.mine === false
                ? ''
                : '<button class="btn btn--tiny btn--danger" type="button" data-act="unshare" title="从社区撤下来">撤下</button>'
            }
          </div>
        </div>`;
      list.appendChild(card);
    });
    $('#community-empty').hidden = state.community.items.length > 0;
    renderCommunityPager();
    // 翻页/换排序之后回到列表顶部，别停在半空
    list.scrollTop = 0;
  }

  function openCommunity() {
    state.lastFocus = document.activeElement;
    $('#community-drawer').hidden = false;
    // 刚变可见时才算得出真实列数，所以这里重新挂一次观察器再取数据
    watchCommunityGrid();
    loadCommunity(state.community.sort);
  }

  function closeCommunity() {
    $('#community-drawer').hidden = true;
    if (state.lastFocus && state.lastFocus.focus) state.lastFocus.focus();
  }

  async function toggleLike(entryId) {
    try {
      const out = await Api.community.like(entryId);
      const entry = state.community.items.find((e) => e.id === entryId);
      if (entry) {
        entry.likes = out.likes;
        entry.liked = out.liked;
      }
      renderCommunity();
    } catch (err) {
      toast(err.message || '点赞失败', 'error', 5000);
    }
  }

  async function unshare(entryId) {
    if (!window.confirm('把这张从社区撤下来？（图片本身还在历史里）')) return;
    try {
      await Api.community.unshare(entryId);
      // 留在当前页（撤掉最后一页最后一张时，loadCommunity 会自动退回一页）
      await loadCommunity(state.community.sort, state.community.page);
      toast('已撤下', 'ok', 2600);
    } catch (err) {
      toast(err.message || '撤不下来', 'error', 5000);
    }
  }

  /** 拿来改：把别人的提示词和风格带进曝光台 */
  function remix(entry) {
    if (!entry || !entry.prompt) return;
    $('#prompt').value = entry.prompt;
    // 描述被整段换掉了：优化留下的「还原原文」也没意义了
    clearOptimizeState();
    state.presetText = '';
    state.activePresetId = '';
    updatePromptCount();
    if (entry.styleId && state.presets && state.presets.styles.some((s) => s.id === entry.styleId)) {
      state.styleId = entry.styleId;
    }
    syncSelectionUi();
    renderPresets();
    syncFinalPrompt();
    closeCommunity();
    $('#prompt').scrollIntoView({ block: 'center', behavior: 'smooth' });
    toast('提示词已带进来，改完按曝光', 'ok', 4200);
  }

  /** 社区卡片 → 看大图（用条目本身拼一个临时 record） */
  function viewShared(entry) {
    if (!entry) return;
    openViewer({
      id: entry.recordId,
      file: entry.file,
      prompt: entry.prompt || '（作者没有公开提示词）',
      size: { actual: entry.size },
      style: { label: entry.styleLabel },
      model: entry.model,
      createdAt: entry.sharedAt,
      engine: 'live',
    });
  }

  /* ── 动作：下载 / 复制 ───────────────────────────────── */

  function download(record) {
    if (!record) return;
    if (isRemoteOnly(record)) {
      // 没存到本地：只能把上游那个临时链接打开，让人自己另存 —— 并说清为什么
      window.open(record.remoteUrl, '_blank', 'noopener');
      toast('这张没存到本地，已打开上游临时链接（可能会过期）；要长期保存请右键另存', 'error', 7000);
      return;
    }
    const a = document.createElement('a');
    a.href = Api.downloadUrl(record.id);
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  async function copyPrompt(record) {
    const text = (record && (record.optimized && record.optimized.prompt ? record.optimized.prompt : record.prompt)) || '';
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      toast('描述已复制', 'ok', 2400);
    } catch {
      toast('复制失败：浏览器不允许写剪贴板', 'error', 5000);
    }
  }

  /** 从链接导入：把上游控制台里那张图的链接收进历史 */
  async function importFromUrl() {
    const input = $('#import-url');
    const url = input.value.trim();
    if (!url) {
      input.focus();
      toast('先贴一个图片链接', 'error');
      return;
    }
    const btn = $('#import-submit');
    btn.disabled = true;
    btn.textContent = '取图中…';
    try {
      const out = await Api.importUrl({ url });
      absorbRecords([out.record]);
      input.value = '';
      $('#import-row').hidden = true;
      await renderHistoryList($('#history-search').value.trim());
      toast('已导入，收进相纸和历史里了', 'ok', 6000);
    } catch (err) {
      toast(err.message || '导入失败', 'error', 10000);
    } finally {
      btn.disabled = false;
      btn.textContent = '导入';
    }
  }

  /* ── 事件 ─────────────────────────────────────────────── */

  function bindEvents() {
    $('#prompt').addEventListener('input', () => {
      updatePromptCount();
      syncFinalPrompt();
    });

    $('#optimize').addEventListener('click', optimizePrompt);
    $('#revert-prompt').addEventListener('click', () => {
      if (!state.optimizedFrom) return;
      $('#prompt').value = state.optimizedFrom;
      $('#revert-prompt').hidden = true;
      setNote('#optimize-note', '已还原成你原来写的那句');
      updatePromptCount();
      syncFinalPrompt();
    });

    $('#generate').addEventListener('click', generate);
    $('#verify-model').addEventListener('click', verifySelected);

    $('#model-select').addEventListener('change', (event) => {
      state.modelId = event.target.value;
      updateSizeLine();
      savePrefs();
    });

    $('#open-history').addEventListener('click', openDrawer);
    $('#history-clear').addEventListener('click', clearHistory);
    bindAccount();
    $('#history-search').addEventListener(
      'input',
      debounce((event) => renderHistoryList(event.target.value.trim()), 260)
    );
    $('#history-import').addEventListener('click', () => {
      const row = $('#import-row');
      row.hidden = !row.hidden;
      if (!row.hidden) $('#import-url').focus();
    });
    $('#import-submit').addEventListener('click', importFromUrl);
    $('#import-url').addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        importFromUrl();
      }
    });

    // 印相配方
    $('#save-preset').addEventListener('click', saveCurrentPreset);
    $('#preset-group').addEventListener('click', (event) => {
      const remove = event.target.closest('[data-preset-remove]');
      if (remove) {
        event.stopPropagation();
        removePreset(remove.dataset.presetRemove);
        return;
      }
      const chip = event.target.closest('[data-preset-id]');
      if (!chip) return;
      const id = chip.dataset.presetId;
      const preset = (state.recipes.builtin || []).concat(state.recipes.saved || []).find((p) => p.id === id);
      applyPreset(preset);
    });

    // 改图：从本地图片进来 / 取消
    $('#pick-source').addEventListener('click', () => $('#source-file').click());
    $('#source-file').addEventListener('change', (event) => {
      const file = event.target.files && event.target.files[0];
      editLocalFile(file);
      event.target.value = '';
    });
    $('#edit-cancel').addEventListener('click', () => {
      exitEditMode();
      toast('已退出改图，回到新出图', 'ok', 2600);
    });

    // 社区
    $('#open-community').addEventListener('click', openCommunity);
    $('#share-form').addEventListener('submit', submitShare);
    $('#community-list').addEventListener('click', (event) => {
      const card = event.target.closest('.card');
      if (!card) return;
      const entry = state.community.items.find((e) => e.id === card.dataset.entryId);
      if (!entry) return;
      const act = event.target.closest('[data-act]');
      if (!act) return;
      const kind = act.dataset.act;
      if (kind === 'like') toggleLike(entry.id);
      else if (kind === 'remix') remix(entry);
      else if (kind === 'unshare') unshare(entry.id);
      else if (kind === 'view-share') viewShared(entry);
    });

    // 分页：翻页时保留当前排序
    $('#community-pager').addEventListener('click', (event) => {
      const btn = event.target.closest('[data-page]');
      if (!btn || btn.disabled) return;
      const page = Number(btn.dataset.page);
      if (!Number.isFinite(page) || page < 1) return;
      loadCommunity(state.community.sort, page);
    });

    // 点相纸 / 历史里的操作按钮（事件委托：相纸会一直加新卡片）
    document.addEventListener('click', (event) => {
      const close = event.target.closest('[data-close]');
      if (close) {
        const what = close.dataset.close;
        if (what === 'viewer') closeViewer();
        else if (what === 'drawer') closeDrawer();
        else if (what === 'community') closeCommunity();
        else if (what === 'share') closeShare();
        else if (what === 'auth' && Auth) Auth.close();
        return;
      }
      const act = event.target.closest('[data-act]');
      if (!act || act.disabled) return;
      const holder = act.closest('.frame, .hist');
      if (!holder) return;
      const record = state.byId.get(holder.dataset.id);
      if (!record) return;
      const kind = act.dataset.act;
      if (kind === 'view') openViewer(record);
      else if (kind === 'download') download(record);
      else if (kind === 'copy') copyPrompt(record);
      else if (kind === 'delete') removeRecord(record.id);
      else if (kind === 'edit') editRecord(record);
      else if (kind === 'share') openShare(record);
    });

    $('#viewer-download').addEventListener('click', () => download(state.viewer));
    $('#viewer-copy').addEventListener('click', () => copyPrompt(state.viewer));
    $('#viewer-edit').addEventListener('click', () => {
      const record = state.viewer;
      if (!record) return;
      closeViewer();
      editRecord(record);
    });
    $('#viewer-share').addEventListener('click', () => {
      const record = state.viewer;
      if (!record) return;
      openShare(record);
    });

    bindZoom();
    bindDrawerResize();
    restoreDrawerWidths();
    // 社区列表的宽度一变（拖抽屉 / 开抽屉 / 窗口缩放）就重算每页张数
    watchCommunityGrid();

    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        if (!$('#share-dialog').hidden) {
          closeShare();
          return;
        }
        if (!$('#viewer').hidden) {
          closeViewer();
          return;
        }
        if (!$('#community-drawer').hidden) {
          closeCommunity();
          return;
        }
        if (!$('#history-drawer').hidden) closeDrawer();
        return;
      }
      // 看大图时用键盘放大：+ / - / 0
      if (!$('#viewer').hidden && (event.key === '+' || event.key === '=')) {
        event.preventDefault();
        zoomBy(1.5);
        return;
      }
      if (!$('#viewer').hidden && event.key === '-') {
        event.preventDefault();
        zoomBy(1 / 1.5);
        return;
      }
      if (!$('#viewer').hidden && event.key === '0') {
        event.preventDefault();
        resetZoom();
        return;
      }
      const mod = event.ctrlKey || event.metaKey;
      if (mod && event.key === 'Enter') {
        event.preventDefault();
        // 有浮层开着（分享框 / 看大图 / 抽屉）时不要偷偷开始出图 —— 那是要花钱的
        if (anyOverlayOpen()) return;
        if (!$('#generate').disabled) generate();
      }
    });
  }

  /* ── 启动 ─────────────────────────────────────────────── */

  /**
   * 账号：“谁在用”一变，所有按人取的东西都要重取一遍。
   *
   * 注意三件事：
   *   · 正在改的那张图属于上一个人 → 退出 / 换号后必须清掉，不然会拿别人的图当原图；
   *   · 看大图里的那张、分享框里的那张同理；
   *   · 相纸、配方、社区、计数全部重取 —— 宁可多一次请求，也不要留下上一个账号的残影。
   */
  async function onAccountChanged() {
    const signedIn = Boolean(Auth && Auth.state.user);
    exitEditMode();
    if (state.viewer) closeViewer();
    if (state.shareRecord) closeShare();
    state.shareRecord = null;
    state.sharedRecordIds = new Set();
    state.records = [];
    state.byId = new Map();
    state.plates = new Map();
    state.nextPlate = 1;
    state.stats = { count: 0, bytes: 0 };
    state.localCount = 0;
    $('#frames').innerHTML = '';
    updateCounts(state.stats);
    await loadHistory();
    loadPresets();
    loadCommunity(state.community.sort, 1);
    $('#account-name').textContent = signedIn ? Auth.state.user.name : '登录';
    renderAccountDialogMode();

    // 登录后如果「本机」那一桶里还有东西，主动说一声 —— 不然相纸突然空了会以为图丢了
    if (signedIn && state.localCount > 0) {
      toast(
        `登录后只看得到自己的作品。本机还有 ${state.localCount} 张没归属账号 —— 在「历史」里点「认领到我的账号」就能收过来`,
        'ok',
        9000
      );
    }
  }

  /** 对话框里的按钮：登录了才显示「退出 / 改密码」那一组 */
  function renderAccountDialogMode() {
    const signedIn = Boolean(Auth && Auth.state.user);
    const logoutBtn = $('#auth-logout');
    const pwForm = $('#auth-password-form');
    const tabs = $('.auth__tabs');
    if (logoutBtn) logoutBtn.hidden = !signedIn;
    if (pwForm) pwForm.hidden = !signedIn;
    if (tabs) tabs.hidden = signedIn;
    const who = $('#auth-current');
    if (who) {
      who.textContent = signedIn ? `现在是「${Auth.state.user.name}」` : '';
      who.hidden = !signedIn;
    }
  }

  function bindAccount() {
    if (!Auth) return;
    Auth.setToast(toast);

    $('#account-chip').addEventListener('click', () => {
      if (Auth.state.user) {
        // 登录着：直接打开「账号」面板（退出 / 改密码都在里面）
        Auth.open('login');
        renderAccountDialogMode();
      } else {
        Auth.open(Auth.state.registerOpen ? 'register' : 'login');
        renderAccountDialogMode();
      }
    });

    $('#auth-tab-login').addEventListener('click', () => Auth.setMode('login'));
    $('#auth-tab-register').addEventListener('click', () => Auth.setMode('register'));
    $('#auth-form').addEventListener('submit', (event) => Auth.submit(event));
    $('#auth-logout').addEventListener('click', () => Auth.logout());
    $('#auth-change-password').addEventListener('click', () => Auth.changePassword());
    const recoverForm = $('#auth-recover');
    if (recoverForm) recoverForm.addEventListener('submit', (event) => Auth.recoverSubmit(event));

    // 「认领本机作品」：抽屉里那行说明上的按钮
    $('#history-note').addEventListener('click', async (event) => {
      const btn = event.target.closest('[data-claim-local]');
      if (!btn) return;
      btn.disabled = true;
      btn.textContent = '认领中…';
      await Auth.claimLocal();
    });

    Auth.onChange(onAccountChanged);
  }

  async function boot() {
    bindEvents();
    updatePromptCount();

    let health;
    try {
      health = await Api.health();
    } catch (err) {
      $('#engine-badge').className = 'pill pill--offline';
      $('#engine-badge').textContent = '连不上服务';
      $('#model-line').textContent = err.message;
      $('#model-line').className = 'model__line mono note--error';
      $('#generate').disabled = true;
      toast(err.message, 'error', 12000);
      return;
    }

    // 尺寸表 / 风格表 / 提示词拼法来自共用的 styles.js，不跟后端要一份 JSON
    state.presets = Styles.listPresets();
    state.engine = health.engine;
    renderEngine();

    const prefs = loadPrefs();
    const preset = state.presets;
    const hasRatio = (prefs.ratio && preset.ratios.some((r) => r.ratio === prefs.ratio));
    state.ratio = hasRatio ? prefs.ratio : preset.defaultRatio || '1:1';
    state.tier = preset.tiers.includes(prefs.tier) ? prefs.tier : preset.defaultTier;
    state.styleId = preset.styles.some((s) => s.id === prefs.styleId) ? prefs.styleId : preset.defaultStyle;
    state.quality = preset.qualities.some((q) => q.id === prefs.quality) ? prefs.quality : preset.defaultQuality;
    state.modelId = prefs.modelId || '';

    renderChoosers();
    updateSizeLine();
    syncFinalPrompt();

    // 先问「我是谁」，再去取历史 / 配方 / 社区 —— 顺序反了会先画出上一个账号的东西
    if (Auth) {
      await Auth.refresh();
      renderAccountDialogMode();
      $('#account-chip').hidden = false;
    }

    await refreshModels(false);
    await loadHistory();
    await loadPresets();
    await loadCommunity('new');

    // 深链：#share=<社区条目 id> —— 别人把链接发过来，打开就直接看那一张
    openShareFromHash();

    if (state.engine && state.engine.live && (state.models && state.models.source === 'known')) {
      toast('账号列表里没认出能出图的模型，先按平台文档列了几个；点「检测」确认哪个真的能用', 'error', 9000);
    }
  }

  /** 处理 #share=<id>：打开社区抽屉并把那一张放大 */
  async function openShareFromHash() {
    const match = /^#share=(.+)$/.exec(window.location.hash || '');
    if (!match) return;
    const entryId = decodeURIComponent(match[1]);
    try {
      const out = await Api.community.get(entryId);
      if (!out || !out.entry) return;
      $('#community-drawer').hidden = false;
      await loadCommunity(state.community.sort);
      viewShared(out.entry);
    } catch {
      toast('这个分享链接已经失效了', 'error', 6000);
    }
  }

  boot();
})();
