/*!
 * 视图：上传题库（js/view-upload.js）
 *
 * 流程刻意分两步：先「解析预览」，再「确认入库」。
 * 因为题库格式太杂，直接入库等于把脏数据锁进库里 —— 先让人看一眼哪些题认出来了、哪些没认出来。
 */
(function () {
  'use strict';

  window.Views = window.Views || {};
  const { h, esc, typeLabel, toast, withBusy, errorMessage, fmtNumber } = window.ui;

  const FORMATS = [
    { ext: '.xlsx', hint: 'Excel 表格：认「题型/题目/选项A-D/答案/解析/章节」这些列名' },
    { ext: '.docx', hint: 'Word 文档：按「1. 题干 / A. 选项 / 答案：」的排版识别' },
    { ext: '.csv', hint: '逗号或制表符分隔，带不带表头都行' },
    { ext: '.txt', hint: '纯文本题库，和 Word 文档一样的识别规则' },
    { ext: '.json', hint: '数组或 {questions:[…]}，中英文键名都认' },
    { ext: '粘贴', hint: '从网页 / Word / PDF 里复制正文粘进来' },
  ];

  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('文件读不出来，换一个试试'));
      reader.readAsDataURL(file);
    });
  }

  window.Views.upload = {
    async render(ctx) {
      const bankId = ctx.bankId || null;
      const existing = bankId ? await window.api.bank(bankId).catch(() => null) : null;
      const wrap = h('div');
      let parsed = null;

      wrap.appendChild(
        h('nav', { class: 'crumb' }, [
          h('a', { href: '#/banks', text: '我的题库' }),
          h('span', { class: 'sep', text: '/' }),
          existing ? h('a', { href: `#/bank/${bankId}`, text: existing.bank.name }) : h('span', { text: '上传题库' }),
          h('span', { class: 'sep', text: '/' }),
          h('span', { text: existing ? '追加题目' : '新题库' }),
        ]),
      );

      wrap.appendChild(
        h('header', { class: 'page-head' }, [
          h('div', null, [
            h('h1', { text: existing ? `追加到「${existing.bank.name}」` : '上传题库' }),
            h('p', {
              class: 'sub',
              text: '认出多少题、认出哪些题型、哪几行没答案，都会先列给你看。确认之后再入库。',
            }),
          ]),
          h('a', { class: 'btn', href: '#/about', text: '格式说明' }),
        ]),
      );

      /* ── 结果区（解析后填充） ── */
      const resultHost = h('div');
      const showResult = (data) => {
        parsed = data;
        resultHost.replaceChildren(buildResult(data, existing, bankId, ctx));
        resultHost.scrollIntoView({ behavior: 'smooth', block: 'start' });
      };

      /* ── 一、选择文件 ── */
      const fileInput = h('input', { type: 'file', accept: '.xlsx,.docx,.csv,.tsv,.txt,.json,.md', style: { display: 'none' } });
      const dropzone = h('div', { class: 'dropzone', role: 'button', tabindex: '0' }, [
        h('div', { class: 'dz-mark', text: '⇪' }),
        h('h3', { text: '把题库文件拖到这里' }),
        h('p', { text: '或者点击选择文件 · xlsx / docx / csv / txt / json' }),
      ]);

      const handleParse = async (button, task, label) => {
        try {
          const data = await withBusy(button, task);
          if (!data) return;
          showResult(data);
          if (data.stats.total) toast(`${label}认出 ${data.stats.total} 道题`, 'ok');
          else toast('一条题目都没认出来，看看下面的提示', 'warn');
        } catch (err) {
          toast(errorMessage(err), 'warn');
        }
      };

      const pickFile = async (file) => {
        if (!file) return;
        const dataUrl = await readFileAsDataUrl(file);
        const base64 = dataUrl.includes(',') ? dataUrl.slice(dataUrl.indexOf(',') + 1) : dataUrl;
        await handleParse(dropzone, () => window.api.parseFile({ filename: file.name, dataBase64: base64 }), file.name);
      };

      dropzone.addEventListener('click', () => fileInput.click());
      dropzone.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          fileInput.click();
        }
      });
      fileInput.addEventListener('change', () => {
        pickFile(fileInput.files && fileInput.files[0]).catch((err) => toast(errorMessage(err), 'warn'));
      });
      ['dragenter', 'dragover'].forEach((name) => {
        dropzone.addEventListener(name, (event) => {
          event.preventDefault();
          dropzone.classList.add('is-hot');
        });
      });
      ['dragleave', 'drop'].forEach((name) => {
        dropzone.addEventListener(name, (event) => {
          event.preventDefault();
          dropzone.classList.remove('is-hot');
        });
      });
      dropzone.addEventListener('drop', (event) => {
        const file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
        pickFile(file).catch((err) => toast(errorMessage(err), 'warn'));
      });

      const fileCard = h('section', { class: 'card' }, [
        h('div', { class: 'card-head' }, [h('h2', { text: '① 选择文件' })]),
        h('div', { style: { padding: '18px 20px' } }, [dropzone, fileInput]),
        h('div', { class: 'format-list' }, FORMATS.map((item) =>
          h('div', { class: 'format-item' }, [h('b', { text: item.ext }), h('span', { text: item.hint })]),
        )),
      ]);

      /* ── 二、粘贴文本 ── */
      const pasteArea = h('textarea', {
        class: 'textarea',
        placeholder: '把题库正文粘进来，例如：\n\n一、单选题\n1. 下列哪项是安全生产的第一责任人？（ ）\nA. 安全员\nB. 主要负责人\n答案：B\n解析：安全生产法规定…',
      });
      const pasteCard = h('section', { class: 'card' }, [
        h('div', { class: 'card-head' }, [
          h('h2', { text: '② 或者直接粘贴文本' }),
          h('span', { class: 'muted', style: { fontSize: '12px' }, text: '从 Word / 网页 / PDF 复制正文即可' }),
        ]),
        h('div', { style: { padding: '18px 20px', display: 'grid', gap: '12px' } }, [
          pasteArea,
          h('div', { style: { display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' } }, [
            h('button', {
              class: 'btn btn-primary',
              type: 'button',
              text: '解析这段文本',
              on: {
                click: (event) => {
                  const text = pasteArea.value.trim();
                  if (!text) {
                    toast('先把题目粘进来', 'warn');
                    return;
                  }
                  handleParse(event.currentTarget, () => window.api.parseText({ text, name: '粘贴导入' }), '粘贴内容');
                },
              },
            }),
            h('span', { class: 'muted', style: { fontSize: '12px' }, text: '支持「答案：A」「【答案】A」「正确答案:A」等多种写法' }),
          ]),
        ]),
      ]);

      wrap.appendChild(h('div', { class: 'upload-grid' }, [fileCard, pasteCard]));
      wrap.appendChild(h('div', { style: { marginTop: '14px' } }, [resultHost]));

      return wrap;
    },
  };

  /** 解析结果面板 */
  function buildResult(data, existing, bankId, ctx) {
    const stats = data.stats || { total: 0, types: [], chapters: [] };
    const card = h('section', { class: 'card' });

    card.appendChild(
      h('div', { class: 'card-head' }, [
        h('h2', { text: '③ 解析结果' }),
        h('div', { class: 'head-acts' }, [
          h('span', { class: 'tag tag-blue', text: `来源：${data.format || '文本'}` }),
          h('span', { class: 'tag tag-jade', text: `${fmtNumber(stats.total)} 道题` }),
          data.warningTotal ? h('span', { class: 'tag tag-gold', text: `${data.warningTotal} 条提示` }) : null,
        ]),
      ]),
    );

    const body = h('div', { class: 'parse-result', style: { padding: '18px 20px' } });

    if (!stats.total) {
      body.appendChild(
        h('div', { class: 'empty', style: { padding: '24px 0' } }, [
          h('div', { class: 'empty-mark', text: '!' }),
          h('h3', { text: '一条题目都没认出来' }),
          h('p', {
            text: '多半是排版里缺少「答案」这一行。可以打开下面的提示看具体卡在哪一行，也可以到「关于与格式说明」里看一份能被识别的样例。',
          }),
          h('a', { class: 'btn', href: '#/about', text: '看格式说明' }),
        ]),
      );
      card.appendChild(body);
      return card;
    }

    /* 题型分布 */
    if (stats.types && stats.types.length) {
      body.appendChild(
        h('div', { class: 'chips' }, stats.types.map((item) =>
          h('span', { class: 'chip', text: `${typeLabel(item.key)} ${item.count}` }),
        )),
      );
    }

    /* 章节 */
    if (stats.chapters && stats.chapters.length > 1) {
      body.appendChild(
        h('div', null, [
          h('p', { class: 'muted', style: { fontSize: '12.5px', marginBottom: '6px' }, text: `识别到 ${stats.chapters.length} 个章节：` }),
          h('div', { class: 'chips' }, stats.chapters.slice(0, 12).map((item) => h('span', { class: 'chip', text: `${item.name}（${item.count}）` }))),
        ]),
      );
    }

    /* 提示 */
    if (data.warnings && data.warnings.length) {
      body.appendChild(
        h('div', null, [
          h('p', { class: 'muted', style: { fontSize: '12.5px', marginBottom: '6px' }, text: '下面这些没有导入（前 60 条）：' }),
          h('div', { class: 'warn-list' }, data.warnings.map((item) =>
            h('div', { class: 'warn-item' }, [h('b', { text: String(item.line) }), h('span', { text: item.message })]),
          )),
        ]),
      );
    }

    /* ── 入库动作：放在最上面（曾经放在 20 条预览下面，545 题的预览有两千多像素高，
       按钮掉到屏幕外，用户以为「传上去了但题库没出现」） ── */
    const errorLine = h('p', { class: 'import-error', hidden: true });

    const doImport = async (button, payload) => {
      errorLine.hidden = true;
      try {
        const result = await withBusy(button, () => window.api.importParsed({ token: data.token, ...payload }));
        toast(`已导入 ${result.added} 道题${result.created ? '，并新建了题库' : ''}`, 'ok');
        ctx.go(`#/bank/${result.bankId}`);
      } catch (err) {
        const message = errorMessage(err);
        errorLine.hidden = false;
        errorLine.textContent =
          err && err.status === 410
            ? '导入失败：这次解析结果已经过期了（超过 2 小时），请重新选一次文件解析。'
            : `导入失败：${message}。可以再点一次按钮重试；一直不行就把这段信息发给我。`;
        toast(message, 'warn');
      }
    };

    const buildActions = (compact) => {
      const row = h('div', { style: { display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'flex-end' } });
      if (existing) {
        row.append(
          h('button', {
            class: 'btn btn-primary',
            type: 'button',
            text: `追加到「${existing.bank.name}」`,
            on: { click: (event) => doImport(event.currentTarget, { bankId, mode: 'append' }) },
          }),
          h('button', {
            class: 'btn',
            type: 'button',
            text: '覆盖（先清空这个题库的旧题）',
            on: {
              click: async (event) => {
                const yes = await window.ui.confirmDialog({
                  title: '覆盖题库题目',
                  message: '这个题库里现有的题目会被清空（做过的进度和错题记录可能对不上，建议先去错题本看一眼）。',
                  okText: '覆盖导入',
                  danger: true,
                });
                if (yes) doImport(event.currentTarget, { bankId, mode: 'replace' });
              },
            },
          }),
        );
      } else {
        const nameInput = h('input', { class: 'input', value: data.suggestedName || '新题库', style: { maxWidth: '320px' } });
        row.append(
          h('div', { class: 'field', style: { flex: '1 1 220px', maxWidth: '320px' } }, [
            h('label', { text: '题库名称' }),
            nameInput,
          ]),
          h('button', {
            class: 'btn btn-primary',
            type: 'button',
            text: '导入为新题库',
            on: { click: (event) => doImport(event.currentTarget, { name: nameInput.value.trim() || data.suggestedName }) },
          }),
          compact ? null : h('a', { class: 'btn', href: '#/banks', text: '先不导，回题库列表' }),
        );
      }
      return row;
    };

    const importBar = h('div', { class: 'import-bar' }, [
      h('div', { class: 'import-bar-main' }, [
        h('span', { class: 'import-bar-mark', text: '↓' }),
        h('div', { style: { minWidth: '0' } }, [
          h('strong', { text: existing ? `认出 ${fmtNumber(stats.total)} 道题，确认后追加进题库` : `认出 ${fmtNumber(stats.total)} 道题，确认后入库` }),
          h('p', {
            class: 'muted',
            style: { fontSize: '12px', marginTop: '2px' },
            text: '现在还没有写进题库：点下面的按钮才算导入完成。离开这个页面前记得点一下。',
          }),
        ]),
      ]),
      buildActions(false),
      errorLine,
    ]);

    body.appendChild(importBar);

    /* 题型分布 */
    if (stats.types && stats.types.length) {
      body.appendChild(
        h('div', { class: 'chips' }, stats.types.map((item) =>
          h('span', { class: 'chip', text: `${typeLabel(item.key)} ${item.count}` }),
        )),
      );
    }

    /* 章节 */
    if (stats.chapters && stats.chapters.length > 1) {
      body.appendChild(
        h('div', null, [
          h('p', { class: 'muted', style: { fontSize: '12.5px', marginBottom: '6px' }, text: `识别到 ${stats.chapters.length} 个章节：` }),
          h('div', { class: 'chips' }, stats.chapters.slice(0, 12).map((item) => h('span', { class: 'chip', text: `${item.name}（${item.count}）` }))),
        ]),
      );
    }

    /* 提示 */
    if (data.warnings && data.warnings.length) {
      body.appendChild(
        h('div', null, [
          h('p', { class: 'muted', style: { fontSize: '12.5px', marginBottom: '6px' }, text: '下面这些没有导入（前 60 条）：' }),
          h('div', { class: 'warn-list' }, data.warnings.map((item) =>
            h('div', { class: 'warn-item' }, [h('b', { text: String(item.line) }), h('span', { text: item.message })]),
          )),
        ]),
      );
    }

    /* 预览：默认只看 5 条，够判断「认没认对」，不把入库按钮挤到屏幕外 */
    const previewCount = data.preview.length;
    const previewBox = h('div');
    const previewList = h('div');
    let expanded = false;

    const renderPreview = () => {
      const show = expanded ? previewCount : Math.min(5, previewCount);
      previewList.replaceChildren(
        ...data.preview.slice(0, show).map((question, index) =>
          h('div', { class: 'preview-item' }, [
            h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', marginBottom: '4px' } }, [
              h('span', { class: 'tag tag-blue', text: typeLabel(question.type) }),
              h('span', { class: 'muted num', style: { fontSize: '11.5px' }, text: `#${index + 1}` }),
              question.chapter ? h('span', { class: 'muted', style: { fontSize: '11.5px' }, text: question.chapter }) : null,
            ]),
            h('div', { class: 'pv-stem', text: question.stem }),
            question.options
              ? h('div', { class: 'pv-opts' }, question.options.map((option) => h('span', { text: `${option.key}. ${option.text}` })))
              : null,
            h('div', { class: 'pv-ans', text: `答案：${window.ui.answerLabel(question) || '（无）'}` }),
          ]),
        ),
      );
    };
    renderPreview();

    previewBox.append(
      h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', marginBottom: '8px' } }, [
        h('p', { class: 'muted', style: { fontSize: '12.5px' }, text: `预览（共 ${fmtNumber(stats.total)} 道题，下面只展示前 ${Math.min(5, previewCount)} 道）：` }),
        previewCount > 5
          ? h('button', {
              class: 'btn btn-sm btn-ghost',
              type: 'button',
              text: '展开更多预览',
              on: {
                click: (event) => {
                  expanded = !expanded;
                  event.currentTarget.textContent = expanded ? '收起' : '展开更多预览';
                  renderPreview();
                },
              },
            })
          : null,
      ]),
      previewList,
    );
    body.appendChild(previewBox);

    /* 底部再放一份：有人习惯滚到底再点 */
    body.appendChild(h('div', { style: { paddingTop: '14px', borderTop: '1px solid var(--line-soft)', display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'flex-end' } }, [buildActions(true)]));

    card.appendChild(body);
    return card;
  }
})();
