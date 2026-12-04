/*!
 * 题库解析器（lib/parse.js）
 *
 * 这是整个项目的重心：**用户的题库千奇百怪**，不可能要求人家先改格式。
 * 所以这里不认「文件类型」，只认三件事 —— 表格、纯文本、JSON —— 三条路都往同一个
 * 题目模型上收：
 *
 *   xlsx ─┐
 *   csv  ─┼→ 表格解析（认表头别名，认不出就按内容猜）
 *   docx ─┼→ 块文本解析（认题号、题型标签、A/B/C/D 选项、答案、解析、章节、材料题干）
 *   txt  ─┘
 *   json ──→ 字段别名映射
 *
 * 输出统一是：
 *   { id?, type, stem, material?, options:[{key,text}], answer:[...], answerRaw, analyze, chapter, ... }
 *
 * 三种题型族的答案存法：
 *   选择题 / 判断题 → answer 是选项字母数组 ['A'] 或 ['A','C']
 *   填空题          → answer 是每空的标准答案 ['北京', '上海']
 *   简答 / 论述     → answer 是参考要点文本 ['……']（人工评阅，不自动判分）
 */
'use strict';

const { decodeText, looksBinary, htmlToText } = require('./xml.js');
const { readZip } = require('./zip.js');
const { readSheets } = require('./xlsx.js');
const { readDocxLines } = require('./docx.js');

/* ── 题型注册表 ─────────────────────────────────────────── */

const TYPE_LIST = [
  { key: 'single', label: '单选题', objective: true, choice: true },
  { key: 'multiple', label: '多选题', objective: true, choice: true },
  { key: 'indef', label: '不定项选择题', objective: true, choice: true },
  { key: 'judge', label: '判断题', objective: true, choice: true },
  { key: 'fill', label: '填空题', objective: true, choice: false },
  { key: 'short', label: '简答题', objective: false, choice: false },
  { key: 'essay', label: '论述题', objective: false, choice: false },
];

const TYPE_BY_KEY = new Map(TYPE_LIST.map((t) => [t.key, t]));

/** 题型别名，长的写前面：先撞上的赢 */
const TYPE_ALIASES = [
  ['multiple', ['多项选择', '多选题', '多选', '不定项选择', '不定项', '复数选择', '选项多']],
  ['single', ['单项选择', '单选题', '单选', '唯一选择', '最佳选择']],
  ['judge', ['判断正误', '正误判断', '判断题', '判断', '是非题', '是非', '对错题', '对错']],
  ['fill', ['填空题', '填空', '填充题', '填充']],
  ['essay', ['案例分析题', '案例分析', '材料分析题', '材料分析', '综合分析题', '综合题', '论述题', '论述', '分析题', '操作题', '画图题', '作文题', '作文', '翻译题', '主观题']],
  ['short', ['简答题', '简答', '问答题', '问答', '名词解释', '计算分析题', '计算题', '简述题', '简述', '讨论题', '应用题']],
];

const OPTION_LETTERS = 'ABCDEFGH';
const JUDGE_OPTIONS = [
  { key: 'A', text: '正确' },
  { key: 'B', text: '错误' },
];

const TRUE_WORDS = new Set(['对', '正确', '√', '✓', '是', 't', 'true', 'y', 'yes', '1', '正确的', '说法正确']);
const FALSE_WORDS = new Set(['错', '错误', '×', '✗', 'x', '否', 'f', 'false', 'n', 'no', '0', '不正确', '说法错误']);

function typeLabel(type) {
  return TYPE_BY_KEY.has(type) ? TYPE_BY_KEY.get(type).label : '试题';
}
function isChoiceType(type) {
  const t = TYPE_BY_KEY.get(type);
  return Boolean(t && t.choice);
}
function isObjective(type) {
  const t = TYPE_BY_KEY.get(type);
  return Boolean(t && t.objective);
}

/** 从「一、单项选择题」这类标签里认题型 */
function detectType(label) {
  const s = String(label == null ? '' : label)
    .replace(/[\s【】\[\]（）()：:·、，,._-]/g, '')
    .toLowerCase();
  if (!s) return null;
  for (const [type, aliases] of TYPE_ALIASES) {
    for (const alias of aliases) {
      if (s.includes(alias)) return type;
    }
  }
  return null;
}

/* ── 文本清洗 ───────────────────────────────────────────── */

