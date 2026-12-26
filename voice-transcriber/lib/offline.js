/*!
 * 拾音 · 语音转写台 —— 离线演示引擎（offline.js，仅服务端）
 *
 * 没有 API Key 的时候，这个项目**没法真的把声音变成字** —— 这是和「聊天」「写作」
 * 「出图」最大的不同：那两个的离线引擎能编出一段像样的稿子/一张能看的图，
 * 语音转文字编不了，编出来就是假的。
 *
 * 所以这里的定位很明确：**它不是为了假装能用，而是为了让整条链路能走通一遍** ——
 * 录音 → 上传 → 落库 → 编辑 → 留档 → 回放 → 导出，都能在没有 Key 的机器上试。
 *
 * 因此有两条硬规矩：
 *   1. 文本里第一行就写明白这是离线演示给的占位文字，不是你的语音内容；
 *   2. 记录带 offline: true —— 留档列表里会打出「离线演示」的角标，
 *      将来没人会把它当成一条真转写。
 */
'use strict';

/** 每种语言一段占位稿，用**该语言**写，这样界面上的多语言效果也能看出来 */
const SAMPLES = {
  zh: [
    '这是一段离线演示给出的占位文字，不是你的语音内容。',
    '把 API Key 配到环境变量里之后重启服务，这里就会换成你刚才真正说的话。',
    '顺便说一句：录音、编辑、留档、回放这几步现在都是真的在跑，只有「变成文字」这一步是假的。',
  ],
  en: [
    'This is placeholder text from the offline demo, not a transcript of your recording.',
    'Set an API key in the environment and restart the server to get your real words here.',
  ],
  ja: [
    'これはオフラインデモのダミーテキストです。実際の音声ではありません。',
    'API キーを設定して再起動すると、実際に話した内容がここに出ます。',
  ],
  ko: [
    '이것은 오프라인 데모에서 만든 임시 텍스트이며 실제 음성이 아닙니다.',
    'API 키를 설정하고 다시 시작하면 실제로 말한 내용이 여기에 표시됩니다.',
  ],
  fr: [
    'Ceci est un texte de démonstration hors ligne, pas la transcription de votre enregistrement.',
    'Configurez une clé API puis redémarrez pour obtenir vos vraies paroles.',
  ],
  de: [
    'Dies ist ein Platzhaltertext aus der Offline-Demo, keine Transkription Ihrer Aufnahme.',
    'Hinterlegen Sie einen API-Schlüssel und starten Sie neu, um Ihren echten Text zu sehen.',
  ],
  es: [
    'Este es un texto de demostración sin conexión, no la transcripción de su grabación.',
    'Configure una clave API y reinicie para ver sus palabras reales.',
  ],
  ru: [
    'Это текст-заглушка из офлайн-демонстрации, а не расшифровка вашей записи.',
    'Укажите API-ключ и перезапустите сервер, чтобы получить настоящий текст.',
  ],
};

function sampleFor(language) {
  return SAMPLES[language] || SAMPLES.en;
}

/**
 * 「转写」一次 —— 其实什么也没识别，只是给一段标明身份的占位稿。
 *
 * @param {object} options language（语种代码）, bytes（音频字节数）, durationSec
 * @returns {{text:string, language:string, duration:number, model:string, offline:boolean, usage:null, note:string}}
 */
function transcribe(options) {
  const o = options || {};
  const language = String(o.language || '') || 'zh';
  const lines = sampleFor(language);
  // 字节数取模挑一行，让两次不同长度的录音看起来不一样（不是随机，可复现）
  const salt = Math.abs(Number(o.bytes) || 0);
  const tail = lines[salt % lines.length];
  const head = lines.find((l) => l.startsWith('这是')) || lines[0];
  const body = lines.length > 1 && tail !== head ? `${head}\n${tail}` : head;
  const duration = Number(o.durationSec) || 0;
  return {
    text: body,
    language: String(o.language || ''),
    duration,
    model: '离线演示引擎',
    offline: true,
    usage: null,
    note: '离线演示：这段文字不是你的语音内容',
  };
}

module.exports = { transcribe, SAMPLES, sampleFor };
