// Cliente de la API de Gemini desde el navegador. La clave queda solo en el dispositivo.
const BASE = 'https://generativelanguage.googleapis.com';
const FALLBACK_MODELS = ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-2.5-flash-lite'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Registro de uso de la IA (para la barra de consumo).
let usageHook = () => {};
export function onUsage(f) { usageHook = f; }

export class GeminiError extends Error {
  constructor(msg, status) { super(msg); this.status = status; }
}

async function call(key, path, init = {}, tries = 6, onWait) {
  for (let i = 0; i < tries; i++) {
    let res;
    try {
      res = await fetch(BASE + path, { ...init, headers: { 'x-goog-api-key': key, ...(init.headers || {}) } });
    } catch (e) {
      if (!navigator.onLine) throw new GeminiError('Sin conexión a internet.', 0);
      if (i === tries - 1) throw new GeminiError('No se pudo conectar con Gemini.', 0);
      await sleep(2000 * (i + 1));
      continue;
    }
    if (res.ok) return res;
    let body = {};
    try { body = await res.json(); } catch (e) {}
    const msg = (body.error && body.error.message) || res.statusText;
    if (res.status === 429 && i === tries - 1) { try { usageHook({ agotado: true }); } catch (e) {} }
    if (res.status === 429 || res.status === 503 || res.status === 500) {
      // Respetar el tiempo de espera que indica la API, si viene.
      let wait = 15000 * (i + 1);
      const det = (body.error && body.error.details) || [];
      for (const d of det) if (d.retryDelay) wait = (parseFloat(d.retryDelay) + 1) * 1000;
      if (i < tries - 1) {
        if (onWait) onWait(Math.round(wait / 1000));
        await sleep(Math.min(wait, 90000));
        continue;
      }
    }
    if (res.status === 400 && /API key/i.test(msg)) throw new GeminiError('La clave de Gemini no es válida.', 400);
    if (res.status === 403) throw new GeminiError('La clave no tiene permiso para este modelo o servicio.', 403);
    throw new GeminiError(msg || 'Error de Gemini', res.status);
  }
  throw new GeminiError('Gemini no respondió.', 0);
}

// Elige el mejor modelo "flash" disponible para la clave.
export async function pickModel(key) {
  const res = await call(key, '/v1beta/models?pageSize=200', {}, 2);
  const data = await res.json();
  const names = (data.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map((m) => m.name.replace('models/', ''))
    .filter((n) => /^gemini-[\d.]+-flash(-preview[-\d]*)?$/.test(n) || /^gemini-[\d.]+-flash$/.test(n));
  const ver = (n) => parseFloat((n.match(/gemini-([\d.]+)/) || [0, 0])[1]);
  names.sort((a, b) => ver(b) - ver(a) || (a.includes('preview') ? 1 : -1));
  const stable = names.filter((n) => !n.includes('preview'));
  return { model: stable[0] || names[0] || FALLBACK_MODELS[0], all: names };
}

export async function generate(settings, opts) {
  const textOnly = opts.parts.every((p) => typeof p.text === 'string');
  try {
    if (!settings.geminiKey) throw new GeminiError('Falta la clave de Gemini. Cargala en Más › Ajustes.', 0);
    return await generateGemini(settings, opts);
  } catch (e) {
    // Si Gemini no está disponible (sin clave, sin cupo, caído), probar con Groq u OpenRouter cuando es solo texto.
    const backups = [settings.groqKey && 'groq', settings.openrouterKey && 'openrouter'].filter(Boolean);
    if (!textOnly || !backups.length || e.status === 0 && !navigator.onLine) throw e;
    let last = e;
    for (const prov of backups) {
      try {
        if (opts.onWait) opts.onWait(0, prov);
        return await generateCompat(settings, prov, opts);
      } catch (e2) { last = e2; }
    }
    throw last;
  }
}

const COMPAT = {
  groq: { base: 'https://api.groq.com/openai/v1', key: 'groqKey', model: 'groqModel', prefer: [/gpt-oss-120b/, /llama-3\.3-70b/, /llama/, /qwen/] },
  openrouter: { base: 'https://openrouter.ai/api/v1', key: 'openrouterKey', model: 'openrouterModel', prefer: [/:free$/] },
};

async function compatModel(settings, prov) {
  const c = COMPAT[prov];
  if (settings[c.model]) return settings[c.model];
  const res = await fetch(c.base + '/models', { headers: { Authorization: 'Bearer ' + settings[c.key] } });
  if (!res.ok) throw new GeminiError(`${prov}: no pude listar modelos`, res.status);
  const ids = ((await res.json()).data || []).map((m) => m.id);
  for (const re of c.prefer) { const hit = ids.find((id) => re.test(id) && !/whisper|tts|guard|vision/i.test(id)); if (hit) { settings[c.model] = hit; return hit; } }
  throw new GeminiError(`${prov}: no encontré un modelo gratuito`, 0);
}

async function generateCompat(settings, prov, { parts, system, json, temperature = 0.4 }) {
  const c = COMPAT[prov];
  const model = await compatModel(settings, prov);
  const messages = [];
  if (system) messages.push({ role: 'system', content: system });
  messages.push({ role: 'user', content: parts.map((p) => p.text).join('\n\n') + (json ? '\n\nRespondé solo con JSON válido.' : '') });
  const res = await fetch(c.base + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + settings[c.key] },
    body: JSON.stringify({ model, messages, temperature, ...(json ? { response_format: { type: 'json_object' } } : {}) }),
  });
  if (!res.ok) { let m = res.statusText; try { m = (await res.json()).error?.message || m; } catch (e) {} throw new GeminiError(`${prov}: ${m}`, res.status); }
  const text = (await res.json()).choices?.[0]?.message?.content || '';
  if (!text) throw new GeminiError(`${prov} devolvió una respuesta vacía`, 0);
  return json ? parseJSON(text) : text;
}

