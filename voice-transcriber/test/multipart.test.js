'use strict';

/**
 * multipart/form-data 解析：浏览器上传录音走的就是这条路。
 * 这个解析器是自己写的（零依赖），所以更得测 —— 解析错一个字节，
 * 上游收到的就是半截音频，而它回的是那句看不懂的 EOF。
 */

const { eq, ok, not, has, throws, group, report } = require('./harness.js');
const Multipart = require('../lib/multipart.js');

const BOUNDARY = '----WebKitFormBoundaryTest123';

/** 按浏览器的样子拼一个 multipart 请求体 */
function build(parts) {
  const chunks = [];
  for (const part of parts) {
    chunks.push(Buffer.from(`--${BOUNDARY}\r\n`, 'ascii'));
    let head = `content-disposition: form-data; name="${part.name}"`;
    if (part.filename) head += `; filename="${part.filename}"`;
    head += '\r\n';
    if (part.type) head += `content-type: ${part.type}\r\n`;
    chunks.push(Buffer.from(`${head}\r\n`, 'utf8'));
    chunks.push(Buffer.isBuffer(part.value) ? part.value : Buffer.from(String(part.value), 'utf8'));
    chunks.push(Buffer.from('\r\n', 'ascii'));
  }
  chunks.push(Buffer.from(`--${BOUNDARY}--\r\n`, 'ascii'));
  return Buffer.concat(chunks);
}

const CT = `multipart/form-data; boundary=${BOUNDARY}`;

(async () => {
  await group('boundary', async () => {
    eq(Multipart.boundaryOf(CT), BOUNDARY, '取到 boundary');
    eq(Multipart.boundaryOf('multipart/form-data; boundary="quoted"'), 'quoted', '带引号的也认');
    eq(Multipart.boundaryOf('application/json'), '', '不是 multipart 就空');
    eq(Multipart.isMultipart(CT), true, 'isMultipart 认得');
    eq(Multipart.isMultipart('application/json'), false, 'json 不是 multipart');
  });

  await group('字段 + 文件 一起解', async () => {
    const audio = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4, 5, 6, 7, 8]);
    const body = build([
      { name: 'audio', filename: 'recording.webm', type: 'audio/webm', value: audio },
      { name: 'model', value: 'whisper-1' },
      { name: 'language', value: 'zh' },
    ]);
    const out = Multipart.parse(body, CT);
    eq(out.fields.model, 'whisper-1', 'model 字段解出来了');
    eq(out.fields.language, 'zh', 'language 字段解出来了');
    ok(out.files.audio, 'audio 文件在里面');
    eq(out.files.audio.filename, 'recording.webm', '文件名留住了');
    eq(out.files.audio.contentType, 'audio/webm', '文件类型留住了');
    eq(out.files.audio.size, audio.length, '文件大小一致');
    ok(out.files.audio.buffer.equals(audio), '二进制内容一字不差');
  });

  await group('二进制不能被 utf8 弄坏', async () => {
    // 故意放一堆 0x80 以上的字节：按 latin1 而不是 utf8 解才不出错
    const nasty = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    const body = build([{ name: 'audio', filename: 'a.bin', type: 'application/octet-stream', value: nasty }]);
    const out = Multipart.parse(body, CT);
    ok(out.files.audio.buffer.equals(nasty), '0x00~0xFF 全部字节原样');
  });

  await group('文件字段在最后一段也能解', async () => {
    const audio = Buffer.from('RIFF____WAVEfmt ');
    const body = build([
      { name: 'model', value: 'gpt-4o-transcribe' },
      { name: 'audio', filename: 'x.wav', type: 'audio/wav', value: audio },
    ]);
    const out = Multipart.parse(body, CT);
    eq(out.fields.model, 'gpt-4o-transcribe', '前面的字段还在');
    ok(out.files.audio && out.files.audio.buffer.equals(audio), '最后一段的文件也完整');
  });

  await group('中文值不被截坏', async () => {
    const body = build([{ name: 'prompt', value: '以下是普通话的句子，请用简体。' }]);
    const out = Multipart.parse(body, CT);
    eq(out.fields.prompt, '以下是普通话的句子，请用简体。', '中文字段原样');
  });

  await group('坏输入要报清楚，不要闷着', async () => {
    throws(() => Multipart.parse(Buffer.from('x'), 'application/json'), '没 boundary 要抛');
    throws(() => Multipart.parse(Buffer.from('--other\r\n'), CT), '找不到分隔符要抛');
    throws(() => Multipart.parse(build([{ name: 'a', value: 'b' }]), CT, { maxBytes: 4 }), '超上限要抛');
    throws(
      () =>
        Multipart.parse(
          build(Array.from({ length: 8 }, (_, i) => ({ name: `f${i}`, value: 'x' }))),
          CT,
          { maxParts: 4 }
        ),
      '分段过多要抛'
    );
  });

  await group('没有 filename 的字段不算文件', async () => {
    const out = Multipart.parse(build([{ name: 'model', value: 'whisper-1' }]), CT);
    eq(Object.keys(out.files).length, 0, '没有文件');
    eq(out.fields.model, 'whisper-1', '但字段还在');
  });

  await group('disposition 解析', async () => {
    const d = Multipart.dispositionOf('content-disposition: form-data; name="audio"; filename="a.webm"\ncontent-type: audio/webm');
    eq(d.name, 'audio', 'name');
    eq(d.filename, 'a.webm', 'filename');
    eq(d.contentType, 'audio/webm', 'content-type');
    eq(d.isFile, true, 'isFile');
    const d2 = Multipart.dispositionOf('content-disposition: form-data; name="model"');
    eq(d2.isFile, false, '没有 filename 就不是文件');
  });

  report('multipart');
})();
