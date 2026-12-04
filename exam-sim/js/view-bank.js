/*!
 * 视图：题库详情（js/view-bank.js）
 * 一个题库的「驾驶舱」：我的练习（错题/收藏/进度）+ 专项练习（八种题型练法）。
 */
(function () {
  'use strict';

  window.Views = window.Views || {};
  const { h, fmtDate, fmtNumber, typeLabel, toast, modal, errorMessage } = window.ui;

  function tile({ mark, markClass = '', title, hint, badge, onClick, href }) {
    const node = h(href ? 'a' : 'button', {
      class: 'practice-tile',
      href: href || undefined,
      type: href ? undefined : 'button',
      on: onClick ? { click: onClick } : undefined,
    }, [
      h('span', { class: `tile-mark ${markClass}`.trim(), text: mark }),
      h('div', { style: { minWidth: '0' } }, [
        h('h4', null, [h('span', { text: title }), badge ? h('span', { class: 'tag tag-seal tile-badge', text: badge }) : null]),
        h('p', { text: hint }),
      ]),
    ]);
    return node;
  }

  /**
   * 「设置每组题的数量」—— 参考站里点练习会先问一次。
   * 默认选中「全部」：题库有多少题就练多少题，想分组的人再自己挑 50/100/…
   */
  function askGroupSize({ current, total, onStart }) {
    const options = ['all', ...[50, 100, 200, 300, 400, 500].filter((size) => size < total)];
    let picked = current && options.includes(current) ? current : 'all';

    const chips = h('div', { class: 'chips' });
    const paint = () => {
      chips.replaceChildren(
        ...options.map((size) =>
          h('button', {
            class: `chip${size === picked ? ' is-active' : ''}`,
            type: 'button',
            text: size === 'all' ? `全部 ${total} 题` : `每组 ${size} 题`,
            on: {
              click: () => {
                picked = size;
                paint();
              },
            },
          }),
        ),
      );
    };
    paint();

    modal({
      title: '设置每组题的数量',
      body: h('div', { style: { display: 'grid', gap: '12px' } }, [
        h('p', {
          class: 'muted',
          style: { fontSize: '12.5px', lineHeight: '1.7' },
          text: `默认把 ${total} 道题全部排进这一组；也可以分成小段，一段一段刷（一组做完会统计本组正确率）。`,
        }),
        chips,
      ]),
      actions: [
        { label: '取消', value: null },
        { label: '立即练习', value: 'go', kind: 'primary' },
      ],
    }).then((value) => {
      if (value === 'go') onStart(picked === 'all' ? total : picked);
    });
  }

  window.Views.bank = {
    async render(ctx) {
      const id = ctx.bankId;
      const detail = await window.api.bank(id);
      const bank = detail.bank;
      const progress = detail.progress;
      const wrap = h('div');

      const total = bank.count || 0;
      const seqProgress = progress.sequential || { index: 0, groupSize: 100 };
      const seqIndex = Math.min(seqProgress.index || 0, total);
      // 整个题库刷完之后「继续」应该从头再来，而不是进一个空组
      const startOffset = total > 0 && seqIndex >= total ? 0 : seqIndex;

      wrap.appendChild(
        h('nav', { class: 'crumb' }, [
          h('a', { href: '#/banks', text: '我的题库' }),
          h('span', { class: 'sep', text: '/' }),
          h('span', { text: bank.name }),
        ]),
      );

      /* ── 题库信息 ── */
      wrap.appendChild(
        h('section', { class: 'card bank-hero' }, [
          h('div', { class: 'title-row' }, [
            h('span', { class: 'bank-mark', style: { width: '36px', height: '36px', fontSize: '17px' }, text: (bank.name || '题')[0] }),
            h('div', { style: { minWidth: '0' } }, [
              h('h1', { text: bank.name }),
              h('div', { class: 'facts', style: { marginTop: '8px' } }, [
                h('span', null, ['更新时间 ', h('b', { text: fmtDate(bank.updatedAt, true) })]),
                h('span', null, ['试题数量 ', h('b', { text: fmtNumber(total) })]),
                h('span', null, ['错题 ', h('b', { text: fmtNumber(progress.wrongTotal) })]),
                h('span', null, ['收藏 ', h('b', { text: fmtNumber(progress.favoriteTotal) })]),
                bank.author ? h('span', null, ['提供作者 ', h('b', { text: bank.author })]) : null,
              ]),
            ]),
          ]),
          h('div', { class: 'desc' }, [
            h('span', { text: '章节：' }),
            h('span', {
              text: (detail.sections.chapters || []).length
                ? detail.sections.chapters.slice(0, 6).map((item) => `${item.name}（${item.count}）`).join('　')
                : '未分章节',
            }),
          ]),
          bank.desc ? h('p', { class: 'desc', text: bank.desc }) : null,
          detail.canWrite === false
            ? h('div', { class: 'scope-bar', style: { padding: '8px 12px', border: '1px solid var(--line)', borderRadius: 'var(--r-sm)' } }, [
                h('span', { class: 'tag tag-gold', text: '只读' }),
                h('span', { text: '这个题库不属于你（或你还没登录），可以看、可以练，但不能改。' }),
              ])
            : null,
          detail.canClaim
            ? h('div', { class: 'scope-bar', style: { padding: '8px 12px', border: '1px solid var(--line)', borderRadius: 'var(--r-sm)' } }, [
                h('span', { class: 'tag', text: '无主' }),
                h('span', { text: '这个题库还没有主人（装登录之前建的）。认领之后就只有你能改它。' }),
                h('button', {
                  class: 'btn btn-sm',
                  type: 'button',
                  style: { marginLeft: 'auto' },
                  text: '认领到我名下',
                  on: {
                    click: async (event) => {
                      event.currentTarget.disabled = true;
                      const result = await window.Auth.claimBanks([id]);
                      if (result) window.App.render();
                    },
                  },
                }),
              ])
            : null,
          h('div', { style: { display: 'flex', gap: '10px', flexWrap: 'wrap' } }, [
            total
              ? h('a', {
                  class: 'btn btn-primary btn-lg',
                  href: `#/bank/${id}/practice?mode=sequential&offset=${startOffset}`,
                  text: startOffset > 0 ? `从第 ${startOffset + 1} 题继续` : seqIndex >= total && total > 0 ? '从头再刷一遍' : '开始顺序练习',
                })
              : h('a', { class: 'btn btn-primary btn-lg', href: `#/bank/${id}/upload`, text: '导入题目' }),
            detail.canWrite === false ? null : h('a', { class: 'btn btn-lg', href: `#/bank/${id}/upload`, text: '追加题目' }),
            detail.canWrite === false ? null : h('a', { class: 'btn btn-lg', href: `#/bank/${id}/manage`, text: '试题管理' }),
            detail.canWrite === false
              ? null
              : h('button', {
                  class: 'btn btn-lg',
                  type: 'button',
                  text: '改个名字',
                  on: {
                    click: async () => {
                      const name = await window.ui.promptDialog({ title: '重命名题库', label: '题库名称', value: bank.name, okText: '保存' });
                      if (!name || !name.trim()) return;
                      try {
                        await window.api.renameBank(id, { name: name.trim() });
                        toast('已保存', 'ok');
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

      if (!total) {
        wrap.appendChild(
          h('section', { class: 'card' }, [
            h('div', { class: 'empty' }, [
              h('div', { class: 'empty-mark', text: '空' }),
              h('h3', { text: '这个题库还没有题目' }),
              h('p', { text: '把题库文件传进来，或者直接粘贴题目文本。解析完会先给你预览，确认没问题再入库。' }),
              h('a', { class: 'btn btn-primary', href: `#/bank/${id}/upload`, text: '导入题目' }),
            ]),
          ]),
        );
        return wrap;
      }

      /* ── 我的练习 ── */
      const mine = h('div', { class: 'practice-grid' });
      mine.append(
        tile({
          mark: '✗',
          markClass: 'seal',
          title: '我的错题',
          hint: `${progress.wrongTotal} 道 · 今天新错 ${progress.todayWrong} 道`,
          href: `#/bank/${id}/wrong`,
        }),
        tile({
          mark: '★',
          markClass: 'gold',
          title: '我的收藏',
          hint: `${progress.favoriteTotal} 道 · 手动标出来回头再看`,
          href: progress.favoriteTotal ? `#/bank/${id}/practice?mode=favorite` : undefined,
          onClick: progress.favoriteTotal ? undefined : () => toast('还没有收藏的题：练习时点「收藏」就会进来'),
        }),
        tile({
          mark: '✓',
          markClass: 'jade',
          title: '我已作答',
          hint: `${fmtNumber(progress.answered)} 次作答 · 正确率 ${progress.rate}%`,
          href: `#/bank/${id}/history`,
        }),
        tile({
          mark: '▦',
          markClass: 'ink',
          title: '考试记录',
          hint: `${progress.attempts.length} 次 · 最近一次 ${progress.attempts[0] ? fmtDate(progress.attempts[0].at) : '还没考过'}`,
          href: `#/bank/${id}/history`,
        }),
      );
      wrap.appendChild(h('section', { class: 'card' }, [h('div', { class: 'card-head' }, [h('h2', { text: '我的练习' })]), mine]));

      /* ── 专项练习 ── */
      const special = h('div', { class: 'practice-grid' });
      const startSequential = (size) => ctx.go(`#/bank/${id}/practice?mode=sequential&offset=${startOffset}&size=${size}`);
      const startRandom = (size) => ctx.go(`#/bank/${id}/practice?mode=random&size=${size}`);

      special.append(
        tile({
          mark: '序',
          title: '顺序练习',
          hint: `按题库顺序 · 进度 ${seqIndex} / ${total}`,
          onClick: () => askGroupSize({ current: seqProgress.groupSize, total, onStart: startSequential }),
        }),
        tile({
          mark: '随',
          title: '随机练习',
          hint: '打乱顺序，检验真实掌握度',
          onClick: () => askGroupSize({ current: seqProgress.groupSize, total, onStart: startRandom }),
        }),
        tile({
          mark: '考',
          markClass: 'seal',
          title: '模拟考试',
          hint: '按题型抽题、限时、交卷判分',
          href: `#/bank/${id}/exam`,
        }),
        tile({
          mark: '精',
          markClass: 'gold',
          title: '精选题',
          badge: '35%',
          hint: '按章节均衡抽取，优先错题',
          href: `#/bank/${id}/practice?mode=refined`,
        }),
        tile({
          mark: '章',
          title: '章节练习',
          hint: (detail.sections.chapters || []).length ? `${detail.sections.chapters.length} 个章节` : '题库没分章节',
          onClick: () => {
            const chapters = detail.sections.chapters || [];
            if (chapters.length <= 1) {
              toast('这个题库没有分章节，用顺序练习就行');
              return;
            }
            modal({
              title: '按章节练习',
              body: h(
                'div',
                { class: 'chips' },
                chapters.map((item) =>
                  h('a', {
                    class: 'chip',
                    href: `#/bank/${id}/practice?mode=chapter&chapter=${encodeURIComponent(item.name)}`,
                    text: `${item.name}（${item.count}）`,
                  }),
                ),
              ),
              actions: [{ label: '关闭', value: null }],
            });
          },
        }),
        tile({
          mark: '型',
          title: '题型练习',
          hint: (detail.sections.types || []).map((item) => typeLabel(item.key)).join(' · ') || '按题型专项突破',
          onClick: () => {
            const types = detail.sections.types || [];
            modal({
              title: '按题型练习',
              body: h(
                'div',
                { class: 'chips' },
                types.map((item) =>
                  h('a', {
                    class: 'chip',
                    href: `#/bank/${id}/practice?mode=type&type=${encodeURIComponent(item.key)}`,
                    text: `${typeLabel(item.key)}（${item.count}）`,
                  }),
                ),
              ),
              actions: [{ label: '关闭', value: null }],
            });
          },
        }),
        tile({
          mark: '错',
          markClass: 'seal',
          title: '易错题',
          badge: progress.wrongTotal ? `${progress.wrongTotal}` : undefined,
          hint: '错过两次以上的硬骨头',
          href: `#/bank/${id}/practice?mode=hard`,
        }),
        tile({
          mark: '记',
          markClass: 'ink',
          title: '练习记录',
          hint: '历次练习与考试的成绩',
          href: `#/bank/${id}/history`,
        }),
      );
      wrap.appendChild(h('section', { class: 'card' }, [h('div', { class: 'card-head' }, [h('h2', { text: '专项练习' })]), special]));

      /* ── 搜题 ── */
      const searchInput = h('input', { class: 'input', type: 'search', placeholder: '输入题干关键词，去试题管理里搜' });
      const search = h('div', { class: 'bank-search' }, [
        searchInput,
        h('button', {
          class: 'btn btn-primary',
          type: 'button',
          text: '搜索',
          on: {
            click: () => {
              const value = searchInput.value.trim();
              ctx.go(value ? `#/bank/${id}/manage?q=${encodeURIComponent(value)}` : `#/bank/${id}/manage`);
            },
          },
        }),
      ]);
      searchInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') search.querySelector('button').click();
      });
      wrap.appendChild(h('section', { class: 'card' }, [search]));

      return wrap;
    },
  };
})();
