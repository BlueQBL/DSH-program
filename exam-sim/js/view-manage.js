/*!
 * 视图：试题管理（js/view-manage.js）
 * 题库里最脏的活在这里：筛、搜、改一道题、删一道题、手写一道新题。
 */
(function () {
  'use strict';

  window.Views = window.Views || {};
  const { h, typeLabel, TYPE_LABEL, formatStem, toast, modal, confirmDialog, errorMessage, withBusy, answerLabel } = window.ui;

  const PAGE_SIZE = 30;
  const TYPE_KEYS = Object.keys(TYPE_LABEL);
  const CHOICE_TYPES = ['single', 'multiple', 'indef', 'judge'];

  /** 新增 / 编辑共用一张表单：题型、题干、选项、答案、解析、章节 */
  function questionForm({ question, onSave }) {
    const initial = question || { type: 'single', stem: '', options: [], answerRaw: '' };

    const typeSelect = h('select', { class: 'select' }, TYPE_KEYS.map((key) =>
      h('option', { value: key, text: typeLabel(key), selected: key === initial.type }),
    ));
    const stemArea = h('textarea', { class: 'textarea', placeholder: '题干。换行可以直接换行。' });
    stemArea.value = initial.stem || '';
    const analyzeArea = h('textarea', { class: 'textarea', style: { minHeight: '80px' }, placeholder: '解析（可不填）' });
    analyzeArea.value = initial.analyze || '';
    const chapterInput = h('input', { class: 'input', placeholder: '章节（可不填）', value: initial.chapter || '' });

    const optionInputs = ['A', 'B', 'C', 'D', 'E', 'F'].map((key) => {
      const existing = (initial.options || []).find((option) => option.key === key);
      const input = h('input', { class: 'input', placeholder: `选项 ${key}`, value: existing ? existing.text : '' });
      return { key, input, row: h('div', { class: 'fill-row' }, [h('span', { class: 'idx', text: key }), input]) };
    });

    const answerInput = h('input', { class: 'input', placeholder: '答案' });
    if (initial.answerRaw) answerInput.value = initial.answerRaw;
    else if (initial.answer) answerInput.value = Array.isArray(initial.answer) ? initial.answer.join('') : String(initial.answer);

    const answerHint = h('p', { class: 'muted', style: { fontSize: '12px' } });
    const optionsBox = h('div', { class: 'fill-area' }, optionInputs.map((item) => item.row));

    const syncType = () => {
      const type = typeSelect.value;
      const isChoice = CHOICE_TYPES.includes(type);
      optionsBox.hidden = !isChoice;
      if (type === 'judge') {
        answerHint.textContent = '判断题答案写「正确」或「错误」即可，选项会自动生成。';
        answerInput.placeholder = '正确 / 错误';
      } else if (type === 'fill') {
        answerHint.textContent = '多个空用「；」隔开，例如：控制器；存储器。同一个空多种写法用「/」隔开。';
        answerInput.placeholder = '答案，例如：控制器；存储器';
      } else if (type === 'multiple' || type === 'indef') {
        answerHint.textContent = '多选答案写在一起，例如：ABD。';
        answerInput.placeholder = '例如：ABD';
      } else if (type === 'single') {
        answerHint.textContent = '单选答案写一个字母，例如：B。';
        answerInput.placeholder = '例如：B';
      } else {
        answerHint.textContent = '主观题填参考答案（要点即可），不参与自动判分。';
        answerInput.placeholder = '参考答案 / 要点';
      }
    };
    typeSelect.addEventListener('change', syncType);

    const body = h('div', { style: { display: 'grid', gap: '14px' } }, [
      h('div', { class: 'field' }, [h('label', { text: '题型' }), typeSelect]),
      h('div', { class: 'field' }, [h('label', { text: '题干' }), stemArea]),
      optionsBox,
      h('div', { class: 'field' }, [h('label', { text: '答案' }), answerInput, answerHint]),
      h('div', { class: 'field' }, [h('label', { text: '解析' }), analyzeArea]),
      h('div', { class: 'field' }, [h('label', { text: '章节' }), chapterInput]),
    ]);

    syncType();

    return modal({
      title: question ? '编辑这道题' : '新增一道题',
      wide: true,
      body,
      actions: [
        { label: '取消', value: null },
        { label: question ? '保存' : '添加', value: 'save', kind: 'primary' },
      ],
    }).then((value) => {
      if (value !== 'save') return null;
      const type = typeSelect.value;
      const payload = {
        type,
        stem: stemArea.value.trim(),
        analyze: analyzeArea.value.trim(),
        chapter: chapterInput.value.trim(),
        answer: answerInput.value.trim(),
      };
      if (CHOICE_TYPES.includes(type)) {
        payload.options = optionInputs.map((item) => ({ key: item.key, text: item.input.value.trim() })).filter((option) => option.text);
      }
      return onSave(payload);
    });
  }

  window.Views.manage = {
    async render(ctx) {
      const id = ctx.bankId;
      const type = ctx.query.get('type') || '';
      const chapter = ctx.query.get('chapter') || '';
      const keyword = (ctx.query.get('q') || '').trim();
      const offset = Math.max(0, Number(ctx.query.get('offset')) || 0);

      const detail = await window.api.bank(id);
      const bank = detail.bank;
      const list = await window.api.questions(id, { type, chapter, q: keyword, offset, limit: PAGE_SIZE });

      const wrap = h('div');
      wrap.appendChild(
        h('nav', { class: 'crumb' }, [
          h('a', { href: '#/banks', text: '我的题库' }),
          h('span', { class: 'sep', text: '/' }),
          h('a', { href: `#/bank/${id}`, text: bank.name }),
          h('span', { class: 'sep', text: '/' }),
          h('span', { text: '试题管理' }),
        ]),
      );

      const goWith = (patch) => {
        const next = new URLSearchParams();
        const merged = { type, chapter, q: keyword, offset: 0, ...patch };
        for (const [key, value] of Object.entries(merged)) {
          if (value) next.set(key, String(value));
        }
        const tail = next.toString();
        ctx.go(`#/bank/${id}/manage${tail ? `?${tail}` : ''}`);
      };

      const typeSelect = h('select', { class: 'select', style: { width: 'auto' } }, [
        h('option', { value: '', text: `全部题型（${bank.count}）`, selected: !type }),
        ...TYPE_KEYS.map((key) => {
          const count = (bank.byType || {})[key] || 0;
          return h('option', { value: key, text: `${typeLabel(key)}（${count}）`, selected: key === type, disabled: !count });
        }),
      ]);
      typeSelect.addEventListener('change', () => goWith({ type: typeSelect.value }));

      const chapterSelect = h('select', { class: 'select', style: { width: 'auto' } }, [
        h('option', { value: '', text: '全部章节', selected: !chapter }),
        ...(bank.chapters || []).map((item) =>
          h('option', { value: item.name, text: `${item.name}（${item.count}）`, selected: item.name === chapter }),
        ),
      ]);
      chapterSelect.addEventListener('change', () => goWith({ chapter: chapterSelect.value }));

      const searchInput = h('input', { class: 'input', style: { maxWidth: '260px' }, placeholder: '搜题干或选项', value: keyword });
      searchInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') goWith({ q: searchInput.value.trim() });
      });

      const readOnly = detail.canWrite === false;

      wrap.appendChild(
        h('header', { class: 'page-head' }, [
          h('div', null, [
            h('h1', { text: '试题管理' }),
            h('p', {
              class: 'sub',
              text: readOnly
                ? `共 ${bank.count} 道题。这个题库不属于你，只能看不能改。`
                : `共 ${bank.count} 道题。题库认错了哪道题，在这里直接改。`,
            }),
          ]),
          h('div', { style: { display: 'flex', gap: '8px' } }, [
            readOnly ? null : h('a', { class: 'btn', href: `#/bank/${id}/upload`, text: '追加导入' }),
            readOnly ? null : h('button', {
              class: 'btn btn-primary',
              type: 'button',
              text: '＋ 新增题目',
              on: {
                click: () => {
                  questionForm({
                    onSave: async (payload) => {
                      try {
                        await window.api.addQuestion(id, payload);
                        toast('已添加一道题', 'ok');
                        window.App.render();
                      } catch (err) {
                        toast(errorMessage(err), 'warn');
                      }
                    },
                  });
                },
              },
            }),
          ]),
        ]),
      );

      const filterBar = h('div', { class: 'manage-filter' }, [
        typeSelect,
        chapterSelect,
        searchInput,
        h('button', { class: 'btn btn-sm', type: 'button', text: '搜索', on: { click: () => goWith({ q: searchInput.value.trim() }) } }),
        (type || chapter || keyword) ? h('button', { class: 'btn btn-sm btn-ghost', type: 'button', text: '清空筛选', on: { click: () => ctx.go(`#/bank/${id}/manage`) } }) : null,
        h('span', { class: 'spacer' }),
        h('span', { class: 'muted', style: { fontSize: '12px' }, text: `筛出 ${list.total} 道` }),
      ]);

      const card = h('section', { class: 'card' }, [filterBar]);

      if (!list.items.length) {
        card.appendChild(
          h('div', { class: 'empty' }, [
            h('div', { class: 'empty-mark', text: '?' }),
            h('h3', { text: '没有匹配的题目' }),
            h('p', { text: readOnly ? '换个关键词或题型试试。' : '换个关键词或题型试试。也可以直接在这条题库里手写一道题。' }),
            readOnly
              ? h('a', { class: 'btn', href: `#/bank/${id}`, text: '回题库' })
              : h('button', {
                  class: 'btn btn-primary',
                  type: 'button',
                  text: '新增题目',
                  on: {
                    click: () => {
                      questionForm({
                        onSave: async (payload) => {
                          try {
                            await window.api.addQuestion(id, payload);
                            toast('已添加一道题', 'ok');
                            window.App.render();
                          } catch (err) {
                            toast(errorMessage(err), 'warn');
                          }
                        },
                      });
                    },
                  },
                }),
          ]),
        );
        wrap.appendChild(card);
        return wrap;
      }

      for (const question of list.items) {
        card.appendChild(
          h('div', { class: 'q-list-item' }, [
            h('span', { class: 'ql-idx', text: question.id }),
            h('div', { class: 'ql-main' }, [
              h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } }, [
                h('span', { class: 'tag tag-blue', text: typeLabel(question.type) }),
                question.chapter ? h('span', { class: 'muted', style: { fontSize: '11.5px' }, text: question.chapter }) : null,
                question.from ? h('span', { class: 'muted num', style: { fontSize: '11.5px' }, text: `原题号 ${question.from}` }) : null,
              ]),
              h('div', { class: 'ql-stem', html: formatStem(question.stem) }),
              question.options ? h('div', { class: 'muted', style: { fontSize: '12.5px', marginTop: '4px' }, text: question.options.map((option) => `${option.key}. ${option.text}`).join('　') }) : null,
              h('div', { class: 'ql-ans', text: `答案：${answerLabel(question) || '—'}` }),
            ]),
            h('div', { class: 'ql-acts' }, readOnly ? [] : [
              h('button', {
                class: 'btn btn-sm',
                type: 'button',
                text: '编辑',
                on: {
                  click: () =>
                    questionForm({
                      question,
                      onSave: async (payload) => {
                        try {
                          await window.api.patchQuestion(id, question.id, payload);
                          toast('已保存', 'ok');
                          window.App.render();
                        } catch (err) {
                          toast(errorMessage(err), 'warn');
                        }
                      },
                    }),
                },
              }),
              h('button', {
                class: 'btn btn-sm btn-ghost',
                type: 'button',
                text: '删除',
                on: {
                  click: async () => {
                    const yes = await confirmDialog({
                      title: '删除这道题',
                      message: '删掉后这道题不会出现在练习和考试里，错题本里对应的记录也会失效。',
                      okText: '删除',
                      danger: true,
                    });
                    if (!yes) return;
                    try {
                      await window.api.deleteQuestion(id, question.id);
                      toast('已删除', 'ok');
                      window.App.render();
                    } catch (err) {
                      toast(errorMessage(err), 'warn');
                    }
                  },
                },
              }),
            ]),
          ]),
        );
      }

      const pager = h('div', { class: 'pager' }, [
        h('button', {
          class: 'btn btn-sm',
          type: 'button',
          text: '← 上一页',
          disabled: offset === 0,
          on: { click: () => goWith({ offset: Math.max(0, offset - PAGE_SIZE) }) },
        }),
        h('span', { class: 'num', text: `${offset + 1} - ${Math.min(offset + PAGE_SIZE, list.total)} / ${list.total}` }),
        h('button', {
          class: 'btn btn-sm',
          type: 'button',
          text: '下一页 →',
          disabled: offset + PAGE_SIZE >= list.total,
          on: { click: () => goWith({ offset: offset + PAGE_SIZE }) },
        }),
      ]);
      card.appendChild(pager);

      wrap.appendChild(card);
      return wrap;
    },
  };
})();
