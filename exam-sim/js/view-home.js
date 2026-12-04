/*!
 * 视图：首页（js/view-home.js）
 *
 * 首页只回答一个问题：**现在该练什么**。
 * 所以它不摆功能介绍，只摆三样东西：有多少题、上次练到哪、错题还欠多少。
 */
(function () {
  'use strict';

  window.Views = window.Views || {};
  const { h, fmtDate, fmtNumber, typeLabel, toast, withBusy } = window.ui;

  async function loadDemo(button, ctx) {
    const data = await withBusy(button, () => window.api.importDemo());
    toast(`已导入演示题库，共 ${data.total} 道题`, 'ok');
    ctx.go(`#/bank/${data.bankId}`);
  }

  window.Views.home = {
    async render(ctx) {
      const [bankList, meta] = await Promise.all([
        window.api.banks(),
        window.api.meta().catch(() => ({ modes: [] })),
      ]);
      const banks = bankList.banks || [];
      const totalQuestions = banks.reduce((sum, bank) => sum + (bank.count || 0), 0);

      const lastId = ctx.lastBank();
      const detail = lastId ? await window.api.bank(lastId).catch(() => null) : null;

      const wrap = h('div');

      /* ── 头部：一句实话 + 两个动作 ── */
      const hero = h('section', { class: 'card hero' }, [
        h('div', null, [
          h('p', { class: 'hero-eyebrow', text: '本地题库 · 不联网也能刷' }),
          h('h1', { html: '把自己的题库，<br>练成一场<em>能及格</em>的考试。' }),
          h('p', {
            class: 'lead',
            text: '上传 Excel / Word / CSV / 文本 / JSON，或者直接粘贴题目。按顺序刷、按章节刷、随机组卷模拟考试，错题自动进错题本，专门再练一遍。所有数据都留在你这台机器上。',
          }),
          h('div', { class: 'hero-acts' }, [
            h('a', { class: 'btn btn-primary btn-lg', href: '#/upload', text: '上传题库' }),
            banks.length
              ? h('a', { class: 'btn btn-lg', href: '#/banks', text: '打开我的题库' })
              : h('button', {
                  class: 'btn btn-lg',
                  type: 'button',
                  text: '先看看演示题库',
                  on: {
                    click: (event) => {
                      loadDemo(event.currentTarget, ctx).catch((err) => toast(window.ui.errorMessage(err), 'warn'));
                    },
                  },
                }),
          ]),
        ]),
        h('div', { class: 'hero-side' }, [
          h('div', { class: 'hero-metric' }, [h('span', { class: 'k', text: '题库' }), h('span', { class: 'v num', text: fmtNumber(banks.length) })]),
          h('div', { class: 'hero-metric' }, [h('span', { class: 'k', text: '题目总数' }), h('span', { class: 'v num', text: fmtNumber(totalQuestions) })]),
          detail
            ? h('div', { class: 'hero-metric' }, [
                h('span', { class: 'k', text: '错题待清' }),
                h('span', { class: 'v num', text: fmtNumber(detail.progress.wrongTotal) }),
              ])
            : h('div', { class: 'hero-metric' }, [h('span', { class: 'k', text: '支持题型' }), h('span', { class: 'v', text: '7 类' })]),
          detail
            ? h('div', { class: 'hero-metric' }, [
                h('span', { class: 'k', text: '累计正确率' }),
                h('span', { class: 'v num', text: `${detail.progress.rate}%` }),
              ])
            : h('div', { class: 'hero-metric' }, [h('span', { class: 'k', text: '导入格式' }), h('span', { class: 'v', text: '6 种' })]),
        ]),
      ]);
      wrap.appendChild(hero);

      if (!banks.length) {
        wrap.appendChild(
          h('section', { class: 'card' }, [
            h('div', { class: 'card-head' }, [h('h2', { text: '从这里开始' })]),
            h('div', { class: 'empty' }, [
              h('div', { class: 'empty-mark', text: '卷' }),
              h('h3', { text: '还没有题库' }),
              h('p', { text: '把自己的题库文件拖进来，或者先导入一份演示题库熟悉一下流程。演示题库覆盖单选、多选、判断、填空、简答五种题型和四个章节。' }),
              h('div', { class: 'hero-acts' }, [
                h('a', { class: 'btn btn-primary', href: '#/upload', text: '上传题库' }),
                h('button', {
                  class: 'btn',
                  type: 'button',
                  text: '导入演示题库',
                  on: {
                    click: (event) => {
                      loadDemo(event.currentTarget, ctx).catch((err) => toast(window.ui.errorMessage(err), 'warn'));
                    },
                  },
                }),
              ]),
            ]),
          ]),
        );
        return wrap;
      }

      /* ── 继续练习 ── */
      const resumeSection = h('section', { class: 'card' }, [
        h('div', { class: 'card-head' }, [
          h('h2', { text: '接着上次的继续' }),
          h('a', { class: 'btn btn-sm btn-ghost', href: '#/banks', text: '全部题库 →' }),
        ]),
      ]);
      const resumeGrid = h('div', { class: 'practice-grid', style: { paddingTop: '0' } });

      const ordered = banks.slice().sort((a, b) => {
        if (a.id === lastId) return -1;
        if (b.id === lastId) return 1;
        return String(b.updatedAt).localeCompare(String(a.updatedAt));
      });

      for (const bank of ordered.slice(0, 3)) {
        const isLast = bank.id === lastId;
        const types = Object.entries(bank.byType || {})
          .filter(([, count]) => count > 0)
          .map(([type, count]) => `${typeLabel(type)} ${count}`)
          .join(' · ');
        resumeGrid.appendChild(
          h('article', { class: 'resume-card' }, [
            h('div', { class: 'row' }, [
              h('h3', { text: bank.name }),
              isLast ? h('span', { class: 'tag tag-seal', text: '上次' }) : null,
            ]),
            h('div', { class: 'meta' }, [
              h('span', { text: `${fmtNumber(bank.count)} 题` }),
              h('span', { text: bank.updatedAt ? fmtDate(bank.updatedAt) : '' }),
            ]),
            h('p', { class: 'muted', style: { fontSize: '12px', lineHeight: '1.6' }, text: types || '题型未识别' }),
            h('div', { class: 'row' }, [
              h('a', { class: 'btn btn-sm btn-primary', href: `#/bank/${bank.id}/practice?mode=sequential`, text: '顺序练习' }),
              h('a', { class: 'btn btn-sm', href: `#/bank/${bank.id}`, text: '打开题库' }),
            ]),
          ]),
        );
      }
      if (ordered.length > 3) {
        resumeGrid.appendChild(
          h('a', { class: 'resume-card', href: '#/banks', style: { alignItems: 'center', justifyContent: 'center' } }, [
            h('div', { style: { textAlign: 'center' } }, [
              h('div', { style: { fontSize: '22px', color: 'var(--ink-mute)' }, text: '＋' }),
              h('p', { class: 'muted', style: { fontSize: '12.5px' }, text: `还有 ${ordered.length - 3} 个题库` }),
            ]),
          ]),
        );
      }
      resumeSection.appendChild(resumeGrid);
      wrap.appendChild(resumeSection);

      /* ── 错题警钟 + 三步说明 ── */
      const two = h('div', { class: 'grid-cards' });

      if (detail && detail.progress.wrongTotal > 0) {
        const p = detail.progress;
        two.appendChild(
          h('article', { class: 'card card-pad', style: { borderColor: '#f4cfcb' } }, [
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '10px' } }, [
              h('span', { class: 'tag tag-seal', text: `欠账 ${p.wrongTotal} 题` }),
              h('span', { class: 'muted', style: { fontSize: '12px' }, text: p.todayWrong ? `今天新错 ${p.todayWrong} 题` : '今天没有新错题' }),
            ]),
            h('h3', { style: { fontSize: '14px', fontWeight: '600', marginBottom: '6px' }, text: detail.bank.name }),
            h('p', { class: 'muted', style: { fontSize: '12.5px', marginBottom: '12px' }, text: '错题按错的次数排了序，先从错得最多的开始收拾。' }),
            h('div', { style: { display: 'flex', gap: '8px' } }, [
              h('a', { class: 'btn btn-sm btn-seal', href: `#/bank/${detail.bank.id}/practice?mode=wrong`, text: '错题重练' }),
              h('a', { class: 'btn btn-sm', href: `#/bank/${detail.bank.id}/wrong`, text: '看错题分布' }),
            ]),
          ]),
        );
      } else {
        two.appendChild(
          h('article', { class: 'card card-pad' }, [
            h('span', { class: 'tag tag-jade', text: '错题本是空的' }),
            h('h3', { style: { fontSize: '14px', fontWeight: '600', margin: '10px 0 6px' }, text: '错题会自动进来' }),
            h('p', { class: 'muted', style: { fontSize: '12.5px', lineHeight: '1.75' }, text: '练习或考试里答错的题，会自动记进错题本，并累计错误次数。之后可以只练错题，直到把它们清干净。' }),
          ]),
        );
      }

      two.appendChild(
        h('article', { class: 'card card-pad' }, [
          h('span', { class: 'tag tag-blue', text: '三步就够' }),
          h('ol', { style: { display: 'grid', gap: '9px', marginTop: '12px', fontSize: '13px', color: 'var(--ink-soft)' } }, [
            text(`①  上传题库 —— 拖一个 xlsx / docx / csv 进来，或粘贴文本`),
            text('②  选题型练 —— 顺序、随机、章节、题型，边做边看解析'),
            text('③  组卷考试 —— 按题型抽题、限时、交卷判分，错题进本'),
          ]),
        ]),
      );
      wrap.appendChild(two);

      /* ── 最近考试 ── */
      if (detail && detail.progress.attempts.length) {
        const table = h('table', { class: 'table' }, [
          h('thead', null, [
            h('tr', null, ['时间', '卷子', '得分', '结果', '用时'].map((text) => h('th', { text }))),
          ]),
          h(
            'tbody',
            null,
            detail.progress.attempts.slice(0, 5).map((attempt) =>
              h('tr', null, [
                h('td', { class: 'nowrap', text: fmtDate(attempt.at, true) }),
                h('td', { text: attempt.name || '模拟考试' }),
                h('td', { class: 'num', text: `${window.ui.fmtScore(attempt.earned)} / ${window.ui.fmtScore(attempt.maxScore)}` }),
                h(
                  'td',
                  null,
                  [h('span', { class: `tag ${attempt.pass ? 'tag-jade' : 'tag-seal'}`, text: attempt.pass ? '及格' : '不及格' })],
                ),
                h('td', { class: 'num', text: window.ui.fmtDuration(attempt.durationSec) }),
              ]),
            ),
          ),
        ]);
        wrap.appendChild(
          h('section', { class: 'card' }, [
            h('div', { class: 'card-head' }, [
              h('h2', { text: '最近的考试' }),
              h('a', { class: 'btn btn-sm btn-ghost', href: `#/bank/${detail.bank.id}/history`, text: '全部记录 →' }),
            ]),
            h('div', { class: 'table-wrap' }, [table]),
          ]),
        );
      }

      return wrap;
    },

    // 小工具：把纯文本做成一段带序号的说明
  };

  function text(value) {
    return document.createTextNode(value);
  }
})();
