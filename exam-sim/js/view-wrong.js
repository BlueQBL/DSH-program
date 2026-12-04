/*!
 * 视图：错题本（js/view-wrong.js）
 * 红色统计条照参考站的错题页做：错误率 / 全部错题 / 今日错题 / 举一反三。
 * 下面三张分布图（题型 / 章节 / 错题次数）回答的是同一个问题：该从哪儿开始收拾。
 */
(function () {
  'use strict';

  window.Views = window.Views || {};
  const { h, typeLabel, toast, confirmDialog, errorMessage, fmtDate, modal } = window.ui;

  function distBlock(rows, emptyText) {
    if (!rows.length) return h('p', { class: 'muted', style: { padding: '18px 20px', fontSize: '13px' }, text: emptyText });
    const max = Math.max(...rows.map((row) => row.count), 1);
    return h(
      'div',
      { class: 'dist-row' },
      rows.map((row) =>
        h('div', { class: 'dist-item' }, [
          h('span', { class: 'k', title: row.name, text: row.name }),
          h('div', { class: 'bar seal' }, [h('span', { style: { width: `${Math.max(4, (row.count / max) * 100)}%` } })]),
          h('span', { class: 'n', text: String(row.count) }),
        ]),
      ),
    );
  }

  window.Views.wrong = {
    async render(ctx) {
      const id = ctx.bankId;
      const data = await window.api.wrong(id);
      const detail = await window.api.bank(id).catch(() => null);
      const progress = data.progress;
      const items = data.items || [];
      const bankName = detail ? detail.bank.name : '题库';
      const wrap = h('div');

      wrap.appendChild(
        h('nav', { class: 'crumb' }, [
          h('a', { href: '#/banks', text: '我的题库' }),
          h('span', { class: 'sep', text: '/' }),
          h('a', { href: `#/bank/${id}`, text: bankName }),
          h('span', { class: 'sep', text: '/' }),
          h('span', { text: '错题本' }),
        ]),
      );

      /* ── 红条统计 ── */
      const errorRate = progress.answered ? Math.round(((progress.answered - progress.correct) / progress.answered) * 1000) / 10 : 0;
      wrap.appendChild(
        h('section', { class: 'wrong-hero' }, [
          h('div', { class: 'wh-item' }, [h('div', { class: 'k', text: '错误率' }), h('div', { class: 'v' }, [h('span', { text: String(errorRate) }), h('small', { text: '%' })])]),
          h('div', { class: 'wh-item' }, [h('div', { class: 'k', text: '全部错题' }), h('div', { class: 'v' }, [h('span', { text: String(progress.wrongTotal) }), h('small', { text: '题' })])]),
          h('div', { class: 'wh-item' }, [h('div', { class: 'k', text: '今日错题' }), h('div', { class: 'v' }, [h('span', { text: String(progress.todayWrong) }), h('small', { text: '题' })])]),
          h('div', { class: 'wh-item' }, [h('div', { class: 'k', text: '累计作答' }), h('div', { class: 'v' }, [h('span', { text: String(progress.answered) }), h('small', { text: '次' })])]),
          h('div', { class: 'wh-action' }, [
            h('button', {
              type: 'button',
              text: progress.wrongTotal ? '举一反三 · 马上重练' : '去做题，错题才会出现',
              on: {
                click: () => {
                  if (progress.wrongTotal) ctx.go(`#/bank/${id}/practice?mode=wrong`);
                  else ctx.go(`#/bank/${id}/practice?mode=sequential`);
                },
              },
            }),
          ]),
        ]),
      );

      /* ── 分布 ── */
      const tabsHost = h('div', { class: 'tabs' });
      const distHost = h('div');
      const tabs = [
        { key: 'type', label: '题型分类' },
        { key: 'chapter', label: '章节分类' },
        { key: 'times', label: '错题次数' },
      ];
      let activeTab = 'type';

      const paintDist = () => {
        tabsHost.replaceChildren(
          ...tabs.map((tab) =>
            h('button', {
              class: tab.key === activeTab ? 'is-active' : '',
              type: 'button',
              text: tab.label,
              on: {
                click: () => {
                  activeTab = tab.key;
                  paintDist();
                },
              },
            }),
          ),
        );
        if (activeTab === 'type') {
          distHost.replaceChildren(
            distBlock(
              Object.entries(progress.wrongByType || {}).map(([type, count]) => ({ name: typeLabel(type), count })),
              '还没有错题，分布是空的。',
            ),
          );
        } else if (activeTab === 'chapter') {
          distHost.replaceChildren(distBlock(progress.wrongByChapter || [], '还没有错题，分布是空的。'));
        } else {
          const times = progress.wrongByTimes || {};
          distHost.replaceChildren(
            distBlock(
              [
                { name: '错过 1 次', count: times[1] || 0 },
                { name: '错过 2 次', count: times[2] || 0 },
                { name: '错过 3 次及以上', count: times[3] || 0 },
              ].filter((row) => row.count > 0),
              '还没有错题，分布是空的。',
            ),
          );
        }
      };
      paintDist();

      const card = h('section', { class: 'card' }, [
        h('div', { class: 'card-head' }, [
          h('h2', { text: '错题分布' }),
          h('div', { class: 'head-acts' }, [
            h('a', { class: 'btn btn-sm', href: `#/bank/${id}/practice?mode=wrong`, text: '错题重练' }),
            h('a', { class: 'btn btn-sm', href: `#/bank/${id}/practice?mode=hard`, text: '只练易错题' }),
            h('button', {
              class: 'btn btn-sm',
              type: 'button',
              text: '清空错题',
              disabled: !progress.wrongTotal,
              on: {
                click: async () => {
                  const yes = await confirmDialog({
                    title: '清空错题本',
                    message: `确定清空这个题库的 ${progress.wrongTotal} 道错题记录吗？清空后错题练习就没有题了，但做过的统计还在。`,
                    okText: '清空',
                    danger: true,
                  });
                  if (!yes) return;
                  try {
                    await window.api.clearWrong(id);
                    toast('错题本已清空', 'ok');
                    window.App.render();
                  } catch (err) {
                    toast(errorMessage(err), 'warn');
                  }
                },
              },
            }),
          ]),
        ]),
        tabsHost,
        distHost,
      ]);
      wrap.appendChild(card);

      /* ── 错题清单 ── */
      const listCard = h('section', { class: 'card' });
      listCard.appendChild(
        h('div', { class: 'card-head' }, [
          h('h2', { text: `错题清单（${items.length}）` }),
          h('span', { class: 'muted', style: { fontSize: '12px' }, text: '按最后错的时间倒序' }),
        ]),
      );

      if (!items.length) {
        listCard.appendChild(
          h('div', { class: 'empty' }, [
            h('div', { class: 'empty-mark', text: '✓' }),
            h('h3', { text: '这个题库还没有错题' }),
            h('p', { text: '做完一组练习或一场模拟考试，答错的题会自动加到这里，并累计错误次数。' }),
            h('a', { class: 'btn btn-primary', href: `#/bank/${id}/practice?mode=sequential`, text: '去练一组' }),
          ]),
        );
      } else {
        const list = h('div');
        items.forEach((item) => {
          list.appendChild(
            h('div', { class: 'wrong-item' }, [
              h('span', { class: 'wq-times', text: `×${item.times}` }),
              h('div', { style: { minWidth: '0', flex: '1' } }, [
                h('div', { class: 'wq-stem', text: item.stem }),
                h('div', { class: 'wq-meta' }, [
                  h('span', { class: 'tag', text: typeLabel(item.type) }),
                  h('span', { text: item.chapter }),
                  h('span', { text: `答案：${item.answer || '—'}` }),
                  h('span', { text: item.lastAt ? `最后错于 ${fmtDate(item.lastAt, true)}` : '' }),
                ]),
              ]),
              h('div', { style: { display: 'flex', gap: '6px', flex: 'none' } }, [
                h('button', {
                  class: 'btn btn-sm btn-ghost',
                  type: 'button',
                  text: '看解析',
                  on: {
                    click: async () => {
                      const found = await window.api.question(id, item.qid).then((res) => res.question).catch(() => null);
                      modal({
                        title: '这道题的解析',
                        body: h('div', { style: { display: 'grid', gap: '10px' } }, [
                          h('div', { class: 'q-stem', style: { fontSize: '15px' }, html: window.ui.formatStem(item.stem) }),
                          found && found.options
                            ? h('div', { class: 'q-options' }, found.options.map((option) =>
                                h('div', {
                                  class: `opt${(found.answer || []).includes(option.key) ? ' is-correct' : ''}`,
                                  style: { cursor: 'default' },
                                }, [h('span', { class: 'opt-key', text: option.key }), h('span', { class: 'opt-text', html: window.ui.formatStem(option.text) })]),
                              ))
                            : null,
                          h('div', { class: 'verdict-kv' }, [h('span', null, ['正确答案 ', h('b', { text: item.answer || '—' })])]),
                          found && found.analyze
                            ? h('div', { class: 'analysis', text: found.analyze })
                            : h('div', { class: 'analysis no-text', text: '这道题没有录入解析。' }),
                        ]),
                        actions: [
                          { label: '关闭', value: null },
                          { label: '去练错题', value: 'go', kind: 'primary' },
                        ],
                      }).then((value) => {
                        if (value === 'go') ctx.go(`#/bank/${id}/practice?mode=wrong`);
                      });
                    },
                  },
                }),
                h('button', {
                  class: 'btn btn-sm btn-ghost',
                  type: 'button',
                  text: '移除',
                  on: {
                    click: async () => {
                      try {
                        await window.api.dropWrong(id, item.qid);
                        toast('已从错题本移除', 'ok');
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
        });
        listCard.appendChild(list);
        if (data.total > items.length) {
          listCard.appendChild(h('p', { class: 'muted', style: { padding: '12px 20px', fontSize: '12.5px' }, text: `只显示最近 ${items.length} 道，共 ${data.total} 道。` }));
        }
      }
      wrap.appendChild(listCard);

      return wrap;
    },
  };
})();
