'use strict';

/**
 * 音频小工具：静音探针 wav 的头对不对、能不能从文件头认出格式。
 *
 * 「从文件头认格式」这条特别值得测：上传给上游的 filename 一旦和内容对不上，
 * 那个网关会回一句莫名其妙的 500，而错误的来源看着完全不像这里。
 */

const { eq, ok, not, group, report } = require('./harness.js');
const Audio = require('../lib/audio.js');

/** 造一个假的 webm/mp4/ogg 头（只要前几个字节对，sniff 就认） */
function fake(kind) {
  if (kind === 'webm') return Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x00]);
  if (kind === 'mp4') return Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x20]), Buffer.from('ftypM4A '), Buffer.alloc(8)]);
  if (kind === 'ogg') return Buffer.concat([Buffer.from('OggS'), Buffer.alloc(12)]);
  if (kind === 'mp3id3') return Buffer.concat([Buffer.from('ID3'), Buffer.alloc(16)]);
  if (kind === 'mp3raw') return Buffer.from([0xff, 0xfb, 0x90, 0x00, 0, 0, 0, 0]);
  if (kind === 'flac') return Buffer.concat([Buffer.from('fLaC'), Buffer.alloc(12)]);
  if (kind === 'amr') return Buffer.concat([Buffer.from('#!AMR'), Buffer.alloc(12)]);
  return Buffer.alloc(32);
}

(async () => {
  await group('静音探针 wav', async () => {
    const wav = Audio.silentWav(1);
    eq(wav.length, 44 + 16000 * 2, '1 秒 16k 单声道 16bit = 44 + 32000 字节');
    eq(wav.toString('ascii', 0, 4), 'RIFF', 'RIFF 头');
    eq(wav.toString('ascii', 8, 12), 'WAVE', 'WAVE');
    eq(wav.readUInt16LE(22), 1, '单声道');
    eq(wav.readUInt32LE(24), 16000, '采样率 16k');
    eq(wav.readUInt16LE(34), 16, '位深 16');
    eq(wav.readUInt32LE(40), 32000, 'data 块长度写对了');
    ok(wav.subarray(44).every((b) => b === 0), '数据全是静音（0）');
    eq(Audio.sniff(wav).kind, 'wav', '自己认得出自己是 wav');
    eq(Audio.sniff(wav).accepted, true, 'wav 是被上游接受的格式');
  });

  await group('wav 时长', async () => {
    eq(Audio.wavDuration(Audio.silentWav(1)), 1, '1 秒');
    eq(Audio.wavDuration(Audio.silentWav(3)), 3, '3 秒');
    eq(Audio.wavDuration(Buffer.from('not a wav')), 0, '不是 wav 就回 0，不瞎猜');
    eq(Audio.wavDuration(Buffer.alloc(10)), 0, '太短回 0');
  });

  await group('从文件头认格式', async () => {
    eq(Audio.sniff(fake('webm')).kind, 'webm', 'EBML 头 → webm');
    eq(Audio.sniff(fake('webm')).ext, 'webm', '扩展名 webm');
    eq(Audio.sniff(fake('mp4')).kind, 'mp4', 'ftyp → mp4');
    eq(Audio.sniff(fake('mp4')).ext, 'm4a', 'mp4 给上游的扩展名用 m4a');
    eq(Audio.sniff(fake('ogg')).kind, 'ogg', 'OggS → ogg');
    eq(Audio.sniff(fake('mp3id3')).kind, 'mp3', 'ID3 → mp3');
    eq(Audio.sniff(fake('mp3raw')).kind, 'mp3', 'FF FB → mp3');
    eq(Audio.sniff(fake('flac')).kind, 'flac', 'fLaC → flac');
    eq(Audio.sniff(fake('amr')).kind, 'amr', 'AMR 认出来了');
    eq(Audio.sniff(fake('amr')).accepted, false, 'AMR 上游不收，标成不接受');
    eq(Audio.sniff(fake('junk')).kind, 'unknown', '认不出就 unknown');
    eq(Audio.sniff(fake('junk')).accepted, false, 'unknown 不接受');
    eq(Audio.sniff(Buffer.alloc(0)).kind, 'unknown', '空 buffer 不炸');
  });

  await group('文件名跟着内容走', async () => {
    eq(Audio.filenameFor(fake('webm'), 'ogg'), 'recording.webm', '内容是 webm 就叫 .webm，不管客户端说啥');
    eq(Audio.filenameFor(fake('mp4'), 'webm'), 'recording.m4a', '内容是 mp4 就叫 .m4a');
    eq(Audio.filenameFor(Audio.silentWav(1), ''), 'recording.wav', 'wav');
    eq(Audio.filenameFor(fake('junk'), 'mp3'), 'recording.mp3', '认不出时退回客户端给的扩展名');
    eq(Audio.filenameFor(fake('junk'), ''), 'recording.bin', '都没有就 .bin');
    // 扩展名里带路径符号要洗掉：不能让客户端把它变成别的东西
    eq(Audio.filenameFor(fake('junk'), '../../etc/passwd'), 'recording.etcpasswd', '扩展名里的脏字符被洗掉');
  });

  await group('上限', async () => {
    eq(Audio.LIMITS.maxBytes, 25 * 1024 * 1024, '上游上限 25MB');
    eq(Audio.LIMITS.probeSeconds, 1, '探针 1 秒（省钱的底线）');
    eq(Audio.PROBE_RATE, 16000, '探针 16k');
  });

  report('audio');
})();
