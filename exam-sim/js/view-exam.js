/*!
 * 视图：模拟考试（js/view-exam.js）
 *
 * 三段式，和真实机考一致：
 *   试卷配置（组卷）→ 限时作答（计时 + 答题卡 + 交卷）→ 成绩报告（逐题回顾）
 * 试卷与作答存在 sessionStorage 里，中途刷新不会把考了一半的卷子弄丢。
 */
(function () {
  'use strict';

  window.Views = window.Views || {};
  const { h, typeLabel, formatStem, toast, answerSheet, storage, modal, confirmDialog, errorMessage, withBusy, fmtScore, fmtDuration, fmtClock, fmtDate } = window.ui;

  /**
   * 考试进行中的草稿 / 刚交完的成绩，存在 sessionStorage 里。
   * 键按账号分开：不然 A 考到一半退出、B 登录进来会接着做 A 那份卷子，
   * 交卷时还算到 B 头上 —— 这已经不是偏好的事，是串数据了。
   */
  const RUN_KEY = (id) => storage.prefKey(`exam.run.${id}`);
  const RESULT_KEY = (id) => storage.prefKey(`exam.result.${id}`);

  const MULTI_MODES = [
    { value: 'all', label: '全部选对才得分' },
    { value: 'partial', label: '漏选按正确选项数均分' },
    { value: 'half', label: '漏选得 50% 分' },
  ];

  const PRIORITIES = [
    { value: 'none', label: '随机抽题' },
    { value: 'wrong', label: '错题优先' },
    { value: 'new', label: '未做题优先' },
  ];

  /* ── 一、试卷配置 ─────────────────────────────────────── */

  window.Views.examConfig = {
    async render(ctx) {
      const id = ctx.bankId;
      const detail = await window.api.bank(id);
      const bank = detail.bank;
      const config = { ...detail.examConfig, counts: { ...detail.examConfig.counts }, scores: { ...detail.examConfig.scores } };
      const available = bank.byType || {};

      const wrap = h('div');
      wrap.appendChild(
        h('nav', { class: 'crumb' }, [
          h('a', { href: '#/banks', text: '我的题库' }),
          h('span', { class: 'sep', text: '/' }),
          h('a', { href: `#/bank/${id}`, text: bank.name }),
          h('span', { class: 'sep', text: '/' }),
          h('span', { text: '试卷配置' }),
        ]),
      );

      const totalsHost = h('div', { class: 'muted', style: { fontSize: '12.5px', padding: '10px 20px', borderTop: '1px solid var(--line-soft)', background: '#fcfdfe' } });

      const repaintTotals = () => {
        const totalCount = Object.keys(config.counts).reduce((sum, type) => sum + (Number(config.counts[type]) || 0), 0);
        const totalScore = Object.keys(config.counts).reduce((sum, type) => sum + (Number(config.counts[type]) || 0) * (Number(config.scores[type]) || 0), 0);
        config.totalCount = totalCount;
        config.totalScore = totalScore;
        if (config.passScore > totalScore) config.passScore = Math.round(totalScore * 0.6);
        totalsHost.replaceChildren(
          h('span', null, ['共 ', h('b', { class: 'num', text: String(totalCount) }), ' 道题，卷面 ']),
          h('b', { class: 'num', text: String(totalScore) }),
          h('span', { text: ' 分' }),
          h('span', { class: 'muted', text: totalCount ? '' : '（把上面某个题型的题数调大一点才能开始）' }),
        );
      };

      const rows = [];
      for (const type of Object.keys(config.counts)) {
        const cap = available[type] || 0;
        const countInput = h('input', { class: 'input input-sm input-num', type: 'number', min: '0', max: String(cap), value: String(config.counts[type] || 0) });
        const scoreInput = h('input', { class: 'input input-sm input-num', type: 'number', min: '0', max: '100', value: String(config.scores[type] || 1) });
        const lineTotal = h('span', { class: 'num', text: '0 分' });

        const refresh = () => {
          const count = Math.max(0, Math.min(cap, Number(countInput.value) || 0));
          const score = Math.max(0, Number(scoreInput.value) || 0);
          config.counts[type] = count;
          config.scores[type] = score;
          lineTotal.textContent = `${count * score} 分`;
          repaintTotals();
        };
        countInput.addEventListener('input', refresh);
        scoreInput.addEventListener('input', refresh);
        refresh();

        rows.push(
          h('tr', null, [
            h('td', null, [
              h('span', { class: 'cell-name', text: typeLabel(type) }),
              type === 'short' || type === 'essay' ? h('span', { class: 'muted', style: { fontSize: '11.5px', marginLeft: '6px' }, text: '人工评阅' }) : null,
            ]),
            h('td', null, [
              h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } }, [
                countInput,
                h('span', { class: 'muted', style: { fontSize: '12px' }, text: `/ ${cap} 道` }),
              ]),
            ]),
            h('td', null, [h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } }, [scoreInput, h('span', { class: 'muted', style: { fontSize: '12px' }, text: '分/题' })])]),
            h('td', { class: 'num' }, [lineTotal]),
          ]),
        );
        if (!cap) {
          countInput.value = '0';
          countInput.disabled = true;
          config.counts[type] = 0;
        }
      }

      const table = h('table', { class: 'table' }, [
        h('thead', null, [h('tr', null, ['题型', '题数', '分值', '合计'].map((text) => h('th', { text })))]),
        h('tbody', null, rows),
      ]);

      const durationInput = h('input', { class: 'input input-sm input-num', type: 'number', min: '1', max: '600', value: String(config.durationMin) });
      const passInput = h('input', { class: 'input input-sm input-num', type: 'number', min: '0', value: String(config.passScore) });
      durationInput.addEventListener('input', () => {
        config.durationMin = Math.max(1, Number(durationInput.value) || 1);
      });
      passInput.addEventListener('input', () => {
        config.passScore = Math.max(0, Number(passInput.value) || 0);
      });

      const radioGroup = (list, value, onPick) =>
        h('div', { class: 'radio-row' }, list.map((item) => {
          const input = h('input', { type: 'radio', name: `radio-${Math.random().toString(36).slice(2, 7)}`, checked: item.value === value });
          input.addEventListener('change', () => onPick(item.value));
          return h('label', { class: 'radio' }, [input, h('span', { text: item.label })]);
        }));

      const shuffleInput = h('input', { type: 'checkbox', checked: Boolean(config.shuffleOptions) });
      shuffleInput.addEventListener('change', () => {
        config.shuffleOptions = shuffleInput.checked;
      });

      const shuffleQuestionsInput = h('input', { type: 'checkbox', checked: config.shuffleQuestions !== false });
      shuffleQuestionsInput.addEventListener('change', () => {
        config.shuffleQuestions = shuffleQuestionsInput.checked;
      });

      const startButton = h('button', { class: 'btn btn-primary btn-lg', type: 'button', text: '开始考试' });
      startButton.addEventListener('click', async () => {
        if (!config.totalCount) {
          toast('先设置题数，一张空卷子没法考', 'warn');
          return;
        }
        try {
          const built = await withBusy(startButton, () => window.api.buildExam(id, config));
          if (!built) return;
          const shortage = Object.entries(built.paper.shortage || {}).filter(([, info]) => info.got < info.want);
          storage.session.set(RUN_KEY(id), {
            paper: built.paper,
            questions: built.questions,
            answers: {},
            startedAt: Date.now(),
            remainingMs: built.paper.config.durationMin * 60 * 1000,
            deadline: Date.now() + built.paper.config.durationMin * 60 * 1000,
            paused: false,
          });
          if (shortage.length) {
            toast(`有题型题量不够，已按实际题量出卷（${shortage.map(([type, info]) => `${typeLabel(type)} ${info.got}/${info.want}`).join('，')}）`, 'warn');
          }
          ctx.go(`#/bank/${id}/exam/run`);
        } catch (err) {
          toast(errorMessage(err), 'warn');
        }
      });

      wrap.appendChild(
        h('header', { class: 'page-head' }, [
          h('div', null, [
            h('h1', { text: '试卷配置' }),
            h('p', { class: 'sub', text: '从这里定一张卷子：每个题型抽几道、多少分、限时多久。设置会记住，下次再来可以直接开考。' }),
          ]),
          h('a', { class: 'btn', href: `#/bank/${id}`, text: '回题库' }),
        ]),
      );

      wrap.appendChild(
        h('section', { class: 'card' }, [
          h('div', { class: 'card-head' }, [h('h2', { text: '组卷' })]),
          h('div', { class: 'table-wrap' }, [table]),
          totalsHost,
        ]),
      );

      wrap.appendChild(
        h('section', { class: 'card card-pad' }, [
          h('div', { style: { display: 'grid', gap: '18px' } }, [
            h('div', { style: { display: 'flex', gap: '28px', flexWrap: 'wrap' } }, [
              h('div', { class: 'field' }, [h('label', { text: '考试时间' }), h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } }, [durationInput, h('span', { class: 'muted', text: '分钟' })])]),
              h('div', { class: 'field' }, [h('label', { text: '及格分' }), h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } }, [passInput, h('span', { class: 'muted', text: '分' })])]),
              h('div', { class: 'field' }, [
                h('label', { text: '题目乱序' }),
                h('label', { class: 'switch', style: { marginTop: '6px' } }, [shuffleQuestionsInput, h('span', { class: 'switch-track' })]),
                h('span', { class: 'muted', style: { fontSize: '11.5px' }, text: '题型顺序固定，只打乱题型内部' }),
              ]),
              h('div', { class: 'field' }, [h('label', { text: '选项乱序' }), h('label', { class: 'switch', style: { marginTop: '6px' } }, [shuffleInput, h('span', { class: 'switch-track' })])]),
            ]),
            h('div', { class: 'field' }, [
              h('label', { text: '答题模式' }),
              radioGroup(
                [
                  { value: 'after', label: '交卷后显示答案' },
                  { value: 'never', label: '只看分数，不显示答案' },
                ],
                config.showAnswer,
                (value) => {
                  config.showAnswer = value;
                },
              ),
            ]),
            h('div', { class: 'field' }, [
              h('label', { text: '多选题得分模式' }),
              radioGroup(MULTI_MODES, config.multiScoreMode, (value) => {
                config.multiScoreMode = value;
              }),
            ]),
            h('div', { class: 'field' }, [
              h('label', { text: '抽题偏好' }),
              radioGroup(PRIORITIES, config.priority, (value) => {
                config.priority = value;
              }),
            ]),
            h('div', { style: { padding: '12px 14px', borderRadius: '10px', background: 'var(--paper)', color: 'var(--ink-soft)', fontSize: '12.5px', lineHeight: '1.9' } }, [
              h('p', { text: '说明：' }),
              h('p', { text: '1. 卷子从题库对应题型里随机抽取，题量不足时按实际数量出卷，会提示你差多少。' }),
              h('p', { text: '2. 简答题、论述题属于主观题，不自动判分，交卷后标记为「待自评」，不计入自动得分。' }),
              h('p', { text: '3. 交卷后答错的题会自动进错题本，可以直接跳到「错题重练」。' }),
            ]),
            h('div', { style: { display: 'flex', gap: '10px', alignItems: 'center' } }, [
              startButton,
              h('a', { class: 'btn', href: `#/bank/${id}/history`, text: '看历史成绩' }),
            ]),
          ]),
        ]),
      );

      repaintTotals();
      return wrap;
    },
  };

  /* ── 二、作答中 ───────────────────────────────────────── */

  window.Views.examRun = {
    async render(ctx) {
      const id = ctx.bankId;
      const run = storage.session.get(RUN_KEY(id), null);
      if (!run || !run.questions || !run.questions.length) {
        toast('没有正在进行的考试，先配置一张卷子', 'warn');
        ctx.go(`#/bank/${id}/exam`);
        return null;
      }
      ctx.setFocus(true);

      const { paper, questions } = run;
      const answers = run.answers || {};
      let index = run.index || 0;
      let paused = Boolean(run.paused);
      let submitting = false;

      const wrap = h('div');

      const persist = () => {
        storage.session.set(RUN_KEY(id), {
          ...run,
          answers,
          index,
          paused,
          deadline: run.deadline,
          remainingMs: run.remainingMs,
        });
      };

      /* 头部：标题 + 规格 + 倒计时 */
      const timerNode = h('div', { class: 'timer' }, [h('span', { text: '⏱' }), h('span', { text: '--:--' })]);
      const pauseButton = h('button', { class: 'btn btn-sm', type: 'button', text: '暂停' });
      const submitButton = h('button', { class: 'btn btn-sm btn-seal', type: 'button', text: '交卷' });

      wrap.appendChild(
        h('section', { class: 'card exam-bar' }, [
          h('span', { class: 'exam-title', text: paper.config.name || '模拟考试' }),
          h('div', { class: 'exam-facts' }, [
            h('span', null, ['试题数 ', h('b', { text: String(paper.items.length) })]),
            h('span', null, ['考试时间 ', h('b', { text: `${paper.config.durationMin}` }), ' 分钟']),
            h('span', null, ['满分 ', h('b', { text: fmtScore(paper.maxScore) })]),
            h('span', null, ['及格分 ', h('b', { text: fmtScore(paper.config.passScore) })]),
          ]),
          h('span', { class: 'spacer' }),
          timerNode,
          pauseButton,
          submitButton,
        ]),
      );

      const qcard = h('section', { class: 'card qcard' });
      const headHost = h('div', { class: 'qcard-head' });
      const bodyHost = h('div', { class: 'qbody' });
      const footHost = h('div', { class: 'q-foot' });
      qcard.append(headHost, bodyHost, footHost);

      const sheetHost = h('div', { class: 'sheet' });
      const layout = h('div', { class: 'practice-layout' }, [qcard, h('aside', null, [sheetHost])]);
      wrap.appendChild(layout);

      const current = () => questions[index];

      function paintHead() {
        const question = current();
        // filter(Boolean)：replaceChildren(null) 会插入一个内容为 "null" 的文本节点
        headHost.replaceChildren(
          ...[
            h('span', { class: 'tag tag-blue', text: typeLabel(question.type) }),
            h('span', { class: 'q-index' }, [h('b', { text: String(index + 1) }), ` / ${questions.length}`]),
            h('span', { class: 'muted', style: { fontSize: '12px' }, text: `本题 ${fmtScore(paper.items[index].score)} 分` }),
            h('span', { class: 'spacer' }),
            paused ? h('span', { class: 'tag tag-gold', text: '已暂停' }) : null,
          ].filter(Boolean),
        );
      }

      function paintBody() {
        const question = current();
        const answer = answers[question.id] || {};
        bodyHost.replaceChildren();
        if (question.material) bodyHost.appendChild(h('div', { class: 'q-material', html: formatStem(question.material) }));
        bodyHost.appendChild(h('div', { class: 'q-stem', html: formatStem(question.stem) }));

        if (['single', 'multiple', 'indef', 'judge'].includes(question.type)) {
          const order = Array.isArray(question.order) && question.order.length ? question.order : (question.options || []).map((o) => o.key);
          const options = order.map((key) => (question.options || []).find((o) => o.key === key)).filter(Boolean);
          const picked = answer.keys || [];

          if (question.type === 'judge') {
            const row = h('div', { class: 'judge-row' });
            for (const option of options) {
              row.appendChild(
                h('button', {
                  class: `judge-btn${picked.includes(option.key) ? ' is-picked' : ''}`,
                  type: 'button',
                  on: {
                    click: () => {
                      answers[question.id] = { keys: [option.key] };
                      persist();
                      paintBody();
                      paintSheet();
                    },
                  },
                }, [h('span', { class: 'glyph', text: option.key === 'A' ? '√' : '×' }), h('span', { text: option.text })]),
              );
            }
            bodyHost.appendChild(row);
          } else {
            const box = h('div', { class: 'q-options' });
            const multi = question.type === 'multiple' || question.type === 'indef';
            if (multi) {
              const allKeys = options.map((option) => option.key);
              const checkbox = h('input', { type: 'checkbox' });
              checkbox.checked = picked.length === allKeys.length && allKeys.length > 0;
              checkbox.indeterminate = picked.length > 0 && picked.length < allKeys.length;
              checkbox.addEventListener('change', () => {
                const allPicked = picked.length === allKeys.length;
                answers[question.id] = { keys: allPicked ? [] : allKeys.slice().sort() };
                persist();
                paintBody();
                paintSheet();
              });
              box.appendChild(
                h('div', { class: 'options-head' }, [
                  h('label', { class: 'select-all' }, [checkbox, h('span', { text: '全选' })]),
                  h('span', { class: 'muted', style: { fontSize: '12px' }, text: '全部选项都选上；再点一次取消' }),
                ]),
              );
            }
            for (const option of options) {
              box.appendChild(
                h('button', {
                  class: `opt${picked.includes(option.key) ? ' is-picked' : ''}`,
                  type: 'button',
                  on: {
                    click: () => {
                      if (multi) {
                        const next = picked.includes(option.key) ? picked.filter((k) => k !== option.key) : [...picked, option.key].sort();
                        answers[question.id] = { keys: next };
                      } else {
                        answers[question.id] = { keys: [option.key] };
                      }
                      persist();
                      paintBody();
                      paintSheet();
                    },
                  },
                }, [h('span', { class: 'opt-key', text: option.key }), h('span', { class: 'opt-text', html: formatStem(option.text) })]),
              );
            }
            bodyHost.appendChild(box);
          }
        } else if (question.type === 'fill') {
          const count = Math.max(1, Number(question.blanks) || (question.answer || []).length || 1);
          const box = h('div', { class: 'fill-area' });
          for (let i = 0; i < count; i += 1) {
            const input = h('input', { class: 'input', type: 'text', placeholder: count > 1 ? `第 ${i + 1} 空` : '在这里作答', value: (answer.blanks || [])[i] || '' });
            input.addEventListener('input', () => {
              const next = [...(answers[question.id]?.blanks || [])];
              next[i] = input.value;
              answers[question.id] = { ...(answers[question.id] || {}), blanks: next };
              persist();
              paintSheet();
            });
            box.appendChild(h('div', { class: 'fill-row' }, [count > 1 ? h('span', { class: 'idx', text: `第${i + 1}空` }) : null, input]));
          }
          bodyHost.appendChild(box);
        } else {
          const area = h('textarea', { class: 'textarea text-area', placeholder: '主观题：写下你的答案，交卷后自己对照参考答案评分。', style: { minHeight: '150px' } });
          area.value = answer.text || '';
          area.addEventListener('input', () => {
            answers[question.id] = { ...(answers[question.id] || {}), text: area.value };
            persist();
            paintSheet();
          });
          bodyHost.appendChild(area);
        }
      }

      function paintFoot() {
        footHost.replaceChildren(
          h('button', {
            class: 'btn',
            type: 'button',
            text: '← 上一题',
            disabled: index === 0,
            on: {
              click: () => {
                if (index > 0) {
                  index -= 1;
                  persist();
                  paintAll();
                }
              },
            },
          }),
          h('button', {
            class: 'btn btn-primary',
            type: 'button',
            text: index === questions.length - 1 ? '最后一题了' : '下一题 →',
            disabled: index === questions.length - 1,
            on: {
              click: () => {
                if (index < questions.length - 1) {
                  index += 1;
                  persist();
                  paintAll();
                }
              },
            },
          }),
          h('span', { class: 'spacer' }),
          h('button', { class: 'btn btn-sm btn-ghost', type: 'button', text: '标记一下', title: '先记着，交卷前回来看', on: { click: () => toast('标记功能看答题卡：答过的题会变色') } }),
        );
      }

      function paintSheet() {
        // 重建前记住滚动位置（不然点第 209 题，答题卡会弹回第 1 题）
        const previousScroll = (sheetHost.querySelector('.sheet-grid') || {}).scrollTop;

        const states = questions.map((question) => {
          const answer = answers[question.id];
          const touched = answer && ((answer.keys || []).length || String(answer.text || '').trim() || (answer.blanks || []).some((b) => String(b || '').trim()));
          return touched ? 'answered' : 'blank';
        });
        const done = states.filter((s) => s !== 'blank').length;

        const sheet = answerSheet({
          total: questions.length,
          current: index,
          states,
          meta: `已答 ${done}/${questions.length}`,
          stampLabel: '密封',
          onJump: (target) => {
            index = target;
            persist();
            paintAll();
          },
        });

        const body = sheet.querySelector('.sheet-body');
        if (body) {
          body.appendChild(
            h('div', { class: 'sheet-acts' }, [
              submitButton,
              h('span', { class: 'muted', style: { fontSize: '11.5px', textAlign: 'center' }, text: done < questions.length ? `还有 ${questions.length - done} 题没答` : '全部答完了' }),
            ]),
          );
        }
        sheetHost.replaceChildren(sheet);
        window.ui.restoreSheetScroll(sheetHost, previousScroll);
      }

      function paintAll() {
        paintHead();
        paintBody();
        paintFoot();
        paintSheet();
      }

      /* ── 计时 ── */
      function remainingMs() {
        if (paused) return run.remainingMs;
        return Math.max(0, (run.deadline || 0) - Date.now());
      }

      function paintTimer() {
        const left = remainingMs();
        const span = timerNode.querySelector('span:last-child');
        if (span) span.textContent = fmtClock(left / 1000);
        timerNode.classList.toggle('is-urgent', left < 5 * 60 * 1000 && !paused);
        timerNode.classList.toggle('is-paused', paused);
        if (left <= 0 && !paused) submit(true);
      }

      pauseButton.addEventListener('click', () => {
        if (!paused) {
          run.remainingMs = remainingMs();
          paused = true;
          pauseButton.textContent = '继续';
        } else {
          run.deadline = Date.now() + (run.remainingMs || 0);
          paused = false;
          pauseButton.textContent = '暂停';
        }
        persist();
        paintTimer();
        paintHead();
      });

      /* ── 交卷 ── */
      async function submit(auto) {
        if (submitting) return;
        const unanswered = questions.filter((question) => {
          const answer = answers[question.id];
          return !answer || !((answer.keys || []).length || String(answer.text || '').trim() || (answer.blanks || []).some((b) => String(b || '').trim()));
        }).length;

        if (!auto) {
          const yes = await confirmDialog({
            title: '交卷',
            message: unanswered
              ? `还有 ${unanswered} 道题没作答，确定要交卷吗？交卷后不能修改。`
              : '确定交卷吗？交卷后不能修改。',
            okText: '交卷',
            danger: true,
          });
          if (!yes) return;
        }

        submitting = true;
        submitButton.disabled = true;
        try {
          const durationSec = Math.round((Date.now() - (run.startedAt || Date.now())) / 1000);
          const result = await window.api.submitExam(id, { paper, responses: answers, durationSec });
          storage.session.remove(RUN_KEY(id));
          storage.session.set(RESULT_KEY(id), { paper, questions, answers, result: result.result, durationSec });
          window.ui.stamp(result.result.pass ? '及格' : '不及格');
          ctx.go(`#/bank/${id}/exam/result`);
        } catch (err) {
          submitting = false;
          submitButton.disabled = false;
          toast(errorMessage(err), 'warn');
        }
      }

      submitButton.addEventListener('click', () => submit(false));

      const timer = setInterval(paintTimer, 500);
      window.__viewCleanup = () => clearInterval(timer);

      const onKey = (event) => {
        const tag = (event.target && event.target.tagName) || '';
        if (tag === 'INPUT' || tag === 'TEXTAREA') return;
        if (event.key === 'ArrowRight' && index < questions.length - 1) {
          index += 1;
          persist();
          paintAll();
        }
        if (event.key === 'ArrowLeft' && index > 0) {
          index -= 1;
          persist();
          paintAll();
        }
      };
      document.addEventListener('keydown', onKey);
      const cleanupTimer = window.__viewCleanup;
      window.__viewCleanup = () => {
        cleanupTimer();
        document.removeEventListener('keydown', onKey);
      };

      paintAll();
      paintTimer();
      return wrap;
    },
  };

  /* ── 三、成绩报告 ─────────────────────────────────────── */

  window.Views.examResult = {
    async render(ctx) {
      const id = ctx.bankId;
      const saved = storage.session.get(RESULT_KEY(id), null);
      if (!saved) {
        ctx.go(`#/bank/${id}/exam`);
        toast('没有找到成绩单，重新考一次吧', 'warn');
        return null;
      }
      const { paper, questions, answers, result, durationSec } = saved;
      const byId = new Map(questions.map((q) => [q.id, q]));
      const wrap = h('div');

      wrap.appendChild(
        h('nav', { class: 'crumb' }, [
          h('a', { href: '#/banks', text: '我的题库' }),
          h('span', { class: 'sep', text: '/' }),
          h('a', { href: `#/bank/${id}`, text: '题库' }),
          h('span', { class: 'sep', text: '/' }),
          h('span', { text: '成绩报告' }),
        ]),
      );

      const ring = h('div', {
        class: `score-ring ${result.pass ? 'is-pass' : 'is-fail'}`,
        style: { '--pct': String(Math.max(0, Math.min(100, (result.earned / Math.max(1, result.maxScore)) * 100))) },
      }, [
        h('div', { class: 'score-val' }, [h('span', { text: fmtScore(result.earned) }), h('small', { text: `满分 ${fmtScore(result.maxScore)}` })]),
      ]);

      wrap.appendChild(
        h('section', { class: 'card result-hero' }, [
          ring,
          h('div', { class: 'result-verdict' }, [
            h('h2', null, [
              h('span', { text: result.pass ? '及格' : '不及格' }),
              h('span', { class: `tag ${result.pass ? 'tag-jade' : 'tag-seal'}`, text: `及格线 ${fmtScore(result.passScore)}` }),
            ]),
            h('p', { class: 'rline' }, [
              h('span', { text: '共 ' }),
              h('b', { text: String(result.items.length) }),
              h('span', { text: ' 题 · 答对 ' }),
              h('b', { text: String(result.correctCount) }),
              h('span', { text: ' 题 · 答错 ' }),
              h('b', { text: String(result.wrongCount + result.partialCount) }),
              h('span', { text: ' 题 · 未答 ' }),
              h('b', { text: String(result.blankCount) }),
              h('span', { text: ' 题' }),
            ]),
            result.manualCount
              ? h('p', { class: 'rline' }, [h('span', { text: '主观题 ' }), h('b', { text: String(result.manualCount) }), h('span', { text: ' 道待自评，未计入得分' })])
              : null,
            h('p', { class: 'rline' }, [h('span', { text: '用时 ' }), h('b', { text: fmtDuration(durationSec) }), h('span', { text: ` · 正确率 ${result.rate}%` })]),
            h('div', { style: { display: 'flex', gap: '10px', flexWrap: 'wrap', marginTop: '6px' } }, [
              result.wrongQids.length
                ? h('a', { class: 'btn btn-seal', href: `#/bank/${id}/practice?mode=wrong`, text: '马上练错题' })
                : h('a', { class: 'btn btn-primary', href: `#/bank/${id}/exam`, text: '再来一张' }),
              h('a', { class: 'btn', href: `#/bank/${id}/exam`, text: '重新组卷' }),
              h('a', { class: 'btn btn-ghost', href: `#/bank/${id}/wrong`, text: '错题本' }),
            ]),
          ]),
        ]),
      );

      /* 题型分布 */
      const bars = h('div', { class: 'type-bars' });
      for (const [type, stat] of Object.entries(result.byType || {})) {
        if (!stat.total) continue;
        const pct = stat.max > 0 ? Math.round((stat.earned / stat.max) * 100) : 0;
        bars.appendChild(
          h('div', { class: 'type-bar' }, [
            h('span', { class: 'tb-name', text: typeLabel(type) }),
            h('div', { class: `bar ${pct >= 60 ? 'jade' : 'seal'}` }, [h('span', { style: { width: `${pct}%` } })]),
            h('span', { class: 'tb-num', text: `${fmtScore(stat.earned)}/${fmtScore(stat.max)}` }),
          ]),
        );
      }
      wrap.appendChild(h('section', { class: 'card' }, [h('div', { class: 'card-head' }, [h('h2', { text: '题型得分分布' })]), bars]));

      /* 逐题回顾 */
      const reviewCard = h('section', { class: 'card' });
      reviewCard.appendChild(
        h('div', { class: 'card-head' }, [
          h('h2', { text: '逐题回顾' }),
          h('span', { class: 'muted', style: { fontSize: '12px' }, text: paper.config.showAnswer === 'never' ? '本场设置为不显示答案' : '点开每题看答案与解析' }),
        ]),
      );

      const list = h('div', { class: 'review-list' });
      result.items.forEach((item, i) => {
        const question = byId.get(item.qid);
        if (!question) return;
        const statusTag =
          item.status === 'correct'
            ? h('span', { class: 'tag tag-jade', text: `+${fmtScore(item.score)}` })
            : item.status === 'partial'
              ? h('span', { class: 'tag tag-gold', text: `+${fmtScore(item.score)} 部分` })
              : item.status === 'manual'
                ? h('span', { class: 'tag tag-blue', text: '待自评' })
                : item.status === 'blank'
                  ? h('span', { class: 'tag', text: '未答' })
                  : h('span', { class: 'tag tag-seal', text: '0' });

        const bodyHost = h('div', { class: 'review-body' });
        bodyHost.hidden = true;

        const head = h('button', { class: 'review-head', type: 'button' }, [
          h('span', { class: 'rv-idx', text: String(i + 1) }),
          h('span', { class: 'rv-stem', text: question.stem.length > 76 ? `${question.stem.slice(0, 76)}…` : question.stem }),
          h('span', { class: 'rv-tags' }, [h('span', { class: 'tag', text: typeLabel(question.type) }), statusTag]),
        ]);

        head.addEventListener('click', () => {
          bodyHost.hidden = !bodyHost.hidden;
          if (bodyHost.hidden) return;
          if (bodyHost.childElementCount) return;
          const fill = h('div', { style: { display: 'grid', gap: '10px' } });
          fill.appendChild(h('div', { class: 'q-stem', style: { fontSize: '15px' }, html: formatStem(question.stem) }));
          if (question.options) {
            fill.appendChild(
              h('div', { class: 'q-options' }, question.options.map((option) => {
                const classes = [];
                if (window.Judge.normalizeKeys(question.answer).includes(option.key)) classes.push('is-correct');
                else if ((item.keys || []).includes(option.key)) classes.push('is-wrong');
                return h('div', { class: `opt ${classes.join(' ')}`.trim(), style: { cursor: 'default' } }, [
                  h('span', { class: 'opt-key', text: option.key }),
                  h('span', { class: 'opt-text', html: formatStem(option.text) }),
                ]);
              })),
            );
          }
          if (paper.config.showAnswer !== 'never') {
            fill.appendChild(
              h('div', { class: 'verdict-kv' }, [
                h('span', null, ['正确答案 ', h('b', { text: item.answerText || '—' })]),
                h('span', null, ['我的作答 ', h('b', { text: item.responseText || '未作答' })]),
                h('span', null, ['得分 ', h('b', { class: 'num', text: `${fmtScore(item.score)} / ${fmtScore(item.max)}` })]),
              ]),
            );
            if (question.analyze) fill.appendChild(h('div', { class: 'analysis', text: question.analyze }));
          }
          bodyHost.appendChild(fill);
        });

        list.appendChild(h('div', { class: 'review-item' }, [head, bodyHost]));
      });
      reviewCard.appendChild(list);
      wrap.appendChild(reviewCard);

      void answers;
      return wrap;
    },
  };

  /* ── 四、练习记录 ─────────────────────────────────────── */

  window.Views.history = {
    async render(ctx) {
      const id = ctx.bankId;
      const detail = await window.api.bank(id);
      const [history] = await Promise.all([window.api.examHistory(id)]);

      const wrap = h('div');
      wrap.appendChild(
        h('nav', { class: 'crumb' }, [
          h('a', { href: '#/banks', text: '我的题库' }),
          h('span', { class: 'sep', text: '/' }),
          h('a', { href: `#/bank/${id}`, text: detail.bank.name }),
          h('span', { class: 'sep', text: '/' }),
          h('span', { text: '练习记录' }),
        ]),
      );

      wrap.appendChild(
        h('header', { class: 'page-head' }, [
          h('div', null, [
            h('h1', { text: '练习记录' }),
            h('p', { class: 'sub', text: `累计作答 ${detail.progress.answered} 次，答对 ${detail.progress.correct} 次，正确率 ${detail.progress.rate}%。` }),
          ]),
          h('a', { class: 'btn btn-primary', href: `#/bank/${id}/exam`, text: '再考一场' }),
        ]),
      );

      const attempts = history.attempts || [];
      if (!attempts.length) {
        wrap.appendChild(
          h('section', { class: 'card' }, [
            h('div', { class: 'empty' }, [
              h('div', { class: 'empty-mark', text: '▦' }),
              h('h3', { text: '还没有考试记录' }),
              h('p', { text: '配一张卷子考一次，成绩会自动留在这里，方便对比有没有进步。' }),
              h('a', { class: 'btn btn-primary', href: `#/bank/${id}/exam`, text: '去组卷' }),
            ]),
          ]),
        );
        return wrap;
      }

      const table = h('table', { class: 'table' }, [
        h('thead', null, [h('tr', null, ['时间', '卷子', '题量', '得分', '正确率', '用时', '结果'].map((text) => h('th', { text })))]),
        h(
          'tbody',
          null,
          attempts.map((attempt) =>
            h('tr', null, [
              h('td', { class: 'nowrap', text: fmtDate(attempt.at, true) }),
              h('td', { text: attempt.name || '模拟考试' }),
              h('td', { class: 'num', text: String(attempt.totalCount || '—') }),
              h('td', { class: 'num', text: `${fmtScore(attempt.earned)} / ${fmtScore(attempt.maxScore)}` }),
              h('td', { class: 'num', text: `${attempt.rate || 0}%` }),
              h('td', { class: 'num', text: fmtDuration(attempt.durationSec) }),
              h('td', null, [h('span', { class: `tag ${attempt.pass ? 'tag-jade' : 'tag-seal'}`, text: attempt.pass ? '及格' : '不及格' })]),
            ]),
          ),
        ),
      ]);

      wrap.appendChild(h('section', { class: 'card' }, [h('div', { class: 'table-wrap' }, [table])]));
      return wrap;
    },
  };
})();
