/*!
 * 视图：我的题库（js/view-banks.js）
 * 参考机考平台的列表页：上面一排动作，下面一张表，搜索框留在右上。
 */
(function () {
  'use strict';

  window.Views = window.Views || {};
  const { h, fmtDate, fmtNumber, typeLabel, toast, withBusy, confirmDialog, promptDialog, errorMessage } = window.ui;
  const Auth = window.Auth;

  function typeSummary(byType) {
    const entries = Object.entries(byType || {}).filter(([, count]) => count > 0);
    if (!entries.length) return h('span', { class: 'muted', text: '—' });
    return h(
      'div',
      { class: 'type-dots' },
      entries.map(([type, count]) => h('span', { class: 'type-dot' }, [h('span', { text: typeLabel(type) }), h('span', { class: 'num', text: String(count) })])),
    );
  }

  window.Views.banks = {
    async render(ctx) {
      const keyword = (ctx.query.get('q') || '').trim();
      const data = await window.api.banks();
      const banks = data.banks || [];
      const filtered = keyword
        ? banks.filter((bank) => `${bank.name} ${bank.desc || ''}`.toLowerCase().includes(keyword.toLowerCase()))
        : banks;

      const wrap = h('div');

      const searchInput = h('input', {
        type: 'search',
        placeholder: '搜索题库名称',
        value: keyword,
        'aria-label': '搜索题库',
      });
      const runSearch = () => {
        const value = searchInput.value.trim();
        ctx.go(value ? `#/banks?q=${encodeURIComponent(value)}` : '#/banks');
      };
      searchInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') runSearch();
      });

      const toolbar = h('div', { class: 'list-toolbar' }, [
        h('div', { class: 'chips' }, [
          h('button', { class: 'chip is-active', type: 'button', text: `我的题库 ${banks.length}` }),
          h('button', {
            class: 'chip',
            type: 'button',
            text: '＋ 新建空题库',
            on: {
              click: async () => {
                const name = await promptDialog({ title: '新建空题库', label: '题库名称', placeholder: '例如：2026 年安全知识题库', okText: '创建' });
                if (!name || !name.trim()) return;
                try {
                  const created = await window.api.createBank(name.trim(), '');
                  toast('题库建好了，接着可以导入题目', 'ok');
                  ctx.go(`#/bank/${created.bank.id}/upload`);
                } catch (err) {
                  toast(errorMessage(err), 'warn');
                }
              },
            },
          }),
          h('button', {
            class: 'chip',
            type: 'button',
            text: '导入演示题库',
            on: {
              click: async (event) => {
                try {
                  const result = await withBusy(event.currentTarget, () => window.api.importDemo());
                  toast(`演示题库已导入，共 ${result.total} 题`, 'ok');
                  ctx.go(`#/bank/${result.bankId}`);
                } catch (err) {
                  toast(errorMessage(err), 'warn');
                }
              },
            },
          }),
        ]),
        h('span', { class: 'grow' }),
        h('label', { class: 'list-search' }, [searchInput, h('button', { class: 'btn btn-sm btn-ghost', type: 'button', text: '搜索', on: { click: runSearch } })]),
      ]);

      wrap.appendChild(
        h('header', { class: 'page-head' }, [
          h('div', null, [
            h('h1', { text: '我的题库' }),
            h('p', {
              class: 'sub',
              text: Auth && Auth.state.actor
                ? `${Auth.state.actor.name} 的题库，别人上传的不会出现在这里。`
                : '每个题库独立统计进度、错题和考试记录。点题库名进入练习。',
            }),
          ]),
          h('div', { style: { display: 'flex', gap: '8px' } }, [
            Auth && !Auth.state.actor && Auth.state.available
              ? h('button', { class: 'btn', type: 'button', text: '登录', on: { click: () => Auth.openLogin() } })
              : null,
            h('a', { class: 'btn btn-primary', href: '#/upload', text: '上传题库' }),
          ]),
        ]),
      );

      /* ── 当前身份：游客看全部 / 登录后只看自己的 ── */
      const authState = Auth ? Auth.state : null;
      if (authState && authState.loaded) {
        const scopeBar = h('div', { class: 'scope-bar' }, [
          h('span', {
            class: `tag ${authState.actor ? 'tag-jade' : 'tag-blue'}`,
            text: authState.actor ? `已登录：${authState.actor.name}` : '游客模式',
          }),
          h('span', {
            text: authState.actor
              ? `这里只显示你自己的题库${authState.counts.public ? `，另有 ${authState.counts.public} 个无主题库也可以认领` : ''}。`
              : `未登录能看到全部 ${authState.counts.total} 个题库；登录后只会看到自己上传的。`,
          }),
          h('div', { class: 'scope-acts' }, [
            authState.actor && authState.counts.public > 0
              ? h('button', {
                  class: 'btn btn-sm',
                  type: 'button',
                  text: `认领 ${authState.counts.public} 个无主题库`,
                  on: {
                    click: async (event) => {
                      const button = event.currentTarget;
                      button.disabled = true;
                      await Auth.claimAll();
                    },
                  },
                })
              : null,
            !authState.actor && authState.available
              ? h('span', { class: 'muted', style: { fontSize: '12px' }, text: '登录 → 只看自己的题库' })
              : null,
          ]),
        ]);
        wrap.appendChild(scopeBar);
      }

      const card = h('section', { class: 'card' }, [toolbar]);

      if (!filtered.length) {
        card.appendChild(
          h('div', { class: 'empty' }, [
            h('div', { class: 'empty-mark', text: keyword ? '?' : '卷' }),
            h('h3', { text: keyword ? `没有匹配「${keyword}」的题库` : authState && authState.actor ? '你还没有题库' : '还没有题库' }),
            h('p', {
              text: keyword
                ? '换个关键词试试，或者清空搜索看全部。'
                : authState && authState.actor
                  ? '你是登录状态，所以看不到别人和无主题库之外的题库。把自己那份传上来，或者先退出登录看看全部。'
                  : '先把题库传上来：支持 xlsx / docx / csv / txt / json，也可以直接粘贴题目文本。',
            }),
            keyword
              ? h('a', { class: 'btn', href: '#/banks', text: '看全部题库' })
              : h('a', { class: 'btn btn-primary', href: '#/upload', text: '上传题库' }),
          ]),
        );
      } else {
        const rows = filtered.map((bank, index) =>
          h('tr', null, [
            h('td', { class: 'num muted', text: String(index + 1).padStart(2, '0') }),
            h('td', null, [
              h('div', { class: 'bank-name-cell' }, [
                h('span', { class: `bank-mark${index % 3 === 1 ? ' seal' : ''}`, text: (bank.name || '题')[0] }),
                h('div', null, [
                  h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } }, [
                    h('a', { class: 'cell-name', href: `#/bank/${bank.id}`, text: bank.name }),
                    Auth && authState && authState.actor ? Auth.ownerTag(bank) : null,
                  ]),
                  bank.desc ? h('div', { class: 'muted', style: { fontSize: '12px', marginTop: '2px' }, text: bank.desc.slice(0, 46) }) : null,
                ]),
              ]),
            ]),
            h('td', null, [typeSummary(bank.byType)]),
            h('td', { class: 'num muted nowrap', text: fmtDate(bank.createdAt || bank.updatedAt) }),
            h('td', { class: 'num', text: fmtNumber(bank.count) }),
            h('td', null, [
              h('div', { class: 'cell-acts' }, [
                h('a', { href: `#/bank/${bank.id}/practice?mode=sequential`, text: '练习' }),
                h('a', { href: `#/bank/${bank.id}/exam`, text: '模拟考试' }),
                h('a', { href: `#/bank/${bank.id}/wrong`, text: '错题本' }),
                h('a', { href: `#/bank/${bank.id}/manage`, text: '试题管理' }),
                h('button', {
                  class: 'danger',
                  type: 'button',
                  text: '删除',
                  on: {
                    click: async () => {
                      const yes = await confirmDialog({
                        title: '删除题库',
                        message: `「${bank.name}」里的 ${bank.count} 道题、做过的进度、错题本和考试记录都会被删掉，无法恢复。`,
                        okText: '删除',
                        danger: true,
                      });
                      if (!yes) return;
                      try {
                        await window.api.deleteBank(bank.id);
                        toast('题库已删除');
                        window.App.render();
                      } catch (err) {
                        toast(errorMessage(err), 'warn');
                      }
                    },
                  },
                }),
              ]),
            ]),
          ]),
        );

        const table = h('table', { class: 'table' }, [
          h('thead', null, [
            h('tr', null, ['编号', '题库名称', '题型构成', '添加时间', '题目数量', '操作'].map((label, i) =>
              h('th', { text: label, style: i === 5 ? { textAlign: 'right' } : undefined }),
            )),
          ]),
          h('tbody', null, rows),
        ]);
        card.appendChild(h('div', { class: 'table-wrap' }, [table]));
      }

      wrap.appendChild(card);
      return wrap;
    },
  };
})();
