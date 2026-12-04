/*!
 * 视图：练习（js/view-practice.js）
 *
 * 刷题页的全部逻辑都在这里：
 *   题面（不同题型不同作答控件）→ 点一下立刻判分 → 朱批解析 → 右侧答题卡跟着变色。
 * 判分用 js/judge.js（与后端 lib/grade.js 同一套规则，测试里互相校验）。
 */
(function () {
  'use strict';

  window.Views = window.Views || {};
  const { h, typeLabel, formatStem, toast, answerSheet, storage, modal, confirmDialog, promptDialog, errorMessage } = window.ui;

  // v4：从这一版起，偏好按账号分开存（见 js/ui.js 的 storage.pref）
  const SETTINGS_KEY = 'practiceSettings.v4';
  const DEFAULT_SETTINGS = { autoNext: true, studyMode: false, shuffle: false, shuffleQuestions: false };
  const AUTO_NEXT_DELAY = 800;

  /**
   * 设置分两类：
   *   偏好（答对自动下一题 / 选项乱序 / 题型内乱序）→ 记住，下次接着用；
   *   临时状态（背题模式）→ **不记住**。
   *
   * 为什么背题模式不记：它改变的是「这一轮要不要判分」——开着它不判分、不进错题本、
   * 统计一直是 0。如果被记住，用户第二天想来正经做题，打开就是满屏答案、选项还点不动，
   * 而且这个状态是静默的（界面上只有一个小标签），这会让人一头雾水却找不到原因。
   * 每次进来重置的代价只是点一下开关，但这个代价是看得见的。
   *
   * 为什么按账号存：同一个浏览器上 A 和 B 先后登录，共用一份偏好就等于
   * 「A 设的乱序在 B 登录后照样生效」。用户会以为账号没生效 —— 那才是真的坏。
   */
  function loadSettings() {
    const saved = storage.pref.get(SETTINGS_KEY, {}) || {};
    return { ...DEFAULT_SETTINGS, ...saved, studyMode: false };
  }

  function saveSettings(settings) {
    const { autoNext, shuffle, shuffleQuestions } = settings;
    storage.pref.set(SETTINGS_KEY, { autoNext, shuffle, shuffleQuestions });
  }

  /* ── 「上次练到哪」 ─────────────────────────────────────
   * 练习到一半被叫走（去别的页面、关掉标签、切账号）再回来，不该从第 1 题重开。
   * 这里只记「第几题 + 这一组里的作答和判分」，按账号各存一份（storage.pref）。
   *
   * 为什么记这个不心疼：真正的成绩（错题本、答对答错数）一直在服务端按人存着，
   * 和这份记录无关。丢了一份记录只丢了「刚才练到哪」，不会丢成绩。
   */
  const SNAPSHOT_KEY = 'practiceSnapshot.v1';
  const SNAPSHOT_MAX = 6; // 最多同时记 6 种练法，再多就挤掉最旧的
  const SNAPSHOT_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 放了一个月没动过的，就别翻出来问了

  /**
   * 一种「练法」的指纹：同一个题库 + 同样的筛选 + 同样的乱序开关，才算同一次练习。
   * 换了题型 / 章节 / 乱序，题序就变了，硬要恢复只会指到另一道题上。
   */
  function snapshotSignature(parts) {
    return [
      parts.id,
      parts.mode,
      parts.type || '-',
      parts.chapter || '-',
      parts.size || 'all',
      parts.offset || 0,
      parts.shuffleQuestions ? 'shuffle' : 'ordered',
      parts.shuffleOptions ? 'opt-shuffle' : 'opt-order',
    ].join('|');
  }

  function readSnapshots() {
    const raw = storage.pref.get(SNAPSHOT_KEY, {});
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  }

  function writeSnapshot(entry) {
    const all = readSnapshots();
    all[entry.sig] = entry;
    const kept = Object.values(all)
      .filter((item) => item && item.sig)
      .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
      .slice(0, SNAPSHOT_MAX);
    const next = {};
    for (const item of kept) next[item.sig] = item;
    storage.pref.set(SNAPSHOT_KEY, next);
  }

  function dropSnapshot(sig) {
    const all = readSnapshots();
    if (!Object.prototype.hasOwnProperty.call(all, sig)) return;
    delete all[sig];
    storage.pref.set(SNAPSHOT_KEY, all);
  }

  /** 这条记录现在还值得「接着练」吗？不值得就返回 null */
  function resumeCandidate(saved, questions) {
    if (!saved || typeof saved !== 'object') return null;
    const updatedAt = Number(saved.updatedAt) || 0;
    if (!updatedAt || Date.now() - updatedAt > SNAPSHOT_TTL_MS) return null;

    const index = window.ui.resumeIndex(saved, questions);
    if (index < 0) return null;

    // 题库可能被改过：只认当前这一组里还存在的题
    const ids = new Set(questions.map((question) => question.id));
    const pick = (map) => {
      const out = {};
      for (const [qid, value] of Object.entries(map || {})) {
        if (ids.has(qid)) out[qid] = value;
      }
      return out;
    };
    const answers = pick(saved.answers);
    const verdicts = pick(saved.verdicts);
    const answeredCount = Object.keys(verdicts).length;

    // 上次其实什么都没做（停在第 1 题、也没作答）：不值得打扰用户
    if (answeredCount === 0 && index === 0) return null;
    return { index, answeredCount, updatedAt, answers, verdicts };
  }

  window.Views.practice = {
    async render(ctx) {
      const id = ctx.bankId;
      const mode = ctx.query.get('mode') || 'sequential';
      const type = ctx.query.get('type') || '';
      const chapter = ctx.query.get('chapter') || '';
      const sizeParam = Number(ctx.query.get('size'));
      const offset = Number(ctx.query.get('offset')) || 0;
      const settings = loadSettings();
      const sig = snapshotSignature({
        id,
        mode,
        type,
        chapter,
        size: sizeParam,
        offset,
        shuffleQuestions: settings.shuffleQuestions,
        shuffleOptions: settings.shuffle,
      });

      ctx.setFocus(true);

      const wrap = h('div');
      const session = await window.api.practice(id, {
        mode,
        type,
        chapter,
        size: sizeParam || undefined,
        offset,
        shuffleOptions: settings.shuffle,
        shuffleQuestions: settings.shuffleQuestions,
      });
      const bankInfo = await window.api.bank(id).catch(() => null);
      const bankName = bankInfo ? bankInfo.bank.name : '题库';

      wrap.appendChild(
        h('nav', { class: 'crumb' }, [
          h('a', { href: '#/banks', text: '我的题库' }),
          h('span', { class: 'sep', text: '/' }),
          h('a', { href: `#/bank/${id}`, text: bankName }),
          h('span', { class: 'sep', text: '/' }),
          h('span', { text: session.title }),
        ]),
      );

      if (!session.questions.length) {
        wrap.appendChild(emptySession({ id, mode, title: session.title }));
        return wrap;
      }

      /* ── 运行状态 ── */
      // 上次练到哪：同一账号、同一种练法才认（换人就换档，见 storage.pref）
      const resumable = resumeCandidate(readSnapshots()[sig], session.questions);
      const state = {
        questions: session.questions,
        index: resumable ? resumable.index : 0,
        startIndex: session.startIndex || 0,
        size: session.size || session.questions.length,
        total: session.total || session.questions.length,
        answers: resumable ? { ...resumable.answers } : {}, // qid → {keys, text, blanks}
        verdicts: resumable ? { ...resumable.verdicts } : {}, // qid → {status, correct, score, max}
        favorites: new Set(session.favorites || []),
        done: false,
      };

      const byId = () => state.questions[state.index];
      const currentVerdict = () => state.verdicts[byId().id] || null;

      /* ── 骨架 ── */
      const qcard = h('section', { class: 'card qcard' });
      const headHost = h('div', { class: 'qcard-head' });
      const bodyHost = h('div', { class: 'qbody' });
      const footHost = h('div', { class: 'q-foot' });
      qcard.append(headHost, bodyHost, footHost);

      const sheetHost = h('div', { style: { display: 'grid', gap: '14px' } });
      const layout = h('div', { class: 'practice-layout' }, [qcard, h('aside', null, [sheetHost])]);
      wrap.appendChild(layout);

      /* ── 判定与记录 ── */
      let advanceTimer = null;
      let advancePendingFor = null; // 已经排上「自动下一题」的题号

      function cancelAdvance() {
        if (advanceTimer) {
          clearTimeout(advanceTimer);
          advanceTimer = null;
        }
        advancePendingFor = null;
      }

      /** 答对之后排一次自动前进；只在这题还没被翻走时执行 */
      function scheduleAdvance(questionId) {
        cancelAdvance();
        advancePendingFor = questionId;
        advanceTimer = setTimeout(() => {
          advanceTimer = null;
          advancePendingFor = null;
          if (byId() && byId().id === questionId) next();
        }, AUTO_NEXT_DELAY);
      }

      function judgeNow() {
        const question = byId();
        const answer = state.answers[question.id] || {};
        const verdict = window.Judge.judgeOne(question, answer, { score: 1 });
        state.verdicts[question.id] = verdict;
        const isManual = verdict.status === 'manual';
        window.api
          .answer(id, {
            qid: question.id,
            correct: isManual ? null : verdict.correct,
            keys: answer.keys || [],
            type: question.type,
            index: state.startIndex + state.index + 1,
          })
          .catch(() => toast('这条作答没能记录下来（刷新后可能丢分数统计）', 'warn'));

        // 客观题答对 → 自动下一题（主观题等用户自己判）
        // 注意顺序：先排上「即将前进」，再重绘，提示条才会出现在解析块里
        if (verdict.status === 'correct' && settings.autoNext) scheduleAdvance(question.id);

        paintAll(); // 里面会顺手把「练到哪」记下来
      }

      function pick(keys) {
        const question = byId();
        if (currentVerdict()) return;
        state.answers[question.id] = { ...(state.answers[question.id] || {}), keys };
        if (question.type === 'multiple' || question.type === 'indef') {
          paintBody();
          paintFoot();
          paintSheet();
        } else {
          judgeNow();
        }
      }

      function toggleKey(key) {
        const question = byId();
        if (currentVerdict()) return;
        const prev = (state.answers[question.id] || {}).keys || [];
        const next = prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key].sort();
        state.answers[question.id] = { ...(state.answers[question.id] || {}), keys: next };
        paintBody();
        paintFoot();
        paintSheet();
      }

      /** 多选题「全选 / 取消全选」 */
      function toggleAll() {
        const question = byId();
        if (currentVerdict()) return;
        const allKeys = (question.options || []).map((option) => option.key);
        const picked = (state.answers[question.id] || {}).keys || [];
        const allPicked = allKeys.length > 0 && picked.length === allKeys.length;
        state.answers[question.id] = {
          ...(state.answers[question.id] || {}),
          keys: allPicked ? [] : allKeys.slice().sort(),
        };
        paintBody();
        paintFoot();
        paintSheet();
      }

      /** 统一的「确认答案」：多选、填空、简答都从这里进 */
      function confirmAnswer() {
        const question = byId();
        if (currentVerdict()) return;
        const answer = state.answers[question.id] || {};
        if (window.Judge.isChoice(question.type)) {
          if (!(answer.keys || []).length) {
            toast('先选一下答案', 'warn');
            return;
          }
          judgeNow();
          return;
        }
        if (question.type === 'fill') {
          if (!(answer.blanks || []).some((value) => String(value || '').trim())) {
            toast('先把空填上', 'warn');
            return;
          }
        } else if (!String(answer.text || '').trim()) {
          toast('先写点什么再提交', 'warn');
          return;
        }
        judgeNow();
      }

      /**
       * 主观题自评：机器判不了对错，就让用户自己判。
       * 「答对了」→ 记录为答对并直接下一题；「答错了」→ 记录进错题本，停在这题看参考答案。
       */
      function selfJudge(ok) {
        const question = byId();
        const answer = state.answers[question.id] || {};
        state.verdicts[question.id] = {
          status: ok ? 'correct' : 'wrong',
          correct: ok,
          score: 0,
          max: 1,
          selfJudged: true,
        };
        window.api
          .answer(id, {
            qid: question.id,
            correct: ok,
            keys: [],
            type: question.type,
            index: state.startIndex + state.index + 1,
            selfJudged: true,
          })
          .catch(() => toast('这条自评没能记录下来', 'warn'));

        if (!ok) {
          toast('已记入错题本，看完参考答案再走', 'ok');
          paintAll();
          return;
        }
        next();
      }

      /* ── 题面 ── */
      function paintHead() {
        const question = byId();
        const verdict = currentVerdict();
        // 注意：replaceChildren(null) 会塞进一个内容为 "null" 的文本节点，
        // 所以条件项要先 filter(Boolean) 再传进去
        headHost.replaceChildren(
          ...[
            h('span', { class: `tag ${question.type === 'judge' ? 'tag-gold' : question.type === 'fill' ? 'tag-jade' : 'tag-blue'}`, text: typeLabel(question.type) }),
            h('span', { class: 'q-index' }, [h('b', { text: String(state.index + 1) }), ` / ${state.questions.length}`]),
            question.chapter ? h('span', { class: 'muted', style: { fontSize: '12px' }, text: question.chapter }) : null,
            h('span', { class: 'spacer' }),
            settings.studyMode ? h('span', { class: 'tag tag-gold', text: '背题模式' }) : null,
            verdict ? h('span', { class: `tag ${verdict.status === 'correct' ? 'tag-jade' : verdict.status === 'manual' ? 'tag-blue' : 'tag-seal'}`, text: verdictText(verdict) }) : null,
          ].filter(Boolean),
        );
      }

      function verdictText(verdict) {
        if (verdict.status === 'correct') return '答对';
        if (verdict.status === 'partial') return '部分正确';
        if (verdict.status === 'manual') return '待自评';
        if (verdict.status === 'blank') return '未作答';
        return '答错';
      }

      function optionNodes(question, { disabled }) {
        const order = Array.isArray(question.order) && question.order.length ? question.order : (question.options || []).map((o) => o.key);
        const options = order.map((key) => (question.options || []).find((o) => o.key === key)).filter(Boolean);
        const picked = (state.answers[question.id] || {}).keys || [];
        const verdict = currentVerdict();
        const answerKeys = window.Judge.normalizeKeys(question.answer);
        const reveal = Boolean(verdict) || settings.studyMode;

        if (question.type === 'judge') {
          const row = h('div', { class: 'judge-row' });
          for (const option of options) {
            const classes = [];
            if (picked.includes(option.key)) classes.push('is-picked');
            if (reveal && answerKeys.includes(option.key)) classes.push('is-correct');
            else if (reveal && picked.includes(option.key)) classes.push('is-wrong');
            row.appendChild(
              h('button', {
                class: `judge-btn ${classes.join(' ')}`.trim(),
                type: 'button',
                disabled: disabled || reveal,
                on: { click: () => pick([option.key]) },
              }, [
                h('span', { class: 'glyph', text: option.key === 'A' ? '√' : '×' }),
                h('span', { text: option.text }),
              ]),
            );
          }
          return row;
        }

        const box = h('div', { class: 'q-options' });
        const multi = question.type === 'multiple' || question.type === 'indef';

        if (multi && !reveal && !disabled) {
          // 多选题给一个「全选」勾选框：有些题答案就是全选，一个个点太累
          const allPicked = options.length > 0 && picked.length === options.length;
          const somePicked = picked.length > 0 && picked.length < options.length;
          const checkbox = h('input', { type: 'checkbox' });
          checkbox.checked = allPicked;
          checkbox.indeterminate = somePicked;
          checkbox.addEventListener('change', () => toggleAll());
          box.appendChild(
            h('div', { class: 'options-head' }, [
              h('label', { class: 'select-all' }, [checkbox, h('span', { text: '全选' })]),
              h('span', { class: 'muted', style: { fontSize: '12px' }, text: '选完点「确认答案」；再点一次选项可以取消' }),
            ]),
          );
        }

        for (const option of options) {
          const classes = [];
          if (picked.includes(option.key)) classes.push('is-picked');
          if (reveal && answerKeys.includes(option.key)) classes.push('is-correct');
          else if (reveal && picked.includes(option.key)) classes.push('is-wrong');
          box.appendChild(
            h('button', {
              class: `opt ${classes.join(' ')}`.trim(),
              type: 'button',
              disabled: disabled || reveal,
              on: {
                click: () => {
                  if (multi) toggleKey(option.key);
                  else pick([option.key]);
                },
              },
            }, [h('span', { class: 'opt-key', text: option.key }), h('span', { class: 'opt-text', html: formatStem(option.text) })]),
          );
        }
        return box;
      }

      function fillNodes(question, { disabled }) {
        const count = Math.max(1, Number(question.blanks) || (question.answer || []).length || 1);
        const answer = state.answers[question.id] || {};
        const blanks = answer.blanks || [];
        const reveal = Boolean(currentVerdict()) || settings.studyMode;
        const box = h('div', { class: 'fill-area' });
        for (let i = 0; i < count; i += 1) {
          const input = h('input', {
            class: 'input',
            type: 'text',
            placeholder: count > 1 ? `第 ${i + 1} 空` : '在这里作答',
            value: blanks[i] || '',
            disabled: disabled || reveal,
          });
          input.addEventListener('input', () => {
            const next = [...(state.answers[question.id]?.blanks || [])];
            next[i] = input.value;
            state.answers[question.id] = { ...(state.answers[question.id] || {}), blanks: next };
            paintSheet();
          });
          input.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              confirmAnswer();
            }
          });
          box.appendChild(
            h('div', { class: 'fill-row' }, [
              count > 1 ? h('span', { class: 'idx', text: `第${i + 1}空` }) : null,
              input,
            ]),
          );
        }
        return box;
      }

      function textNodes(question, { disabled }) {
        const answer = state.answers[question.id] || {};
        const reveal = Boolean(currentVerdict()) || settings.studyMode;
        const area = h('textarea', {
          class: 'textarea text-area',
          placeholder: '写下你的答案。主观题不自动判分，提交后会给出参考答案，自己对照打分。',
          disabled: disabled || reveal,
          style: { minHeight: '130px' },
        });
        area.value = answer.text || '';
        area.addEventListener('input', () => {
          state.answers[question.id] = { ...(state.answers[question.id] || {}), text: area.value };
          paintSheet();
        });
        return area;
      }

      function verdictBlock(question, verdict) {
        const status = verdict ? verdict.status : 'manual';
        const cls = status === 'correct' ? '' : status === 'partial' ? 'is-partial' : 'is-wrong';
        const answerKeys = window.Judge.normalizeKeys(question.answer);
        const picked = (state.answers[question.id] || {}).keys || [];

        let title = '答对了';
        let titleClass = 'ok';
        if (status === 'wrong' || status === 'blank') {
          title = status === 'blank' ? '没有作答' : '答错了';
          titleClass = 'no';
        } else if (status === 'partial') {
          title = '部分正确';
          titleClass = 'half';
        } else if (status === 'manual') {
          title = '主观题 · 自己核对';
          titleClass = 'half';
        }

        const kv = h('div', { class: 'verdict-kv' });
        if (window.Judge.isChoice(question.type)) {
          kv.append(
            h('span', null, ['正确答案 ', h('b', { text: window.ui.answerLabel(question) })]),
            h('span', null, ['我的作答 ', h('b', { text: picked.length ? picked.join('、') : '—' })]),
          );
        } else if (question.type === 'fill') {
          kv.append(
            h('span', null, ['正确答案 ', h('b', { text: window.ui.answerLabel(question) })]),
            h('span', null, ['我的作答 ', h('b', { text: (state.answers[question.id]?.blanks || []).join('；') || '—' })]),
          );
        } else {
          kv.append(h('span', null, ['参考答案 ', h('b', { text: window.ui.answerLabel(question) || '（本题没有参考答案）' })]));
        }
        void answerKeys;

        const analysisText = question.analyze || '';
        const children = [
          h('div', { class: 'verdict-head' }, [
            h('span', { class: `verdict-title ${titleClass}`, text: title }),
            verdict && verdict.selfJudged ? h('span', { class: 'tag tag-gold', text: '自评' }) : null,
            question.from ? h('span', { class: 'muted', style: { fontSize: '12px' }, text: `原题号 ${question.from}` }) : null,
          ]),
          kv,
        ];

        // 答对并且已经排上「自动下一题」：给个提示 + 一个反悔按钮
        if (advancePendingFor === question.id) {
          children.push(
            h('div', { class: 'advance-hint' }, [
              h('span', { text: `答对了，${(AUTO_NEXT_DELAY / 1000).toFixed(1)} 秒后自动进入下一题` }),
              h('button', {
                class: 'btn btn-sm btn-ghost',
                type: 'button',
                text: '停一下看解析',
                on: {
                  click: () => {
                    cancelAdvance();
                    paintBody();
                  },
                },
              }),
            ]),
          );
        }

        // 主观题：机器判不了，让用户自己判 —— 答对直接走，答错留在这题看参考答案
        if (status === 'manual') {
          children.push(
            h('div', { class: 'self-judge' }, [
              h('span', { class: 'muted', style: { fontSize: '12.5px' }, text: '主观题不自动判分，对着参考答案自己判一下：' }),
              h('div', { class: 'self-judge-acts' }, [
                h('button', {
                  class: 'btn btn-sm btn-primary',
                  type: 'button',
                  text: '✓ 答对了，下一题',
                  on: { click: () => selfJudge(true) },
                }),
                h('button', {
                  class: 'btn btn-sm btn-seal',
                  type: 'button',
                  text: '✗ 答错了，进错题本',
                  on: { click: () => selfJudge(false) },
                }),
              ]),
            ]),
          );
        }

        children.push(h('div', { class: `analysis${analysisText ? '' : ' no-text'}`, text: analysisText || '这道题没有录入解析。' }));
        return h('div', { class: `verdict ${cls}`.trim() }, children);
      }

      function paintBody() {
        const question = byId();
        const verdict = currentVerdict();
        const locked = Boolean(verdict) && !settings.studyMode;
        bodyHost.replaceChildren();

        // 背题模式是个「不判分」的隐形状态，必须摆在明面上，并且给一键退出
        if (settings.studyMode) {
          bodyHost.appendChild(
            h('div', { class: 'study-banner' }, [
              h('span', { class: 'tag tag-gold', text: '背题模式' }),
              h('span', { style: { flex: '1', minWidth: '0' }, text: '直接显示答案与解析，本次不计入答题统计、不进错题本。' }),
              h('button', {
                class: 'btn btn-sm',
                type: 'button',
                text: '退出背题模式',
                on: {
                  click: () => {
                    settings.studyMode = false;
                    saveSettings(settings);
                    paintAll();
                    paintSheet();
                  },
                },
              }),
            ]),
          );
        }

        if (question.material) bodyHost.appendChild(h('div', { class: 'q-material', html: formatStem(question.material) }));
        bodyHost.appendChild(h('div', { class: 'q-stem', html: formatStem(question.stem) }));

        if (settings.studyMode) {
          bodyHost.appendChild(optionNodes(question, { disabled: true }));
          if (!window.Judge.isChoice(question.type)) {
            bodyHost.appendChild(question.type === 'fill' ? fillNodes(question, { disabled: true }) : textNodes(question, { disabled: true }));
          }
          bodyHost.appendChild(verdictBlock(question, null));
          return;
        }

        if (window.Judge.isChoice(question.type)) {
          bodyHost.appendChild(optionNodes(question, { disabled: locked }));
          const needsConfirm = (question.type === 'multiple' || question.type === 'indef') && !locked;
          if (needsConfirm) {
            bodyHost.appendChild(
              h('div', { style: { marginTop: '16px', display: 'flex', gap: '10px', alignItems: 'center' } }, [
                h('button', { class: 'btn btn-primary', type: 'button', text: '确认答案', on: { click: () => confirmAnswer() } }),
                h('span', { class: 'muted', style: { fontSize: '12px' }, text: '多选题：选完再确认，漏选按规则可能不得分' }),
              ]),
            );
          }
        } else if (question.type === 'fill') {
          bodyHost.appendChild(fillNodes(question, { disabled: locked }));
          if (!locked) {
            bodyHost.appendChild(
              h('div', { style: { marginTop: '16px' } }, [
                h('button', { class: 'btn btn-primary', type: 'button', text: '提交答案', on: { click: () => confirmAnswer() } }),
              ]),
            );
          }
        } else {
          bodyHost.appendChild(textNodes(question, { disabled: locked }));
          if (!locked) {
            bodyHost.appendChild(
              h('div', { style: { marginTop: '14px' } }, [
                h('button', { class: 'btn btn-primary', type: 'button', text: '提交并看参考答案', on: { click: () => confirmAnswer() } }),
              ]),
            );
          }
        }

        if (verdict) bodyHost.appendChild(verdictBlock(question, verdict));
      }

      function paintFoot() {
        const question = byId();
        const isFav = state.favorites.has(question.id);
        footHost.replaceChildren(
          h('button', { class: 'btn', type: 'button', text: '← 上一题', disabled: state.index === 0, on: { click: prev } }),
          h('button', { class: 'btn btn-primary', type: 'button', text: '下一题 →', on: { click: next } }),
          h('div', { class: 'q-acts' }, [
            h('button', {
              class: `icon-btn${isFav ? ' is-on' : ''}`,
              type: 'button',
              text: `${isFav ? '★' : '☆'} 收藏`,
              title: '把这道题加入收藏',
              on: {
                click: async (event) => {
                  const button = event.currentTarget;
                  const on = !state.favorites.has(question.id);
                  if (on) state.favorites.add(question.id);
                  else state.favorites.delete(question.id);
                  button.classList.toggle('is-on', on);
                  button.textContent = `${on ? '★' : '☆'} 收藏`;
                  try {
                    await window.api.favorite(id, question.id, on);
                    toast(on ? '已收藏' : '已取消收藏', 'ok');
                  } catch (err) {
                    toast(errorMessage(err), 'warn');
                  }
                },
              },
            }),
            h('button', {
              class: 'icon-btn seal',
              type: 'button',
              text: '✓ 斩题',
              title: '这题我懂了：从错题本里移除',
              on: {
                click: async () => {
                  try {
                    await window.api.dropWrong(id, question.id);
                    toast('已从错题本移除', 'ok');
                  } catch (err) {
                    toast(errorMessage(err), 'warn');
                  }
                },
              },
            }),
            h('button', {
              class: 'icon-btn',
              type: 'button',
              text: '✎ 笔记',
              title: '给这道题记一条笔记',
              on: {
                click: async () => {
                  const note = await promptDialog({ title: '给这道题记一条笔记', label: '笔记内容', placeholder: '比如：这题总是把 B 和 D 搞混', multiline: true, okText: '保存' });
                  if (note == null) return;
                  try {
                    await window.api.note(id, question.id, note);
                    toast(note.trim() ? '笔记已保存' : '笔记已清空', 'ok');
                  } catch (err) {
                    toast(errorMessage(err), 'warn');
                  }
                },
              },
            }),
          ]),
        );
      }

      function paintSheet() {
        // 重建前先记住答题卡滚到哪了：重建 DOM 会让滚动条弹回顶部，
        // 点第 209 题的格子结果看到的是第 1~42 题，像是「又跳回第一题」。
        const previousScroll = (sheetHost.querySelector('.sheet-grid') || {}).scrollTop;

        const states = state.questions.map((question) => {
          const verdict = state.verdicts[question.id];
          if (verdict) {
            if (verdict.status === 'correct') return 'correct';
            if (verdict.status === 'partial') return 'partial';
            if (verdict.status === 'manual') return 'answered';
            if (verdict.status === 'blank') return 'wrong';
            return 'wrong';
          }
          const answer = state.answers[question.id];
          const touched = answer && ((answer.keys || []).length || String(answer.text || '').trim() || (answer.blanks || []).some((b) => String(b || '').trim()));
          return touched ? 'answered' : 'blank';
        });

        const correct = states.filter((s) => s === 'correct').length;
        const wrong = states.filter((s) => s === 'wrong').length;
        const done = states.filter((s) => s !== 'blank').length;
        const rate = done ? Math.round((correct / done) * 1000) / 10 : 0;

        const sheet = answerSheet({
          total: state.questions.length,
          current: state.index,
          states,
          meta: `已答 ${done}/${state.questions.length}`,
          onJump: (index) => {
            cancelAdvance();
            state.index = index;
            paintAll();
          },
        });

        const stats = h('div', { class: 'sheet-stats' }, [
          h('dl', { class: 'sheet-stat jade' }, [h('dt', { text: '答对' }), h('dd', { text: String(correct) })]),
          h('dl', { class: 'sheet-stat seal' }, [h('dt', { text: '答错' }), h('dd', { text: String(wrong) })]),
        ]);

        const acts = h('div', { class: 'sheet-acts' }, [
          h('button', {
            class: 'btn btn-primary btn-block',
            type: 'button',
            text: '查看本组成绩',
            on: { click: () => showSummary({ correct, wrong, done, rate }) },
          }),
          // 「重新来一组」是明确要重开，先把「练到哪」的记录删掉，
          // 否则重画后马上又弹「接着上次继续？」，等于刚说完重来又问要不要接着
          h('button', {
            class: 'btn btn-block',
            type: 'button',
            text: '重新来一组',
            on: {
              click: () => {
                dropSnapshot(sig);
                window.App.render();
              },
            },
          }),
          h('a', { class: 'btn btn-block btn-ghost', href: `#/bank/${id}`, text: '回题库' }),
        ]);

        const sheetBody = sheet.querySelector('.sheet-body');
        if (sheetBody) {
          sheetBody.appendChild(stats);
          sheetBody.appendChild(acts);
        }

        const settingsCard = h('section', { class: 'sheet' }, [
          h('div', { class: 'sheet-head' }, [h('h3', { text: '设置' })]),
          h('div', { class: 'sheet-body' }, [
            h('div', { class: 'setting-list' }, [
              switchRow('答对自动下一题', '选择 / 判断答对就前进，答错留在这题', settings.autoNext, (on) => {
                settings.autoNext = on;
                saveSettings(settings);
                if (!on) {
                  cancelAdvance();
                  paintBody();
                }
              }),
              switchRow('背题模式', '直接看答案；刷新后自动关闭', settings.studyMode, (on) => {
                settings.studyMode = on;
                saveSettings(settings);
                paintAll();
              }),
              switchRow('选项乱序', '打乱 A/B/C/D 的位置', settings.shuffle, (on) => {
                settings.shuffle = on;
                saveSettings(settings);
                toast(on ? '下一组开始乱序' : '已关闭乱序');
              }),
              switchRow('护眼模式', '换成暖色纸底', ctx.eyeCare(), (on) => {
                ctx.applyEyeCare(on);
              }),
            ]),
          ]),
        ]);

        /* 本轮范围：题型 / 出题顺序 —— 默认「全部题型 + 按题库顺序」，改一下就地换一组 */
        const typeOptions = (bankInfo && bankInfo.sections && bankInfo.sections.types ? bankInfo.sections.types : [])
          .filter((item) => item.count > 0);
        const currentType = mode === 'type' ? type : '';
        const typeSelect = h('select', { class: 'select select-sm', 'aria-label': '练哪个题型' }, [
          h('option', { value: '', text: `全部题型（${bankInfo ? bankInfo.bank.count : state.total} 题）`, selected: !currentType }),
          ...typeOptions.map((item) =>
            h('option', { value: item.key, text: `${typeLabel(item.key)}（${item.count}）`, selected: item.key === currentType }),
          ),
        ]);
        typeSelect.addEventListener('change', () => {
          const value = typeSelect.value;
          const params = new URLSearchParams();
          const nextMode = value ? 'type' : (mode === 'type' ? 'sequential' : mode);
          params.set('mode', nextMode);
          if (value) params.set('type', value);
          if (sizeParam) params.set('size', String(sizeParam));
          ctx.go(`#/bank/${id}/practice?${params.toString()}`);
        });

        const orderSelect = h('select', { class: 'select select-sm', 'aria-label': '出题顺序' }, [
          h('option', { value: 'order', text: '按题库顺序', selected: !settings.shuffleQuestions }),
          h('option', { value: 'shuffle', text: '题型内乱序', selected: Boolean(settings.shuffleQuestions) }),
        ]);
        orderSelect.addEventListener('change', () => {
          settings.shuffleQuestions = orderSelect.value === 'shuffle';
          saveSettings(settings);
          window.App.render(); // 重新取一组题，顺序立刻生效
        });

        const canPickType = ['sequential', 'random', 'type', 'refined'].includes(mode);
        const canPickOrder = ['sequential', 'type', 'chapter', 'wrong', 'hard', 'favorite'].includes(mode);

        const scopeCard = h('div', { class: 'card session-card' }, [
          h('div', { style: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '10px' } }, [
            h('h3', { class: 'session-title', text: session.title }),
            h('span', { class: 'num muted', style: { fontSize: '12px' }, text: `${state.total} 题` }),
          ]),
          h('div', { class: 'bar' }, [
            h('span', { style: { width: `${state.total ? Math.min(100, ((state.startIndex + done) / state.total) * 100) : 0}%` } }),
          ]),
          h('p', {
            class: 'muted',
            style: { fontSize: '11.5px', marginTop: '-2px' },
            text: `本组从第 ${state.startIndex + 1} 题开始 · 共 ${state.questions.length} 题`,
          }),
          canPickType
            ? h('label', { class: 'scope-row' }, [h('span', { text: '题型' }), typeSelect])
            : null,
          canPickOrder
            ? h('label', { class: 'scope-row' }, [h('span', { text: '出题顺序' }), orderSelect])
            : null,
        ]);

        sheetHost.replaceChildren(scopeCard, sheet, settingsCard);
        window.ui.restoreSheetScroll(sheetHost, previousScroll);
      }

      function switchRow(label, hint, checked, onChange) {
        const input = h('input', { type: 'checkbox' });
        input.checked = Boolean(checked);
        input.addEventListener('change', () => onChange(input.checked));
        return h('label', { class: 'setting-item' }, [
          h('span', null, [h('span', { text: label }), h('small', { text: hint })]),
          h('span', { class: 'switch' }, [input, h('span', { class: 'switch-track' })]),
        ]);
      }

      /* ── 记下「练到哪」 ── */

      // 上一次真正写进去的内容。用来避免「重画一次就写一次」，也免得无谓刷新时间戳。
      let lastSnapshotJson = '';

      function snapshotData() {
        const current = byId();
        return {
          qid: current ? current.id : '',
          index: state.index,
          startIndex: state.startIndex,
          size: state.size,
          total: state.total,
          answeredCount: Object.keys(state.verdicts).length,
          answers: state.answers,
          verdicts: state.verdicts,
        };
      }

      /**
       * 每次重画后把当前位置记下来 —— 用户随时可能被叫走，没有「合适时机」可挑。
       * 三种情况会把记录删掉，而不是留着下次问：
       *   1. 这一组已经走到头了（state.done）；
       *   2. 整组都答完了；
       *   3. 还什么都没做（停在第 1 题、也没作答）—— 留一条空记录只会下次白问一遍。
       */
      function saveSnapshot() {
        if (state.done) {
          dropSnapshot(sig);
          lastSnapshotJson = '';
          return;
        }
        const answeredCount = Object.keys(state.verdicts).length;
        if (!answeredCount && state.index === 0) {
          dropSnapshot(sig);
          lastSnapshotJson = '';
          return;
        }
        if (answeredCount >= state.questions.length) {
          dropSnapshot(sig);
          lastSnapshotJson = '';
          return;
        }
        const data = snapshotData();
        const json = JSON.stringify(data);
        if (json === lastSnapshotJson) return;
        lastSnapshotJson = json;
        writeSnapshot({ sig, bankId: id, updatedAt: Date.now(), ...data });
      }

      /**
       * 回来时问一句：接着上次练，还是从头开始。
       *
       * 关掉弹窗（× / Esc / 点遮罩）当作「接着上次」：默认不毁东西，
       * 毁东西（清掉这一组的判分显示）才需要明确点一下。
       */
      function askResume(candidate) {
        const where = state.startIndex + candidate.index + 1;
        const when = window.ui.relativeTime(candidate.updatedAt);
        modal({
          title: '接着上次继续？',
          body: h('div', { style: { display: 'grid', gap: '10px' } }, [
            h('p', {
              class: 'soft',
              style: { lineHeight: '1.8', fontSize: '13.5px' },
              text: `上次练到第 ${where} 题，这一组已作答 ${candidate.answeredCount} 题（${when}）。`,
            }),
            h('p', {
              class: 'muted',
              style: { fontSize: '12.5px' },
              text: '选「从头开始」就回到第 1 题，这一组的判分显示会清掉；错题本和累计统计不受影响。',
            }),
          ]),
          actions: [
            { label: '从头开始', value: 'restart' },
            { label: '接着上次继续', value: 'resume', kind: 'primary' },
          ],
        }).then((value) => {
          if (value !== 'restart') return;
          state.index = 0;
          state.answers = {};
          state.verdicts = {};
          lastSnapshotJson = '';
          paintAll(); // 什么都没做 → saveSnapshot 顺手把这条记录删掉
        });
      }

      function paintAll() {
        paintHead();
        paintBody();
        paintFoot();
        paintSheet();
        saveSnapshot();
      }

      /* ── 导航 ── */
      function next() {
        cancelAdvance();
        if (state.index >= state.questions.length - 1) {
          showGroupEnd();
          return;
        }
        state.index += 1;
        paintAll();
      }

      function prev() {
        cancelAdvance();
        if (state.index <= 0) return;
        state.index -= 1;
        paintAll();
      }

      function showSummary({ correct, wrong, done, rate }) {
        const unanswered = state.questions.length - done;
        modal({
          title: '本组成绩',
          body: h('div', { style: { display: 'grid', gap: '14px' } }, [
            h('div', { class: 'stat-row' }, [
              h('dl', { class: 'stat' }, [h('dt', { text: '已答' }), h('dd', { text: String(done) })]),
              h('dl', { class: 'stat' }, [h('dt', { text: '答对' }), h('dd', { style: { color: 'var(--jade)' }, text: String(correct) })]),
              h('dl', { class: 'stat' }, [h('dt', { text: '答错' }), h('dd', { style: { color: 'var(--seal)' }, text: String(wrong) })]),
              h('dl', { class: 'stat' }, [h('dt', { text: '正确率' }), h('dd', { text: `${rate}%` })]),
            ]),
            unanswered > 0 ? h('p', { class: 'muted', style: { fontSize: '12.5px' }, text: `还有 ${unanswered} 题没做，可以继续。` }) : null,
          ]),
          actions: [
            { label: '继续练', value: null },
            wrong > 0 ? { label: '练这一组的错题', value: 'wrong', kind: 'primary' } : { label: '再来一组', value: 'again', kind: 'primary' },
          ],
        }).then((value) => {
          // 看完成绩再走（练错题 / 再来一组）都表示这一组结束了：别再问「接着上次」
          if (value === 'wrong' || value === 'again') dropSnapshot(sig);
          if (value === 'wrong') ctx.go(`#/bank/${id}/practice?mode=wrong`);
          if (value === 'again') window.App.render();
        });
      }

      function showGroupEnd() {
        const states = state.questions.map((question) => state.verdicts[question.id]);
        const correct = states.filter((v) => v && v.status === 'correct').length;
        const wrong = states.filter((v) => v && (v.status === 'wrong' || v.status === 'partial')).length;
        const nextOffset = state.startIndex + state.questions.length;
        const hasMore = nextOffset < state.total;

        bodyHost.replaceChildren(
          h('div', { class: 'empty', style: { padding: '40px 20px' } }, [
            h('div', { class: 'empty-mark', text: '讫' }),
            h('h3', { text: '这一组做完了' }),
            h('p', { text: `本组 ${state.questions.length} 题：答对 ${correct} 题，答错 ${wrong} 题。${wrong ? '答错的题已经进错题本了。' : '这一组全对，稳。'}` }),
            h('div', { class: 'hero-acts', style: { justifyContent: 'center' } }, [
              hasMore
                ? h('a', {
                    class: 'btn btn-primary',
                    href: `#/bank/${id}/practice?mode=${encodeURIComponent(mode)}&offset=${nextOffset}&size=${state.size}`,
                    text: `继续下一组（第 ${nextOffset + 1} 题起）`,
                  })
                : null,
              wrong ? h('a', { class: 'btn btn-seal', href: `#/bank/${id}/practice?mode=wrong`, text: '马上练错题' }) : null,
              h('button', { class: 'btn', type: 'button', text: '重做这一组', on: { click: () => window.App.render() } }),
              h('a', { class: 'btn btn-ghost', href: `#/bank/${id}`, text: '回题库' }),
            ]),
          ]),
        );
        footHost.replaceChildren(h('span', { class: 'muted', style: { fontSize: '12.5px' }, text: '本组结束' }));
        state.done = true;
        dropSnapshot(sig); // 走到头了，没必要再问「接着上次」
      }

      /* ── 键盘 ── */
      const onKey = (event) => {
        if (document.getElementById('modal-host') && !document.getElementById('modal-host').hidden) return;
        const tag = (event.target && event.target.tagName) || '';
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
          // 输入框里：Ctrl/Cmd+Enter 提交；填空/简答的普通 Enter 在各自的输入框里已经处理
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            confirmAnswer();
          }
          return;
        }
        const question = byId();
        if (!question || state.done) return;
        const key = String(event.key || '').toUpperCase();
        if (key === 'Q' && (question.type === 'multiple' || question.type === 'indef') && !currentVerdict()) {
          // Q = 全选 / 取消全选，和题面上的勾选框一个意思
          event.preventDefault();
          toggleAll();
          return;
        }
        if (/^[A-H]$/.test(key) && window.Judge.isChoice(question.type)) {
          const exists = (question.options || []).some((o) => o.key === key);
          if (!exists) return;
          event.preventDefault();
          if (question.type === 'multiple' || question.type === 'indef') toggleKey(key);
          else pick([key]);
          return;
        }
        if (event.key === 'Enter') {
          event.preventDefault();
          const verdict = currentVerdict();
          // 没判分就先把当前作答交上去（多选/填空/简答都需要这一步），判过了才翻页
          if (!verdict) confirmAnswer();
          else next();
          return;
        }
        if (event.key === 'ArrowRight') next();
        if (event.key === 'ArrowLeft') prev();
      };
      document.addEventListener('keydown', onKey);
      window.__viewCleanup = () => {
        cancelAdvance();
        document.removeEventListener('keydown', onKey);
      };

      // 刚恢复出来的内容不必再写一遍（写了也只是把时间戳刷新成「刚刚」）
      lastSnapshotJson = resumable ? JSON.stringify(snapshotData()) : '';
      paintAll();
      if (resumable) askResume(resumable);
      return wrap;
    },
  };

  function emptySession({ id, mode, title }) {
    const isWrong = mode === 'wrong' || mode === 'hard';
    const isFav = mode === 'favorite';
    return h('section', { class: 'card' }, [
      h('div', { class: 'empty' }, [
        h('div', { class: 'empty-mark', text: isWrong ? '✓' : isFav ? '☆' : '?' }),
        h('h3', { text: isWrong ? '没有要练的错题' : isFav ? '还没有收藏的题' : `${title}暂时没有题` }),
        h('p', {
          text: isWrong
            ? '这个题库的错题本是空的。做完一组练习或一场模拟考试，答错的题就会自动进来。'
            : isFav
              ? '练习时点一下题面下方的「☆ 收藏」，就能把题标出来，之后在这里集中复习。'
              : '这个筛选条件下没有题目，换一种练法试试。',
        }),
        h('div', { class: 'hero-acts', style: { justifyContent: 'center' } }, [
          h('a', { class: 'btn btn-primary', href: `#/bank/${id}/practice?mode=sequential`, text: '去顺序练习' }),
          h('a', { class: 'btn', href: `#/bank/${id}`, text: '回题库' }),
        ]),
      ]),
    ]);
  }
})();
