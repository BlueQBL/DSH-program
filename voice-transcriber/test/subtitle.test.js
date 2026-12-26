'use strict';

/**
 * 字幕生成（lib/subtitle.js）。
 *
 * 这个文件里全部是纯函数，不碰网络也不碰磁盘 —— 所以能一条条钉死。
 * 重点钉三件真实会翻车的事：
 *   ① 上游的 segments 会互相压（上一段的 end 比下一段的 start 大），必须修掉
 *   ② 一个 segment 可能是 60 个字 / 15 秒，那不是字幕，得切开并按字数分时间
 *   ③ 没有 segments 时要如实标成「估的」，不能假装那是真时间轴
 */

const { eq, ok, not, has, group, report } = require('./harness.js');
const Subtitle = require('../lib/subtitle.js');

(async () => {
  await group('时间格式：SRT 用逗号，VTT 用点', async () => {
    eq(Subtitle.srtTime(0), '00:00:00,000', '0 秒');
    eq(Subtitle.srtTime(2.88), '00:00:02,880', '2.88 秒');
    eq(Subtitle.srtTime(59.999), '00:00:59,999', '59.999 秒');
    eq(Subtitle.srtTime(61.5), '00:01:01,500', '61.5 秒进位');
    eq(Subtitle.srtTime(3725.25), '01:02:05,250', '超过一小时');
    eq(Subtitle.vttTime(2.88), '00:00:02.880', 'VTT 是点');
    eq(Subtitle.srtTime(-5), '00:00:00,000', '负数夹到 0');
    eq(Subtitle.srtTime(NaN), '00:00:00,000', 'NaN 当 0');
  });

  await group('中文按两个宽度算（不然一行 42 个汉字会糊出屏幕）', async () => {
    eq(Subtitle.visualLength('中文'), 4, '两个汉字 = 4 个宽度');
    eq(Subtitle.visualLength('ab'), 2, '两个字母 = 2 个宽度');
    eq(Subtitle.visualLength('中a'), 3, '一中一英 = 3');
    eq(Subtitle.visualLength(''), 0, '空串');
  });

  await group('折行：不超宽、不劈英文单词、不丢字', async () => {
    const lines = Subtitle.wrapLines('这是一段比较长的中文字幕用来验证折行是不是真的按宽度切开了', 20);
    ok(lines.length >= 2, `长句折成了 ${lines.length} 行`);
    ok(lines.every((l) => Subtitle.visualLength(l) <= 20), `每行都不超过 20 宽度：${JSON.stringify(lines)}`);
    eq(lines.join('').replace(/\s/g, ''), '这是一段比较长的中文字幕用来验证折行是不是真的按宽度切开了', '一个字都没丢');

    const latin = Subtitle.wrapLines('the quick brown fox jumps over the lazy dog again and again', 20);
    ok(latin.length >= 2, '英文也折了');
    // 不劈单词：每一行里的「词」都应该是完整的（除了最后一行的尾巴）
    const words = latin.join(' ').split(' ').filter(Boolean);
    ok(words.every((w) => ['the', 'quick', 'brown', 'fox', 'jumps', 'over', 'lazy', 'dog', 'again', 'and'].includes(w)), `英文单词没被劈开：${JSON.stringify(latin)}`);
    eq(Subtitle.wrapLines('', 20).length, 0, '空串没有行');
  });

  await group('切长句：切点尽量落在标点上', async () => {
    const parts = Subtitle.chunkText('第一句话说完了。第二句话也说完了。第三句话来了。', 20);
    ok(parts.length >= 2, `切成了 ${parts.length} 块`);
    ok(parts.every((p) => Subtitle.visualLength(p) <= 22), `每块都不超宽：${JSON.stringify(parts)}`);
    ok(parts[0].endsWith('。') || parts[0].endsWith('，'), `第一块切在标点上：${JSON.stringify(parts[0])}`);
    eq(Subtitle.chunkText('短句', 40), ['短句'], '短句不切');
    eq(Subtitle.chunkText('', 40).length, 0, '空串不切');
  });

  await group('修重叠：上一段的尾巴不能压到下一段的头（真 whisper 就会给重叠的段）', async () => {
    const cues = Subtitle.normalizeCues([
      { start: 0, end: 2.88, text: '第一句' },
      { start: 2.5, end: 5.6, text: '第二句' },
    ]);
    eq(cues.length, 2, '两条都在');
    ok(cues[0].end <= cues[1].start + 1e-9, `第一段的尾巴收到了下一段的头上：${cues[0].end} vs ${cues[1].start}`);
    eq(cues[1].start, 2.5, '下一段的头不动（动头会把话砍掉）');
    ok(cues[0].end > cues[0].start, '收完之后不能变成负数长度');
  });

  await group('脏输入不炸：空文本 / 时间倒挂 / 乱序 / 不是数组', async () => {
    eq(Subtitle.normalizeCues([]).length, 0, '空数组');
    eq(Subtitle.normalizeCues(null).length, 0, 'null');
    eq(Subtitle.normalizeCues([{ start: 5, end: 5, text: '零长度' }]).length, 0, '零长度扔掉');
    eq(Subtitle.normalizeCues([{ start: 1, end: 2, text: '   ' }]).length, 0, '空白文本扔掉');
    const sorted = Subtitle.normalizeCues([
      { start: 9, end: 10, text: '第三' },
      { start: 0, end: 1, text: '第一' },
      { start: 4, end: 5, text: '第二' },
    ]);
    eq(sorted.map((c) => c.text), ['第一', '第二', '第三'], '按时间排好');
  });

  await group('长时长也要切：一个 15 秒的段不是字幕', async () => {
    const cues = Subtitle.normalizeCues([{ start: 0, end: 15, text: '这是一段说得很长很长的话中间换了好几口气才说完的' }], { maxDur: 6 });
    ok(cues.length >= 2, `15 秒的段切成了 ${cues.length} 条`);
    ok(cues.every((c) => c.end - c.start <= 6.5), `每条都不超过时长上限：${JSON.stringify(cues.map((c) => (c.end - c.start).toFixed(1)))}`);
    eq(cues[0].start, 0, '第一条从 0 开始');
    ok(Math.abs(cues[cues.length - 1].end - 15) < 0.01, '最后一条收在原段的尾巴上（时间不能凭空少掉）');
    // 相邻不重叠
    let overlap = 0;
    for (let i = 0; i + 1 < cues.length; i += 1) if (cues[i].end > cues[i + 1].start + 1e-6) overlap += 1;
    eq(overlap, 0, '切出来的条之间不重叠');
  });

  await group('保底时长：太短的字幕要撑到能看清，但不能压到下一条', async () => {
    const cues = Subtitle.normalizeCues([
      { start: 0, end: 0.1, text: '嗯' },
      { start: 0.3, end: 2, text: '下一条' },
    ]);
    ok(cues[0].end - cues[0].start >= 0.29, `第一条被撑到了 ${(cues[0].end - cues[0].start).toFixed(2)} 秒`);
    ok(cues[0].end <= cues[1].start + 1e-9, '没压到下一条');
  });

  await group('SRT 输出形状', async () => {
    const srt = Subtitle.toSrt([
      { start: 0, end: 2.88, text: '第一句' },
      { start: 2.88, end: 5.6, text: '第二句' },
    ]);
    const lines = srt.split('\n');
    eq(lines[0], '1', '第一条从编号 1 开始');
    eq(lines[1], '00:00:00,000 --> 00:00:02,880', '第一条的时间轴');
    eq(lines[2], '第一句', '第一条正文');
    eq(lines[3], '', '条与条之间空一行（SRT 的规矩）');
    eq(lines[4], '2', '第二条编号');
    has(srt, '00:00:02,880 --> 00:00:05,600', '第二条时间轴');
    eq(Subtitle.toSrt([]), '', '没有内容就回空串（不是 EOF 也不该是空编号）');
  });

  await group('VTT 输出形状', async () => {
    const vtt = Subtitle.toVtt([{ start: 0, end: 1.5, text: '喂喂' }]);
    eq(vtt.split('\n')[0], 'WEBVTT', '第一行必须是 WEBVTT');
    has(vtt, '00:00:00.000 --> 00:00:01.500', 'VTT 的时间轴用点');
    not(/,/.test(vtt.split('\n')[2] || ''), 'VTT 里不能混进逗号那种 SRT 写法');
  });

  await group('没有时间戳就估，并且一定要说出来', async () => {
    // 一条字幕最多两行 × 每行 42 宽度 = 84 宽度（42 个汉字），所以短稿子本来就该是一条
    const short = Subtitle.fromText('今天天气不错。', 3);
    eq(short.length, 1, '短短一句就是一条字幕');
    eq(short[0].start, 0, '从 0 开始');
    ok(Math.abs(short[0].end - 3) < 0.01, '铺满整段时长');

    const long = '今天天气不错。我们一起去公园散步吧。明天见。我记得上次也是在这个路口等的。';
    const est = Subtitle.fromText(long, 12);
    ok(est.length >= 2, `长稿子估出了 ${est.length} 条`);
    eq(est[0].start, 0, '从 0 开始');
    ok(Math.abs(est[est.length - 1].end - 12) < 0.01, '铺满整段时长');
    let overlap = 0;
    for (let i = 0; i + 1 < est.length; i += 1) if (est[i].end > est[i + 1].start + 1e-6) overlap += 1;
    eq(overlap, 0, '估出来的条之间不重叠');
    eq(est.map((c) => c.text).join(''), long, '字一个都没丢');
    // 没有时长也能估（每句话一个假设值）
    const bare = Subtitle.fromText('一句话', 0);
    eq(bare.length, 1, '没给时长也估得出来');
    ok(bare[0].end > 0, '有非零时长');
    eq(Subtitle.fromText('', 10).length, 0, '空文本估不出东西');
  });

  await group('build：有真时间戳就说真话，没有就标 guessed', async () => {
    const real = Subtitle.build({
      segments: [{ start: 0, end: 2, text: '有真时间戳' }],
      text: '有真时间戳',
      durationSec: 2,
      format: 'srt',
    });
    eq(real.guessed, false, '有 segments 时不是估的');
    eq(real.cues, 1, '一条');
    eq(real.note, '', '真时间戳不用解释');
    eq(real.ext, 'srt', '扩展名');
    has(real.mime, 'subrip', 'SRT 的 mime');

    const guessed = Subtitle.build({ segments: [], text: '没有时间戳的一段话。', durationSec: 4, format: 'vtt' });
    eq(guessed.guessed, true, '没有 segments 时标成估的');
    has(guessed.note, 'whisper-1', '说清为什么没有时间戳（只有 whisper 给）');
    has(guessed.body, 'WEBVTT', 'vtt 头还在');
    eq(guessed.mime.indexOf('text/vtt'), 0, 'VTT 的 mime');

    const nothing = Subtitle.build({ segments: [], text: '', durationSec: 0, format: 'srt' });
    eq(nothing.body, '', '什么都没有就回空');
    has(nothing.note, '没有可做', '并且说一句');
    eq(nothing.cues, 0, '0 条');
  });

  await group('一条字幕最多两行，多了就并进最后一行（宁可长一点也别丢字）', async () => {
    const long = '一二三四五六七八九十'.repeat(8);
    const lines = Subtitle.cueText(long, { maxUnits: 20, maxLines: 2 });
    eq(lines.length, 2, '最多两行');
    eq(lines.join('').replace(/\s/g, ''), long, '一个字没丢');
  });

  report('subtitle');
})();