function cleanLine(line) {
  let s = String(line == null ? '' : line);
  s = s.replace(/\u00a0/g, ' ').replace(/[\uFEFF\u200b\u200e\u200f]/g, '');
  s = s.replace(/^\s{0,3}#{1,6}\s*/, ''); // markdown 标题
  s = s.replace(/^\s{0,3}>\s?/, ''); // 引用
  s = s.replace(/\*\*/g, '').replace(/`{1,3}/g, ''); // 粗体 / 代码
  s = s.replace(/^\s*[-*+·]\s+(?=[A-Ha-h][.、．)）])/, ''); // 列表符 + 选项
  return s.trim();
}

function cleanStem(text) {
  const s = String(text == null ? '' : text)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => cleanLine(line))
    .filter((line, i, arr) => line !== '' || (i > 0 && arr[i - 1] !== ''))
    .join('\n')
    .trim();
  return s.replace(/\n{3,}/g, '\n\n');
}

/* ── 答案归一化 ─────────────────────────────────────────── */

/** 'A、C' / 'AC' / '(a)(c)' / '正确答案：B，因为…' → ['A','C'] */
function normalizeChoiceAnswer(raw) {
  let text = String(raw == null ? '' : raw).replace(/[\uFF21-\uFF28]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
  text = text.replace(/^[\s[【(（]*(?:正确|参考|标准|官方)?\s*(?:答案|答)\s*[】\]）)]?\s*[：:.、]?\s*/, '');
  const token = (text.match(/^[\s[【(（]*(?:选\s*)?([A-Ha-h](?:[\s,，、;；|/和及·.。()（）[\]【】]*[A-Ha-h])*)/) || [])[1];
  if (!token) return [];
  const keys = [];
  for (const ch of token.toUpperCase()) {
    if (OPTION_LETTERS.includes(ch) && !keys.includes(ch)) keys.push(ch);
  }
  return keys;
}

/** 判断题答案 → 'T' / 'F' / null */
function normalizeJudge(raw) {
  const s = String(raw == null ? '' : raw)
    .replace(/[\s。.、：:，,（）()【】[\]]/g, '')
    .toLowerCase();
  if (!s) return null;
  if (TRUE_WORDS.has(s)) return 'T';
  if (FALSE_WORDS.has(s)) return 'F';
  if (s.length <= 4) {
    if (/^(对|正确|是|√|✓)/.test(s)) return 'T';
    if (/^(错|不对|不正确|否|×|✗)/.test(s)) return 'F';
  }
  return null;
}

/** 判断题给的选项是不是「正确 / 错误」这类 */
function isJudgePair(options) {
  if (!Array.isArray(options) || options.length !== 2) return false;
  const a = normalizeJudge(options[0].text);
  const b = normalizeJudge(options[1].text);
  return Boolean(a && b && a !== b);
}

/** 填空题：按空拆答案（；/; 分隔，题干多空时才算） */
function splitFillAnswer(raw, blankCount) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return [];
  const parts = text.split(/\s*[;；]\s*/).map((s) => s.trim()).filter(Boolean);
  if (blankCount > 1 && parts.length === blankCount) return parts;
  return [text];
}

/** 题干里出现了几个空 */
function countBlanks(stem) {
  const re = /[（(]\s{0,8}[)）]|_{2,}|＿{2,}/g;
  const hits = String(stem || '').match(re);
  return hits ? hits.length : 0;
}

/** 题干末尾括号里写了答案：「（ A ）」「（√）」 */
function answerFromStemTail(stem) {
  const m = /[（(]\s*([A-Ha-h]{1,8}|√|×|✓|✗|对|错|正确|错误)\s*[)）]\s*[。.]?\s*$/.exec(String(stem || ''));
  if (!m) return { answer: '', stem };
  return { answer: m[1], stem: String(stem).slice(0, m.index).trim() };
}

/* ── 选项归一化 ─────────────────────────────────────────── */

/**
 * 把各种选项形态收成 [{key,text}]，并返回「旧字母 → 新字母」的映射。
 * 空选项会被丢掉，剩下的重新按 A/B/C… 编号，答案字母跟着一起搬。
 */
function normalizeOptions(input) {
  let list = [];
  if (Array.isArray(input)) {
    list = input.map((item, i) => {
      if (item == null) return null;
      if (typeof item === 'string') return { key: OPTION_LETTERS[i] || '', text: item };
      const key = String(item.key || OPTION_LETTERS[i] || '').toUpperCase();
      return { key, text: String(item.text == null ? '' : item.text) };
    });
  } else if (input && typeof input === 'object') {
    list = Object.keys(input).sort().map((key) => ({ key: String(key).toUpperCase(), text: String(input[key]) }));
  } else if (typeof input === 'string' && input.trim()) {
    list = splitInlineOptions(input);
  }

  const map = {};
  const options = [];
  for (const item of list) {
    if (!item) continue;
    const text = cleanStem(item.text);
    if (!text) continue;
    const key = OPTION_LETTERS[options.length];
    map[String(item.key || '').toUpperCase()] = key;
    options.push({ key, text });
  }
  return { options, map };
}

/** 'A.甲 B.乙 C.丙' → [{key:'A',text:'甲'}, …] */
function splitInlineOptions(text) {
  const s = String(text || '').replace(/\r?\n/g, ' ');
  const re = /(?:^|[\s，,；;、|/])[（(]?([A-Ha-h])[)）.、．:：]\s*/g;
  const marks = [];
  let m;
  while ((m = re.exec(s)) !== null) {
    marks.push({ key: m[1].toUpperCase(), from: m.index + m[0].length, at: m.index });
  }
  if (!marks.length) return [];
  const out = [];
  for (let i = 0; i < marks.length; i += 1) {
    const to = i + 1 < marks.length ? marks[i + 1].at : s.length;
    const body = s.slice(marks[i].from, to).replace(/[\s，,；;、]+$/, '').trim();
    if (body) out.push({ key: marks[i].key, text: body });
  }
  return out;
}

/* ── 单题组装 ───────────────────────────────────────────── */

/**
 * @param {object} raw {type, stem, material, options, answer, analyze, chapter, difficulty, score, from, typeLabel}
 * @param {object} [opts] {line: number}
 * @returns {{question?: object, error?: string, warn?: string}}
 */
function makeQuestion(raw, opts = {}) {
  const where = opts.line ? `第 ${opts.line} 行` : (raw.from ? `第 ${raw.from} 题` : '某题');
  let stem = cleanStem(raw.stem);
  if (!stem) return { error: `${where}：没有题干` };

  let type = raw.type && TYPE_BY_KEY.has(raw.type) ? raw.type : null;
  if (!type) {
    // 题干里带「（单选题）」这种标签
    const tag = /[（(【\[]\s*((?:单选|多选|判断|填空|简答|论述|不定项|多项选择|单项选择)[^)）】\]]{0,4})\s*[)）】\]]/.exec(stem);
    if (tag) {
      const t = detectType(tag[1]);
      if (t) {
        type = t;
        stem = (stem.slice(0, tag.index) + stem.slice(tag.index + tag[0].length)).trim();
      }
    }
  }

  let { options, map } = normalizeOptions(raw.options);
  let answerRaw = Array.isArray(raw.answer) ? raw.answer.join('；') : String(raw.answer == null ? '' : raw.answer);
  answerRaw = answerRaw.replace(/\r\n?/g, '\n').trim();

  // 题干尾巴里的答案（「（ A ）」）—— 没给答案时才用
  if (!answerRaw) {
    const tail = answerFromStemTail(stem);
    if (tail.answer) {
      answerRaw = tail.answer;
      stem = tail.stem;
    }
  }

  // 题型标签和实际内容打架时以内容为准：分节标题写错（或者上一节标题一直生效到下一节）太常见了
  if (type && !isChoiceType(type) && options.length >= 2 && normalizeChoiceAnswer(answerRaw).length) {
    const keys = normalizeChoiceAnswer(answerRaw);
    type = isJudgePair(options) ? 'judge' : keys.length > 1 ? 'multiple' : 'single';
  }

  // 推断题型
  if (!type) {
    if (isJudgePair(options)) type = 'judge';
    else if (!options.length) type = 'fill';
    else if (normalizeChoiceAnswer(answerRaw).length > 1) type = 'multiple';
    else type = 'single';
  }

  // 判断题统一成「正确 / 错误」两个选项
  if (type === 'judge' && !isJudgePair(options)) {
    const judge = normalizeJudge(answerRaw);
    if (options.length && !judge) {
      // 选项不是「正确/错误」，答案也不是对错 —— 说明判错了，退回单选
      type = 'single';
    } else if (!options.length) {
      options = JUDGE_OPTIONS.slice();
      map = { A: 'A', B: 'B' };
    }
  }

  const question = {
    type,
    typeLabel: raw.typeLabel || typeLabel(type),
    stem,
    material: cleanStem(raw.material || '') || undefined,
    options: options.length ? options : undefined,
    answer: [],
    answerRaw,
    analyze: cleanStem(raw.analyze || '') || undefined,
    chapter: String(raw.chapter == null ? '' : raw.chapter).trim() || undefined,
    difficulty: Number(raw.difficulty) > 0 ? Math.min(5, Number(raw.difficulty)) : undefined,
    score: Number(raw.score) > 0 ? Number(raw.score) : undefined,
    from: raw.from == null ? undefined : String(raw.from),
  };

  if (isChoiceType(type)) {
    if (!question.options || !question.options.length) {
      return { error: `${where}：选择题没有解析出选项` };
    }
    if (type === 'judge') {
      // 判断题的答案常常写成「对 / √ / 正确」，按选项文字对回字母
      const judge = normalizeJudge(answerRaw);
      const hit = judge ? question.options.find((o) => normalizeJudge(o.text) === judge) : null;
      if (hit) question.answer = [hit.key];
      else {
        const keys = normalizeChoiceAnswer(answerRaw);
        question.answer = keys.map((k) => map[k] || k).filter((k) => question.options.some((o) => o.key === k));
      }
    } else {
      const keys = normalizeChoiceAnswer(answerRaw);
      question.answer = keys.map((k) => map[k] || k).filter((k) => question.options.some((o) => o.key === k));
    }
    if (!question.answer.length) {
      return { error: `${where}：答案认不出来（"${answerRaw.slice(0, 20) || '空'}"）` };
    }
    if (type === 'single' && question.answer.length > 1) question.type = 'multiple';
  } else if (type === 'fill') {
    const blanks = countBlanks(stem) || 1;
    const texts = splitFillAnswer(answerRaw, blanks);
    if (!texts.length) return { error: `${where}：填空题没有答案` };
    question.answer = texts;
    question.blanks = Math.max(blanks, texts.length);
  } else {
    // 简答 / 论述：人工评阅，允许没有参考答案
    question.answer = answerRaw ? [answerRaw] : [];
    if (!question.answer.length) return { warn: `${where}：主观题没有参考答案，已保留（需人工评阅）`, question };
  }

  return { question };
}

/* ── 表格 → 题目 ────────────────────────────────────────── */

const HEADER_ALIASES = {
  type: ['题型', '题目类型', '试题类型', '类型', '题型分类', 'type'],
  stem: ['题目', '题干', '试题', '问题', '题目内容', '试题内容', '题目名称', '内容', 'question', 'stem', 'title'],
  answer: ['正确答案', '参考答案', '标准答案', '答案选项', '答案', '正确选项', 'answer', '结果'],
  analyze: ['答案解析', '试题解析', '答案分析', '解析内容', '考点解析', '解析', '分析', 'analysis', 'explain', '解释', '说明'],
  chapter: ['所属章节', '章节', '知识点', '分类', '类别', '科目', '目录', '部分', 'chapter', 'section'],
  difficulty: ['难易程度', '难度等级', '难度系数', '难度', 'difficulty'],
  score: ['分值', '分数', 'score', '每题分数'],
  from: ['编号', '序号', '题号', 'no', 'id', 'number'],
};

const OPTION_HEADER_RE = /^(?:选项|选择项|备选项)?\s*([A-Ha-h])(?:\s*(?:选项|的内容|选项内容))?$/;

function normHeader(text) {
  return String(text == null ? '' : text)
    .replace(/[\s\u3000/\\()（）【】[\]:：*]/g, '')
    .toLowerCase();
}

/** 在一张二维表里找到表头行，并把列名映射到字段 */
function findHeader(rows) {
  let best = null;
  const limit = Math.min(rows.length, 10);
  for (let r = 0; r < limit; r += 1) {
    const row = rows[r] || [];
    const map = { options: {} };
    let hits = 0;
    row.forEach((cell, c) => {
      const key = normHeader(cell);
      if (!key) return;
      const optMatch = OPTION_HEADER_RE.exec(key);
      if (optMatch) {
        map.options[optMatch[1].toUpperCase()] = c;
        hits += 1;
        return;
      }
      for (const field of Object.keys(HEADER_ALIASES)) {
        if (map[field] !== undefined) continue;
        if (HEADER_ALIASES[field].some((alias) => key === alias || key.includes(alias))) {
          map[field] = c;
          hits += 1;
          return;
        }
      }
      if (map.combinedOptions === undefined && /选项|选择项|备选项|候选答案/.test(key)) {
        map.combinedOptions = c;
        hits += 1;
      }
    });
    const usable = map.stem !== undefined || map.answer !== undefined;
    if (usable && hits >= 2 && (!best || hits > best.hits)) best = { rowIndex: r, map, hits };
  }
  return best;
}

/**
 * 表格（xlsx / csv / tsv 都走这里）→ 题目数组
 * @param {string[][]} rows
 * @param {object} [opts] {sheetName}
 */
function questionsFromTable(rows, opts = {}) {
  const questions = [];
  const warnings = [];
  const header = findHeader(rows);
  const defaultChapter = opts.sheetName && !/^sheet\d*$/i.test(opts.sheetName) ? opts.sheetName : '';

  if (!header) {
    // 认不出表头：整表没有结构，把每行当成一段块文本再解（常见于「一列一题」的导出）
    for (let r = 0; r < rows.length; r += 1) {
      const text = (rows[r] || []).filter(Boolean).join('\n');
      if (!text.trim()) continue;
      const sub = parseBlockText(text);
      questions.push(...sub.questions);
      warnings.push(...sub.warnings.map((w) => ({ ...w, line: `第 ${r + 1} 行 / ${w.line}` })));
    }
    if (!questions.length) warnings.push({ line: '表格', message: '这张表里没有认出「题目 / 答案」这类列，也没能按文本解析出题目' });
    return { questions, warnings, headerRow: -1 };
  }

  const { map, rowIndex } = header;
  const optionCols = Object.keys(map.options).sort();
  let sectionType = null;
  let sectionChapter = defaultChapter;

  for (let r = rowIndex + 1; r < rows.length; r += 1) {
    const row = rows[r] || [];
    const get = (field) => (map[field] === undefined ? '' : String(row[map[field]] == null ? '' : row[map[field]]).trim());
    const lineNo = r + 1;
    if (!row.some((cell) => String(cell || '').trim())) continue;

    const stemCell = get('stem');
    const answerCell = get('answer');
    const typeCell = get('type');

    // 章节 / 题型小标题行（整行只有一节标题）
    if (!stemCell && !answerCell) {
      const joined = row.filter(Boolean).join(' ').trim();
      if (joined) {
        const t = detectType(joined);
        if (t) sectionType = t;
        if (map.chapter !== undefined && get('chapter')) sectionChapter = get('chapter');
        else if (/^第.+[章节篇部]/.test(joined)) sectionChapter = joined;
      }
      continue;
    }

    if (typeCell) sectionType = detectType(typeCell) || sectionType;
    const chapterCell = get('chapter');

    const raw = {
      type: detectType(typeCell) || null,
      stem: stemCell,
      answer: answerCell,
      analyze: get('analyze'),
      chapter: chapterCell || sectionChapter,
      difficulty: get('difficulty'),
      score: get('score'),
      from: get('from'),
      material: undefined,
      options: [],
    };

    // 选项：优先用 A/B/C/D 独立列，其次用「选项」合并列
    if (optionCols.length >= 2) {
      raw.options = optionCols.map((letter) => ({ key: letter, text: String(row[map.options[letter]] == null ? '' : row[map.options[letter]]) }));
    } else if (map.combinedOptions !== undefined) {
      raw.options = splitInlineOptions(String(row[map.combinedOptions] || '').replace(/\r?\n/g, ' '));
    }

    // 题干里自带选项 / 答案（很多题库把整题塞在一个单元格里）
    if (!raw.options.length) {
      const cell = [stemCell, map.combinedOptions !== undefined ? String(row[map.combinedOptions] || '') : '']
        .filter(Boolean)
        .join('\n');
      if (/[A-Ha-h][.、．)）]/.test(cell.replace(/\n/g, ' ')) || /\n/.test(cell)) {
        const block = parseBlockText(`1. ${cell}${answerCell ? `\n答案：${answerCell}` : ''}${raw.analyze ? `\n解析：${raw.analyze}` : ''}`);
        if (block.questions.length) {
          const q = block.questions[0];
          if (chapterCell || sectionChapter) q.chapter = chapterCell || sectionChapter;
          if (raw.from) q.from = raw.from;
          questions.push(q);
          continue;
        }
      }
    }

    if (!raw.type) raw.type = sectionType;
    const built = makeQuestion(raw, { line: lineNo });
    if (built.question) questions.push(built.question);
    else if (built.error) warnings.push({ line: lineNo, message: built.error });
    else if (built.warn) {
      warnings.push({ line: lineNo, message: built.warn });
      if (built.question) questions.push(built.question);
    }
  }

  return { questions, warnings, headerRow: rowIndex };
}

/* ── 块文本 → 题目 ──────────────────────────────────────── */

const RE_OPTION = /^[（(]?\s*([A-Ha-h])\s*[)）.、．:：,，]\s*([\s\S]*)$/;
const RE_OPTION_SPACED = /^([A-Ha-h])\s{2,}([\s\S]*)$/;
const RE_QSTART_DIGIT = /^\s*(?:第\s*)?(\d{1,4})\s*(?:题)?\s*(?:[.、．,，)）:：]|\s{2,})\s*([\s\S]*)$/;
const RE_QSTART_PAREN = /^\s*[（(]\s*(\d{1,4})\s*[)）]\s*([\s\S]*)$/;
const RE_SECTION_CHAPTER = /^第\s*[一二三四五六七八九十百千零\d]+\s*[章节篇部]/;
const RE_SECTION_CN = /^[（(]?\s*[一二三四五六七八九十]{1,3}\s*[、.．)）]\s*([\s\S]*)$/;
const RE_MATERIAL = /^(?:材料|背景资料|背景材料|资料|情景|案例|阅读以下|阅读下列|根据下列|根据以下)/;

/** 「【答案】」『答案：』『正确答案:』『解析：』这类标签行 */
function readLabel(line) {
  const s = String(line || '').trim();

  let m = /^[【\[]\s*([^】\]]{1,12})\s*[】\]]\s*[：:.、]?\s*([\s\S]*)$/.exec(s);
  if (m) {
    const kind = labelKind(m[1]);
    if (kind) return { kind, value: m[2] };
  }

  m = /^((?:正确|参考|标准|官方|本题)?\s*(?:答案|解析|分析|解答|详解|点睛|评析)[^：:]{0,6}?)\s*[：:]\s*([\s\S]*)$/.exec(s);
  if (m) {
    const kind = labelKind(m[1]);
    if (kind) return { kind, value: m[2] };
  }

  // 「答案 A」「答:A」这种弱标签
  m = /^(?:正确|参考|标准)?答案\s*[.、]?\s+([A-Ha-h√×✓✗对错正误]{1,8})\s*$/.exec(s);
  if (m) return { kind: 'answer', value: m[1] };
  m = /^答\s*[：:]\s*([\s\S]+)$/.exec(s);
  if (m) return { kind: 'answer', value: m[1] };

  return null;
}

function labelKind(label) {
  const s = String(label || '').replace(/\s/g, '');
  if (/解析|分析|详解|解答|点睛|评析/.test(s)) return 'analyze';
  if (/答案/.test(s)) return 'answer';
  return null;
}

/** 一行里「答案」和「解析」挤在一起：'C，解析：xxx' */
function splitInlineAnalyze(value) {
  const s = String(value == null ? '' : value);
  const m = /[，,；;：:]?\s*(?:答案)?\s*(?:解析|分析|详解|解答|点睛|评析)\s*[：:]\s*([\s\S]*)$/.exec(s);
  if (!m) return { answer: s, analyze: '' };
  return { answer: s.slice(0, m.index).replace(/[，,；;：:]\s*$/, '').trim(), analyze: m[1].trim() };
}

function looksNoise(line) {
  const s = String(line || '').trim();
  if (!s) return true;
  if (/^[-=_*·—\s]{3,}$/.test(s)) return true;
  if (/^第\s*\d+\s*页(?:\s*[，,]?\s*共\s*\d+\s*页)?$/.test(s)) return true;
  if (/^共\s*\d+\s*题/.test(s) && s.length < 20) return true;
  return false;
}

/**
 * 块文本 → 题目。识别顺序刻意写死，因为题库排版顺序基本一致：
 *   题型标签 → 答案/解析标签 → 题号 → 选项 → 章节标题 → 材料 → 正文续行
 * @param {string} text
 */
function parseBlockText(text) {
  const questions = [];
  const warnings = [];
  const rawLines = String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n');

  let pending = null;
  let sectionType = null;
  let sectionChapter = '';
  let material = '';

  const flush = () => {
    if (!pending) return;
    const draft = pending;
    pending = null;
    const built = makeQuestion(
      {
        type: draft.typeHint || sectionType || null,
        stem: draft.stem.join('\n'),
        material: draft.material,
        options: draft.options,
        answer: draft.answer.join('\n'),
        analyze: draft.analyze.join('\n'),
        chapter: draft.chapter,
        from: draft.num,
      },
      { line: draft.line },
    );
    if (built.question) questions.push(built.question);
    if (built.error) warnings.push({ line: draft.line, message: built.error });
    else if (built.warn) warnings.push({ line: draft.line, message: built.warn });
  };

  for (let i = 0; i < rawLines.length; i += 1) {
    const lineNo = i + 1;
    const line = cleanLine(rawLines[i]);
    if (looksNoise(line)) continue;

    /* 1) 独立题型标签行：【单选题】 / 多选题： */
    const tagOnly = /^[【\[]?\s*([^】\]：:]{1,10})\s*[】\]]?\s*[：:]?\s*$/.exec(line);
    if (tagOnly) {
      const t = detectType(tagOnly[1]);
      if (t && !RE_QSTART_DIGIT.test(line)) {
        flush();
        sectionType = t;
        continue;
      }
    }

    /* 2) 答案 / 解析标签 */
    const label = readLabel(line);
    if (label && pending) {
      if (label.kind === 'analyze') {
        pending.phase = 'analyze';
        if (label.value) pending.analyze.push(label.value);
      } else {
        const split = splitInlineAnalyze(label.value);
        pending.phase = 'answer';
        if (split.answer) pending.answer.push(split.answer);
        if (split.analyze) {
          pending.phase = 'analyze';
          pending.analyze.push(split.analyze);
        }
      }
      continue;
    }
    if (label && !pending) {
      // 没有题目就出现的「答案：」直接丢掉（多半是上一题被截断了）
      continue;
    }

    /* 3) 章节 / 题型分节标题 */
    const cnNum = RE_SECTION_CN.exec(line);
    if (RE_SECTION_CHAPTER.test(line) || cnNum) {
      const trailing = cnNum ? cnNum[1] : line;
      const t = detectType(trailing);
      const isChapterHeading = RE_SECTION_CHAPTER.test(line)
        || (!t && trailing.replace(/[（(]共\s*\d+\s*题[^)）]*[)）]?/g, '').trim().length <= 30 && !/[？?。]$/.test(trailing));
      if (t || isChapterHeading || /共\s*\d+\s*题|每题\s*\d+(?:\.\d+)?\s*分/.test(trailing)) {
        flush();
        material = '';
        if (t) sectionType = t;
        const chapterText = (cnNum ? trailing : line).replace(/[（(]共\s*[^)）]*[)）]?/g, '').trim();
        if (isChapterHeading && chapterText && !detectType(chapterText)) sectionChapter = chapterText;
        continue;
      }
    }

    /* 4) 题号开头 → 新题 */
    const digit = RE_QSTART_DIGIT.exec(line);
    const paren = digit ? null : RE_QSTART_PAREN.exec(line);
    const start = digit || paren;
    if (start) {
      const body = (start[2] || '').trim();
      // 「2020年…」「1.5 分」这类别当题号
      const num = Number(start[1]);
      const plausible = num > 0 && num <= 5000;
      if (plausible && (body.length > 0 || num <= 400)) {
        flush();
        let rest = body;
        let typeHint = null;
        const inlineTag = /^[【\[]?\s*([^】\]：:]{1,10}?题)\s*[】\]]?\s*[：:.]?\s*/.exec(rest);
        if (inlineTag) {
          const t = detectType(inlineTag[1]);
          if (t) {
            typeHint = t;
            rest = rest.slice(inlineTag[0].length);
          }
        }
        pending = {
          num,
          line: lineNo,
          typeHint,
          stem: rest ? [rest] : [],
          options: [],
          answer: [],
          analyze: [],
          chapter: sectionChapter || undefined,
          material: material || undefined,
          phase: 'stem',
        };
        continue;
      }
    }

    /* 5) 选项（一行里可能挤了多个选项） */
    const opt = RE_OPTION.exec(line) || RE_OPTION_SPACED.exec(line);
    if (opt && pending) {
      const letter = opt[1].toUpperCase();
      const idx = OPTION_LETTERS.indexOf(letter);
      if (idx >= 0 && idx >= pending.options.length) {
        let pieces = splitInlineOptions(`${letter}. ${opt[2]}`);
        if (!pieces.length) pieces = [{ key: letter, text: opt[2] }];
        const last = pieces[pieces.length - 1];
        const tail = /[；;，,]?\s*(?:正确答案|参考答案|答案)\s*[：:]\s*([A-Ha-h]{1,8}|√|×|对|错|正确|错误)\s*$/.exec(last.text || '');
        if (tail) {
          const cleaned = last.text.slice(0, tail.index).trim();
          if (cleaned) last.text = cleaned;
          else pieces.pop();
          pending.answer.push(tail[1]);
          pending.phase = 'answer';
        }
        pieces.forEach((piece, k) => {
          const key = OPTION_LETTERS[idx + k];
          if (key && String(piece.text || '').trim()) pending.options.push({ key, text: String(piece.text).trim() });
        });
        if (pending.phase !== 'answer') pending.phase = 'options';
        continue;
      }
    }

    /* 6) 材料 / 情景 */
    if (RE_MATERIAL.test(line) || (!pending && line.length >= 30 && /[。：:？?！!]$/.test(line))) {
      flush();
      material = material ? `${material}\n${line}` : line;
      continue;
    }

    /* 7) 正文续行 */
    if (pending) {
      if (pending.phase === 'answer') pending.answer.push(line);
      else if (pending.phase === 'analyze') pending.analyze.push(line);
      else if (pending.options.length) {
        const last = pending.options[pending.options.length - 1];
        last.text = `${last.text}\n${line}`.trim();
      } else pending.stem.push(line);
      continue;
    }

    // 还没开始出题：可能是题库标题 / 说明，丢掉但记一笔
    if (!material && line.length >= 12 && /[。：:？?！!]$/.test(line)) material = line;
  }
  flush();

  return { questions, warnings };
}

/* ── JSON → 题目 ────────────────────────────────────────── */

const JSON_FIELDS = {
  type: ['type', '题型', '题目类型', 'questionType', 'category'],
  stem: ['stem', 'question', 'title', 'content', '题目', '题干', '试题', 'name', 'subject'],
  options: ['options', 'option', 'choices', '选项', 'answers', 'items'],
  answer: ['answer', 'answers', 'correct', 'correctAnswer', 'rightAnswer', '答案', '正确答案', 'key'],
  analyze: ['analyze', 'analysis', 'explain', 'explanation', '解析', '答案解析', 'remark'],
  chapter: ['chapter', 'category', '章节', '知识点', 'section', 'group'],
  difficulty: ['difficulty', '难度', 'level'],
  score: ['score', '分值', 'points'],
  material: ['material', 'materialStem', 'parent', '材料', '背景'],
};

function pickField(obj, field) {
  for (const name of JSON_FIELDS[field]) {
    if (obj && Object.prototype.hasOwnProperty.call(obj, name) && obj[name] != null && obj[name] !== '') return obj[name];
  }
  // 大小写不敏感兜底
  if (obj && typeof obj === 'object') {
    const lower = new Map(Object.keys(obj).map((k) => [k.toLowerCase(), k]));
    for (const name of JSON_FIELDS[field]) {
      const real = lower.get(name.toLowerCase());
      if (real && obj[real] != null && obj[real] !== '') return obj[real];
    }
  }
  return undefined;
}

function questionsFromJson(data) {
  const questions = [];
  const warnings = [];
  let list = data;
  if (list && !Array.isArray(list)) {
    list = data.questions || data.list || data.data || data.items || data.rows || data.result;
    if (list && !Array.isArray(list) && Array.isArray(list.list)) list = list.list;
  }
  if (!Array.isArray(list)) {
    return { questions, warnings: [{ line: 'JSON', message: 'JSON 里没找到题目数组（预期是 [{...}] 或 { questions: [...] }）' }] };
  }

  list.forEach((item, i) => {
    if (!item || typeof item !== 'object') return;
    const rawOptions = pickField(item, 'options');
    let options = [];
    if (Array.isArray(rawOptions)) {
      options = rawOptions.map((o, k) => {
        if (typeof o === 'string') return { key: OPTION_LETTERS[k], text: o };
        const key = pickField(o, 'type') || o.key || o.name || o.label || OPTION_LETTERS[k];
        const text = pickField(o, 'stem') || o.text || o.value || o.content || '';
        return { key: String(key).toUpperCase().slice(0, 1), text: String(text) };
      });
    } else if (rawOptions && typeof rawOptions === 'object') {
      options = Object.keys(rawOptions).map((k) => ({ key: k.toUpperCase(), text: String(rawOptions[k]) }));
    } else {
      // A / B / C / D 平铺字段
      for (const letter of OPTION_LETTERS) {
        const value = item[letter] || item[letter.toLowerCase()] || item[`选项${letter}`];
        if (value != null && value !== '') options.push({ key: letter, text: String(value) });
      }
    }

    const built = makeQuestion(
      {
        type: detectType(pickField(item, 'type')) || null,
        typeLabel: pickField(item, 'type') ? String(pickField(item, 'type')) : undefined,
        stem: pickField(item, 'stem'),
        material: pickField(item, 'material'),
        options,
        answer: pickField(item, 'answer'),
        analyze: pickField(item, 'analyze'),
        chapter: pickField(item, 'chapter'),
        difficulty: pickField(item, 'difficulty'),
        score: pickField(item, 'score'),
        from: i + 1,
      },
      { line: i + 1 },
    );
    if (built.question) questions.push(built.question);
    if (built.error) warnings.push({ line: i + 1, message: built.error });
    else if (built.warn) warnings.push({ line: i + 1, message: built.warn });
  });

  return { questions, warnings };
}

/* ── 分隔符表格 ─────────────────────────────────────────── */

/**
 * 按分隔符切记录。必须一次扫完整个文本（而不是先按行切）：
 * Excel 导出的 csv 里，一个单元格内的换行是带引号的，按行切会把一道题劈成好几行。
 */
function splitRecords(text, delim) {
  const src = String(text || '');
  const rows = [];
  let row = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else quoted = false;
      } else cur += ch;
    } else if (ch === '"' && cur.trim() === '') {
      quoted = true;
    } else if (ch === delim) {
      row.push(cur);
      cur = '';
    } else if (ch === '\n') {
      row.push(cur);
      rows.push(row);
      row = [];
      cur = '';
    } else if (ch !== '\r') {
      cur += ch;
    }
  }
  row.push(cur);
  rows.push(row);
  return rows.map((cells) => cells.map((cell) => cell.trim())).filter((cells) => cells.some((cell) => cell !== ''));
}

function splitDelimitedLine(line, delim) {
  const rows = splitRecords(String(line || '').replace(/\n/g, ' '), delim);
  return rows.length ? rows[0] : [''];
}

function isHeaderCell(cell) {
  const key = normHeader(cell);
  if (!key) return false;
  if (OPTION_HEADER_RE.test(key)) return true;
  for (const field of Object.keys(HEADER_ALIASES)) {
    if (HEADER_ALIASES[field].some((alias) => key === alias || key.includes(alias))) return true;
  }
  return /选项|选择项|备选项/.test(key);
}

/**
 * 猜分隔符并切表。
 * 判据不只是「分隔符出现得多」，还要看切出来的表方不方、第一行像不像表头 ——
 * 否则「1. 甲, 乙」这种带逗号的块文本会被误判成两列表格。
 */
function parseDelimited(text) {
  const source = String(text || '');
  let best = null;
  for (const delim of ['\t', ',', ';', '|', '，']) {
    if (!source.includes(delim)) continue;
    const rows = splitRecords(source, delim);
    if (rows.length < 2) continue;

    const widths = rows.map((r) => r.length);
    const counts = new Map();
    for (const w of widths) counts.set(w, (counts.get(w) || 0) + 1);
    let mode = 0;
    let modeCount = 0;
    for (const [w, c] of counts) {
      if (c > modeCount || (c === modeCount && w > mode)) {
        mode = w;
        modeCount = c;
      }
    }
    if (mode < 2) continue;

    const consistent = modeCount / widths.length;
    const headerish = rows[0].some(isHeaderCell);
    const numbered = rows.filter((r) => /^\s*\d{1,4}\s*[.、．,，)）:：]/.test(r[0] || '')).length / rows.length;
    if (!headerish && numbered > 0.5) continue;
    if (delim === '，' && (mode < 3 || consistent < 0.95)) continue;
    if (!headerish && consistent < 0.9) continue;

    const score = mode * consistent + (delim === '\t' ? 0.5 : 0) + (rows.length > 2 ? 0.1 : 0);
    if (!best || score > best.score) best = { delim, rows, score };
  }
  return best;
}

function detectDelimiter(text) {
  const parsed = parseDelimited(text);
  return parsed ? parsed.delim : null;
}

/* ── 入口 ───────────────────────────────────────────────── */

function suggestBankName(filename) {
  let base = String(filename || '').split(/[\\/]/).pop() || '';
  base = base.replace(/\.[a-z0-9]{1,6}$/i, '');
  base = base.replace(/^\d{4}[-_.年]?\d{1,2}[-_.月]?\d{1,2}日?[-_.\s]*/, '');
  base = base.replace(/[_]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  return base.slice(0, 60) || '未命名题库';
}

function summarize(questions) {
  const byType = {};
  const chapters = new Map();
  for (const q of questions) {
    byType[q.type] = (byType[q.type] || 0) + 1;
    const name = q.chapter || '未分章节';
    chapters.set(name, (chapters.get(name) || 0) + 1);
  }
  return {
    total: questions.length,
    byType,
    chapters: [...chapters.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count),
    hasChapters: [...chapters.keys()].some((name) => name !== '未分章节'),
    types: TYPE_LIST.filter((t) => byType[t.key]).map((t) => ({ ...t, count: byType[t.key] })),
  };
}

/** 纯文本入口：HTML / JSON / 分隔表格 / 块文本 依次尝试 */
function parseText(text, opts = {}) {
  const source = String(text || '').replace(/^\uFEFF/, '');
  const head = source.trim();
  if (!head) return { format: 'text', questions: [], warnings: [{ line: '-', message: '内容为空' }] };

  // 从网页复制过来的带标签文本
  let plain = source;
  if (/<\/?(?:p|div|br|table|tr|td|li|span)\b/i.test(plain)) {
    plain = htmlToText(plain);
  }

  // JSON
  if (/^[[{]/.test(plain.trim())) {
    try {
      const data = JSON.parse(plain);
      const parsed = questionsFromJson(data);
      return { format: 'json', questions: parsed.questions, warnings: parsed.warnings };
    } catch {
      /* 不是 JSON，往下走 */
    }
  }

  // 定界表格
  const table = parseDelimited(plain);
  if (table) {
    const parsed = questionsFromTable(table.rows, opts);
    if (parsed.questions.length) return { format: table.delim === '\t' ? 'tsv' : 'csv', questions: parsed.questions, warnings: parsed.warnings };
  }

  // 块文本
  const block = parseBlockText(plain);
  // 块文本一条都没解析出来、但看起来有制表符 → 再用表格方式兜一次
  if (!block.questions.length && /[\t,]/.test(plain)) {
    const retry = parseDelimited(plain);
    if (retry) {
      const parsed = questionsFromTable(retry.rows, opts);
      if (parsed.questions.length) {
        return {
          format: retry.delim === '\t' ? 'tsv' : 'csv',
          questions: parsed.questions,
          warnings: [...block.warnings, ...parsed.warnings],
        };
      }
    }
  }
  return { format: 'text', questions: block.questions, warnings: block.warnings };
}

const LEGACY_HINTS = {
  xls: '这是老版 Excel（.xls）的二进制格式，读不了。用 Excel / WPS 打开后「另存为 .xlsx」再上传即可。',
  doc: '这是老版 Word（.doc）的二进制格式，读不了。两招任选：① 另存为 .docx 再上传；② 直接全选复制正文，贴到「粘贴文本」里导入。',
  wps: 'WPS 专有格式读不了。用 WPS 打开后「另存为 .xlsx / .docx」，或直接复制正文粘贴导入。',
  pdf: 'PDF 读不了。可以复制正文贴到「粘贴文本」导入，或把题库另存为 .xlsx / .docx。',
  et: 'WPS 表格（.et）读不了，另存为 .xlsx 后再上传。',
  ppt: 'PPT 里没有题库结构，建议导出成 Word 或粘贴文本导入。',
  pptx: 'PPT 里没有题库结构，建议导出成 Word 或粘贴文本导入。',
  rar: '压缩包请先解压，再上传里面的 xlsx / docx / csv 文件。',
  '7z': '压缩包请先解压，再上传里面的 xlsx / docx / csv 文件。',
};

/**
 * 文件入口
 * @param {{filename?: string, buffer?: Buffer}} input
 */
function parseBuffer(input = {}) {
  const filename = String(input.filename || '');
  const buffer = Buffer.isBuffer(input.buffer) ? input.buffer : Buffer.from(input.buffer || []);
  const ext = (filename.match(/\.([a-z0-9]{1,6})$/i) || [])[1] ? (filename.match(/\.([a-z0-9]{1,6})$/i) || [])[1].toLowerCase() : '';
  const suggestedName = suggestBankName(filename);

  if (!buffer.length) throw new Error('文件是空的');

  const isZip = buffer.length > 4 && buffer.readUInt32LE(0) === 0x04034b50;
  if (isZip) {
    let zip;
    try {
      zip = readZip(buffer);
    } catch (err) {
      throw new Error(`压缩包解析失败：${err.message}`);
    }
    if (zip.has('xl/workbook.xml')) {
      const sheets = readSheets(buffer);
      const questions = [];
      const warnings = [];
      for (const sheet of sheets) {
        if (!sheet.rows.length) continue;
        const parsed = questionsFromTable(sheet.rows, { sheetName: sheet.name });
        questions.push(...parsed.questions);
        warnings.push(...parsed.warnings.map((w) => ({ ...w, line: `${sheet.name} ${w.line}` })));
      }
      return { format: 'xlsx', suggestedName, sheets: sheets.map((s) => s.name), questions, warnings };
    }
    if (zip.has('word/document.xml')) {
      const lines = readDocxLines(buffer);
      const parsed = parseBlockText(lines.join('\n'));
      if (!parsed.questions.length) {
        // Word 表格里的题库：按制表符表格再试一次
        const retry = parseDelimited(lines.join('\n'));
        if (retry) {
          const fromTable = questionsFromTable(retry.rows, {});
          if (fromTable.questions.length) {
            return { format: 'docx', suggestedName, questions: fromTable.questions, warnings: [...parsed.warnings, ...fromTable.warnings] };
          }
        }
      }
      return { format: 'docx', suggestedName, questions: parsed.questions, warnings: parsed.warnings };
    }
    throw new Error('这个压缩包里没有 Excel 工作表，也没有 Word 正文。也许你传的是 .zip？先解压再上传里面的文件。');
  }

  if (buffer.length > 4 && buffer.readUInt32LE(0) === 0xe011cfd0) {
    throw new Error(LEGACY_HINTS[ext] || LEGACY_HINTS.doc);
  }
  if (buffer.subarray(0, 4).toString('latin1') === '%PDF') {
    throw new Error(LEGACY_HINTS.pdf);
  }
  if (LEGACY_HINTS[ext]) throw new Error(LEGACY_HINTS[ext]);
  if (looksBinary(buffer)) {
    throw new Error('这个文件不是文本格式，读不了。支持：.xlsx / .docx / .csv / .txt / .json / .md。');
  }

  const text = decodeText(buffer);
  const parsed = parseText(text, { filename });
  return { format: parsed.format, suggestedName, questions: parsed.questions, warnings: parsed.warnings };
}

module.exports = {
  TYPE_LIST,
  TYPE_BY_KEY,
  typeLabel,
  isChoiceType,
  isObjective,
  detectType,
  normalizeChoiceAnswer,
  normalizeJudge,
  normalizeOptions,
  splitInlineOptions,
  makeQuestion,
  questionsFromTable,
  questionsFromJson,
  parseBlockText,
  parseDelimited,
  detectDelimiter,
  splitDelimitedLine,
  splitRecords,
  parseText,
  parseBuffer,
  summarize,
  suggestBankName,
  countBlanks,
  cleanStem,
  LEGACY_HINTS,
};