// Formato nuevo de la API (Interactions), por si generateContent deja de estar disponible.
async function generateInteractions(settings, model, { parts, system, json, temperature, onWait }) {
  const content = parts.map((p) => p.text !== undefined ? { type: 'text', text: p.text }
    : p.inline_data ? { type: p.inline_data.mime_type.startsWith('image/') ? 'image' : 'document', data: p.inline_data.data, mime_type: p.inline_data.mime_type }
    : { type: (p.file_data.mime_type || '').split('/')[0] === 'image' ? 'image' : (p.file_data.mime_type || '').startsWith('audio/') ? 'audio' : (p.file_data.mime_type || '').startsWith('video/') ? 'video' : 'document', uri: p.file_data.file_uri, mime_type: p.file_data.mime_type });
  const body = { model, input: [{ type: 'user_input', content }], generation_config: { temperature } };
  if (system) body.system_instruction = system;
  const res = await call(settings.geminiKey, '/v1beta/interactions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, 6, onWait);
  const data = await res.json();
  try { usageHook({ tokens: data.usage?.total_tokens || 0 }); } catch (e) {}
  const outs = (data.steps || data.outputs || []).filter((s) => !s.type || s.type === 'model_output').flatMap((s) => s.content || [s]);
  const text = outs.filter((c) => c.type === 'text' || c.text).map((c) => c.text || '').join('');
  if (!text) throw new GeminiError('Gemini devolvió una respuesta vacía.', 0);
  return json ? parseJSON(text) : text;
}

async function generateGemini(settings, { parts, system, json = false, temperature = 0.4, onWait, rapido = false, modelos = [] }) {
  const key = settings.geminiKey;
  const models = [...modelos, settings.geminiModel, ...FALLBACK_MODELS].filter((m, i, a) => m && a.indexOf(m) === i);
  let lastErr;
  for (const model of models) {
    try {
      const body = {
        contents: [{ role: 'user', parts }],
        generationConfig: { temperature, ...(json ? { responseMimeType: 'application/json' } : {}) },
      };
      if (system) body.systemInstruction = { parts: [{ text: system }] };
      // rapido: menos "pensamiento" del modelo para responder antes (si el modelo no lo acepta, se reintenta sin eso)
      if (rapido) body.generationConfig.thinkingConfig = /2\.5/.test(model) ? { thinkingBudget: /pro/.test(model) ? 128 : 0 } : { thinkingLevel: 'low' };
      let res;
      try {
        res = await call(key, `/v1beta/models/${model}:generateContent`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, 6, onWait);
      } catch (e) {
        if (!rapido || e.status !== 400) throw e;
        delete body.generationConfig.thinkingConfig;
        res = await call(key, `/v1beta/models/${model}:generateContent`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, 6, onWait);
      }
      const data = await res.json();
      try { usageHook({ tokens: data.usageMetadata?.totalTokenCount || 0 }); } catch (e) {}
      const text = ((data.candidates || [])[0]?.content?.parts || []).map((p) => p.text || '').join('');
      if (!text) throw new GeminiError('Gemini devolvió una respuesta vacía.', 0);
      if (!json) return text;
      return parseJSON(text);
    } catch (e) {
      lastErr = e;
      if (e.status === 404) {
        try { return await generateInteractions(settings, model, { parts, system, json, temperature, onWait }); } catch (e2) { lastErr = e2; }
        continue;
      }
      if (e.status === 403 || e.status === 429) continue;
      throw e;
    }
  }
  throw lastErr;
}

// ---------- Voz natural (TTS) ----------
export const VOICES = ['Kore', 'Puck', 'Charon', 'Aoede', 'Leda', 'Orus', 'Fenrir', 'Zephyr', 'Despina', 'Algieba', 'Achird', 'Sulafat'];
const TTS_FALLBACK = ['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts', 'gemini-2.5-flash-preview-tts', 'gemini-2.5-flash-tts'];

export async function pickTtsModels(key) {
  try {
    const res = await call(key, '/v1beta/models?pageSize=200', {}, 2);
    const names = ((await res.json()).models || []).map((m) => m.name.replace('models/', '')).filter((n) => /tts/.test(n));
    const ver = (n) => parseFloat((n.match(/gemini-([\d.]+)/) || [0, 0])[1]);
    names.sort((a, b) => ver(b) - ver(a) || (a.includes('lite') ? 1 : -1));
    return [...names, ...TTS_FALLBACK.filter((n) => !names.includes(n))];
  } catch (e) { return TTS_FALLBACK; }
}

function b64ToBytes(b64) { const bin = atob(b64); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; }

// Devuelve { pcm: Uint8Array (16 bit mono), rate }
function readWav(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (String.fromCharCode(...bytes.slice(0, 4)) !== 'RIFF') return { pcm: bytes, rate: 24000 };
  let pos = 12, rate = 24000;
  while (pos + 8 <= bytes.length) {
    const id = String.fromCharCode(...bytes.slice(pos, pos + 4));
    const size = dv.getUint32(pos + 4, true);
    if (id === 'fmt ') rate = dv.getUint32(pos + 12, true);
    if (id === 'data') return { pcm: bytes.slice(pos + 8, pos + 8 + size), rate };
    pos += 8 + size + (size % 2);
  }
  return { pcm: bytes.slice(44), rate };
}

export function makeWav(chunks, rate) {
  const len = chunks.reduce((a, c) => a + c.length, 0);
  const buf = new ArrayBuffer(44 + len);
  const dv = new DataView(buf);
  const w = (o, str) => { for (let i = 0; i < str.length; i++) dv.setUint8(o + i, str.charCodeAt(i)); };
  w(0, 'RIFF'); dv.setUint32(4, 36 + len, true); w(8, 'WAVE'); w(12, 'fmt ');
  dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
  dv.setUint32(24, rate, true); dv.setUint32(28, rate * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
  w(36, 'data'); dv.setUint32(40, len, true);
  const out = new Uint8Array(buf); let o = 44;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return new Blob([buf], { type: 'audio/wav' });
}

export function silence(seconds, rate) { return new Uint8Array(Math.round(seconds * rate) * 2); }

// turns: [{ speaker?: 'A'|'B', text }]. voices: { A: 'Kore', B: 'Puck' }
export async function speak(settings, turns, { voices, style, onWait } = {}) {
  const key = settings.geminiKey;
  const models = settings.ttsModels || await pickTtsModels(key);
  settings.ttsModels = models;
  const multi = turns.some((t) => t.speaker === 'B');
  let lastErr;
  for (const model of models.slice(0, 4)) {
    // 1) API Interactions
    try {
      const content = turns.map((t) => ({ type: 'text', text: t.text, annotations: [{ type: 'speech_metadata', ...(multi ? { speaker: t.speaker === 'B' ? 'B' : 'A' } : {}), style: style || 'profesor universitario rioplatense, claro, cercano, ritmo pausado' }] }));
      const body = { model, input: [{ type: 'user_input', content }], response_format: { type: 'audio', mime_type: 'audio/wav' },
        generation_config: { speech_config: multi ? { speakers: [{ speaker: 'A', voice: voices.A }, { speaker: 'B', voice: voices.B }] } : [{ voice: voices.A }] } };
      const res = await call(key, '/v1beta/interactions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, 5, onWait);
      const data = await res.json();
      const blocks = (data.steps || []).filter((s) => s.type === 'model_output').flatMap((s) => s.content || []).filter((c) => c.type === 'audio' && c.data);
      if (!blocks.length) throw new GeminiError('Sin audio en la respuesta', 0);
      try { usageHook({ tokens: 0, tts: true }); } catch (e) {}
      const parts = blocks.map((b) => readWav(b64ToBytes(b.data)));
      return { pcm: parts.map((p) => p.pcm), rate: parts[0].rate, model };
    } catch (e) { lastErr = e; if (e.status && e.status !== 404 && e.status !== 400) { if (e.status === 429) continue; } }
    // 2) generateContent (formato anterior)
    try {
      const text = multi ? turns.map((t) => `${t.speaker === 'B' ? 'B' : 'A'}: ${t.text}`).join('\n') : turns.map((t) => t.text).join('\n');
      const speechConfig = multi
        ? { multiSpeakerVoiceConfig: { speakerVoiceConfigs: [{ speaker: 'A', voiceConfig: { prebuiltVoiceConfig: { voiceName: voices.A } } }, { speaker: 'B', voiceConfig: { prebuiltVoiceConfig: { voiceName: voices.B } } }] } }
        : { voiceConfig: { prebuiltVoiceConfig: { voiceName: voices.A } } };
      const res = await call(key, `/v1beta/models/${model}:generateContent`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [{ text: `Leé con tono de ${style || 'profesor universitario rioplatense, claro y cercano'}:\n${text}` }] }], generationConfig: { responseModalities: ['AUDIO'], speechConfig } }) }, 5, onWait);
      const data = await res.json();
      const inl = data.candidates?.[0]?.content?.parts?.find((p) => p.inlineData)?.inlineData;
      if (!inl) throw new GeminiError('Sin audio en la respuesta', 0);
      const rate = +((inl.mimeType || '').match(/rate=(\d+)/) || [0, 24000])[1];
      const bytes = b64ToBytes(inl.data);
      const w = readWav(bytes);
      return { pcm: [w.pcm], rate: String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' ? w.rate : rate, model };
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new GeminiError('No pude generar el audio.', 0);
}

export function parseJSON(text) {
  const t = String(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/, '');
  try { return JSON.parse(t); } catch (e) {
    const a = t.indexOf('{'); const b = t.lastIndexOf('}');
    if (a >= 0 && b > a) return JSON.parse(t.slice(a, b + 1));
    throw new GeminiError('No pude leer la respuesta de Gemini.', 0);
  }
}

// Subida de archivos grandes (audio, video, PDF) a la File API, en partes de 8 MB.
export async function uploadFile(settings, file, onProgress) {
  const key = settings.geminiKey;
  const mime = file.type || 'application/octet-stream';
  const start = await call(key, '/upload/v1beta/files', {
    method: 'POST',
    headers: {
      'X-Goog-Upload-Protocol': 'resumable',
      'X-Goog-Upload-Command': 'start',
      'X-Goog-Upload-Header-Content-Length': String(file.size),
      'X-Goog-Upload-Header-Content-Type': mime,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ file: { display_name: file.name.slice(0, 120) } }),
  }, 3);
  const url = start.headers.get('x-goog-upload-url');
  if (!url) throw new GeminiError('Gemini no habilitó la subida del archivo.', 0);
  const CHUNK = 8 * 1024 * 1024;
  let offset = 0;
  let info = null;
  while (offset < file.size) {
    const end = Math.min(file.size, offset + CHUNK);
    const last = end === file.size;
    const blob = file.slice(offset, end);
    let ok = false;
    for (let i = 0; i < 4 && !ok; i++) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'X-Goog-Upload-Command': last ? 'upload, finalize' : 'upload', 'X-Goog-Upload-Offset': String(offset) },
          body: blob,
        });
        if (!res.ok) throw new Error(res.statusText);
        if (last) info = await res.json();
        ok = true;
      } catch (e) { if (i === 3) throw new GeminiError('Se cortó la subida del archivo.', 0); await sleep(3000 * (i + 1)); }
    }
    offset = end;
    if (onProgress) onProgress(offset / file.size);
  }
  let f = info && info.file;
  if (!f) throw new GeminiError('La subida no devolvió el archivo.', 0);
  // Esperar a que Gemini termine de procesar el archivo.
  for (let i = 0; i < 200 && f.state === 'PROCESSING'; i++) {
    await sleep(5000);
    const r = await call(key, `/v1beta/${f.name}`, {}, 3);
    f = await r.json();
  }
  if (f.state === 'FAILED') throw new GeminiError('Gemini no pudo procesar el archivo.', 0);
  return f; // { name, uri, mimeType, ... }
}

export async function fileToBase64(file) {
  const buf = await file.arrayBuffer();
  let bin = '';
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
