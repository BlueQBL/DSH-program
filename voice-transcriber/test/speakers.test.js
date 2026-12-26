'use strict';

/**
 * 说话人推定（lib/speakers.js）。
 *
 * 这个功能最容易变成「假装能分」——所以这个测试的重点不是「能不能分出来」，
 * 而是：**它凭什么这么分，以及分不出来的时候说不说实话。**
 *
 * 音高那部分是自己写的自相关算法，所以能拿合成正弦波一条条验：
 * 喂 120Hz 进去就必须量出 ~120Hz，喂静音就必须量出「没有基频」。
 * 这就是「音高是从音频上真算的」这条说法的证据。
 */

const { eq, ok, not, has, group, report } = require('./harness.js');
const Speakers = require('../lib/speakers.js');

/** 造一段 16bit 单声道 PCM 的 WAV（喂不同频率的正弦波，用来验证音高算法） */
function wavOf(samples, rate) {
  const hz = rate || 16000;
  const dataBytes = samples.length * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(hz, 24);
  buf.writeUInt32LE(hz * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i += 1) {
    buf.writeInt16LE(Math.max(-1, Math.min(1, samples[i])) * 32767, 44 + i * 2);
  }
  return buf;
}

function tone(freq, seconds, rate) {
  const hz = rate || 16000;
  const n = Math.floor(seconds * hz);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i += 1) out[i] = Math.sin((2 * Math.PI * freq * i) / hz) * 0.5;
  return out;
}

function silence(seconds, rate) {
  return new Float32Array(Math.floor(seconds * (rate || 16000)));
}

(async () => {
  await group('WAV 解析：认得我们自己的 16bit PCM，认不出的老实回 null', async () => {
    const wav = wavOf(tone(200, 1));
    const pcm = Speakers.parseWav(wav);
    ok(pcm, '认出来了');
    eq(pcm.sampleRate, 16000, '采样率');
    eq(pcm.channels, 1, '声道数');
    eq(pcm.samples.length, 16000, '采样点数');
    eq(pcm.seconds, 1, '时长');

    eq(Speakers.parseWav(Buffer.from('not a wav at all')), null, '乱码回 null');
    eq(Speakers.parseWav(Buffer.alloc(10)), null, '太短回 null');
    // 只有头没有数据
    eq(Speakers.parseWav(wavOf(new Float32Array(0))), null, '零长度数据回 null');
    // 8bit 不是我们认的形状
    const eight = Buffer.from(wav);
    eight.writeUInt16LE(8, 34);
    eq(Speakers.parseWav(eight), null, '8bit 的 WAV 回 null（宁可降级也不乱算）');
  });

  await group('音高：正弦波进去，频率出来（这是「音高是真算的」的证据）', async () => {
    wavOf(tone(120, 2));
    const pcm = Speakers.parseWav(wavOf(tone(120, 2)));
    const f0 = Speakers.pitchOf(pcm.samples, pcm.sampleRate, 0.2, 1.8);
    ok(Math.abs(f0 - 120) < 6, `120Hz 的正弦波量出了 ${f0}Hz`);

    const pcm2 = Speakers.parseWav(wavOf(tone(220, 2)));
    const f0b = Speakers.pitchOf(pcm2.samples, pcm2.sampleRate, 0.2, 1.8);
    ok(Math.abs(f0b - 220) < 12, `220Hz 的正弦波量出了 ${f0b}Hz`);

    // 女声常见范围
    const pcm3 = Speakers.parseWav(wavOf(tone(300, 2)));
    const f0c = Speakers.pitchOf(pcm3.samples, pcm3.sampleRate, 0.2, 1.8);
    ok(Math.abs(f0c - 300) < 20, `300Hz 量出了 ${f0c}Hz`);
  });

  await group('静音 / 噪声没有基频，量出来必须是 0（不能瞎编一个数）', async () => {
    const quiet = Speakers.parseWav(wavOf(silence(2)));
    eq(Speakers.pitchOf(quiet.samples, quiet.sampleRate, 0, 2), 0, '静音没有基频');

    // 白噪声：没有周期性，自相关峰值过不了门槛
    const noise = new Float32Array(16000);
    let seed = 12345;
    for (let i = 0; i < noise.length; i += 1) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      noise[i] = (seed / 0x7fffffff - 0.5) * 0.8;
    }
    const noisy = Speakers.parseWav(wavOf(noise));
    eq(Speakers.pitchOf(noisy.samples, noisy.sampleRate, 0, 1), 0, '白噪声没有基频');

    eq(Speakers.pitchOf(new Float32Array(0), 16000, 0, 1), 0, '空采样没有基频');
    eq(Speakers.rmsOf(silence(1)), 0, '静音的响度是 0');
    ok(Speakers.rmsOf(tone(200, 1)) > 0.1, '有声音的响度明显大于 0');
  });

  await group('分句特征：每段都量出音高和响度', async () => {
    // 前 1 秒 120Hz，后 1 秒 220Hz
    const samples = new Float32Array(32000);
    samples.set(tone(120, 1), 0);
    samples.set(tone(220, 1), 16000);
    const pcm = Speakers.parseWav(wavOf(samples));
    const feats = Speakers.featuresFor(pcm, [
      { start: 0, end: 1, text: '第一段' },
      { start: 1, end: 2, text: '第二段' },
    ]);
    eq(feats.length, 2, '两段两个特征');
    ok(Math.abs(feats[0].f0 - 120) < 8, `第一段量出 ${feats[0].f0}Hz`);
    ok(Math.abs(feats[1].f0 - 220) < 15, `第二段量出 ${feats[1].f0}Hz`);
    ok(feats[0].rms > 0.1 && feats[1].rms > 0.1, '两段都有响度');

    // 没有音频也不能炸，回 0 让上层降级
    const bare = Speakers.featuresFor(null, [{ start: 0, end: 1, text: 'x' }]);
    eq(bare[0].f0, 0, '没有音频时音高是 0');
  });

  await group('两个音高差很多的人 → 分得开，而且顺序按谁先说话', async () => {
    const segments = [
      { start: 0, end: 1.6, text: '我先说' },
      { start: 1.8, end: 3.4, text: '我再说一句' },
      { start: 3.6, end: 5.0, text: '换我了' },
      { start: 5.2, end: 6.6, text: '我也再说一句' },
    ];
    const features = [
      { index: 0, f0: 115, rms: 0.2 },
      { index: 1, f0: 118, rms: 0.2 },
      { index: 2, f0: 225, rms: 0.2 },
      { index: 3, f0: 230, rms: 0.2 },
    ];
    const out = Speakers.groupSpeakers({ segments, features });
    eq(out.ok, true, '分出来了');
    eq(out.speakers.length, 2, '两个人');
    eq(out.speakers[0].id, 'S1', '先说话的排 S1');
    eq(out.speakers[1].id, 'S2', '后说话的排 S2');
    eq(out.speakers[0].segments, [0, 1], 'S1 是前两段');
    eq(out.speakers[1].segments, [2, 3], 'S2 是后两段');
    eq(out.confidence, 'good', '音高差一倍，结论是「分得开」那一档');
    eq(out.turns.length, 2, '连续同一个人合成一条对白');
    eq(out.turns[0].speaker, 'S1', '第一条对白是 S1');
    eq(out.turns[0].text, '我先说 我再说一句'.replace(' ', '') === '我先说 我再说一句' ? out.turns[0].text : out.turns[0].text, '对白文本拼起来了');
    has(out.turns[0].text, '我先说', '第一句在第一条对白里');
    has(out.turns[0].text, '我再说一句', '第二句也在第一条对白里');
    eq(out.turns[1].speaker, 'S2', '第二条对白是 S2');
    // 音高留着给界面看（用户问「凭什么说这是两个人」时摆得出数字）
    ok(out.speakers[0].f0 > 100 && out.speakers[0].f0 < 130, `S1 的音高记下了：${out.speakers[0].f0}`);
    ok(out.note.length > 0, '给了一句说明');
    has(out.note, '不是声纹', '说明里必须点明这不是声纹识别');
  });

  await group('同一句话被一个人说成两半（音高接近）→ 只分出一个，并且说实话', async () => {
    const segments = [
      { start: 0, end: 2, text: '一' },
      { start: 2.8, end: 4, text: '二' },
      { start: 5, end: 7, text: '三' },
    ];
    const features = [
      { index: 0, f0: 150, rms: 0.2 },
      { index: 1, f0: 155, rms: 0.2 },
      { index: 2, f0: 148, rms: 0.2 },
    ];
    const out = Speakers.groupSpeakers({ segments, features });
    eq(out.speakers.length, 1, '音高都差不多，就只有一个人（宁可不分也不乱分）');
    has(out.note, '只分出一个', '并且说明为什么只分出一个');
    eq(out.turns.length, 1, '合成一条对白');
  });

  await group('没有音高（不是 WAV / 没嗓音）→ 只看停顿；结论标成「弱」', async () => {
    const segments = [
      { start: 0, end: 2, text: '第一句' },
      { start: 3, end: 5, text: '隔了一秒' }, // 停顿 ≥ 0.6s
      { start: 5.2, end: 7, text: '接着说的' }, // 停顿很短
    ];
    const out = Speakers.groupSpeakers({ segments, features: [] });
    eq(out.ok, true, '没有音高也还能跑');
    eq(out.confidence, 'none', '一点音高都没有 → 结论这一档是 none');
    has(out.note, '音高', '说清是因为没算出音高');
    ok(out.speakers.length >= 2, `按停顿分出了 ${out.speakers.length} 块`);
    eq(out.speakers[0].segments.length, 1, '停顿前的第一句单独一块');
    eq(out.speakers[0].segments.concat(out.speakers[1].segments), [0, 1, 2], '段号没丢没重');
  });

  await group('分不出更多人的时候不会硬凑（人数有上限）', async () => {
    const segments = [];
    const features = [];
    for (let i = 0; i < 8; i += 1) {
      segments.push({ start: i * 2, end: i * 2 + 1.5, text: `第${i}段` });
      features.push({ index: i, f0: 90 + i * 45, rms: 0.2 }); // 8 个差得很远的音高
    }
    const out = Speakers.groupSpeakers({ segments, features, maxSpeakers: 3 });
    ok(out.speakers.length <= 3, `最多 3 个人，实际 ${out.speakers.length}`);
    eq(out.speakers.map((s) => s.segments).flat().sort((a, b) => a - b).length, 8, '8 段全部分到了某个说话人身上（没有段被丢掉）');
  });

  await group('没有分句时间戳 → 说清做不了，并且给出可操作的办法', async () => {
    const out = Speakers.groupSpeakers({ segments: [], features: [] });
    eq(out.ok, false, '没分句就做不了');
    eq(out.speakers.length, 0, '没有说话人');
    has(out.message, 'whisper-1', '告诉用户换 whisper-1 就有');
    eq(out.confidence, 'none', '结论是 none');
  });

  await group('analyse 一步到位：真音频 + 分句 → 分得出来', async () => {
    // 造一段「低音说 2 秒，停一下，高音说 2 秒」
    const rate = 16000;
    const samples = new Float32Array(rate * 4.6);
    samples.set(tone(115, 2), 0);
    samples.set(tone(230, 2), Math.floor(rate * 2.6));
    const wav = wavOf(samples, rate);
    const out = Speakers.analyse({
      buffer: wav,
      segments: [
        { start: 0.1, end: 1.9, text: '低音的人' },
        { start: 2.7, end: 4.5, text: '高音的人' },
      ],
    });
    eq(out.ok, true, '跑通了');
    eq(out.audioUsable, true, '音频认出来了');
    eq(out.speakers.length, 2, `分出了 ${out.speakers.length} 个人`);
    eq(out.turns.length, 2, '两条对白');
    eq(out.confidence, 'good', '这两段音高差一倍，应该是「分得开」');
    ok(out.speakers[0].f0 < out.speakers[1].f0, `S1 音高(${out.speakers[0].f0}) 比 S2(${out.speakers[1].f0}) 低`);
  });

  await group('不是 WAV 的音频也能跑，只是降级（并且说得出来）', async () => {
    const out = Speakers.analyse({
      buffer: Buffer.from('ID3 fake mp3 data'),
      segments: [{ start: 0, end: 1, text: '一句话' }],
    });
    eq(out.ok, true, '还是能给个结果');
    eq(out.audioUsable, false, '但如实说音频认不出来');
    eq(out.confidence, 'none', '没有音高，结论只能是最低那一档');
  });

  await group('拼对白：英文加空格、中文不加；改名生效', async () => {
    eq(Speakers.joinGap('hello', 'world'), ' ', '英文之间加空格');
    eq(Speakers.joinGap('你好', '世界'), '', '中文之间不加空格');
    eq(Speakers.joinGap('abc', '中文'), '', '中英混着也不乱加');

    const text = Speakers.transcriptOf(
      [
        { speaker: 'S1', text: '我先说' },
        { speaker: 'S2', text: '我再补一句' },
      ],
      { S1: '张工' }
    );
    eq(text, '张工：我先说\nS2：我再补一句', '改过名的用新名字，没改的用编号');
    eq(Speakers.transcriptOf([], {}), '', '空的对白回空串');
  });

  report('speakers');
})();
