// Cliente de la API de Gemini desde el navegador. La clave queda solo en el dispositivo.
const BASE = 'https://generativelanguage.googleapis.com';
const FALLBACK_MODELS = ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-2.5-flash-lite'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

export async function generate(settings, { parts, system, json = false, temperature = 0.4, onWait }) {
  const key = settings.geminiKey;
  if (!key) throw new GeminiError('Falta la clave de Gemini. Cargala en Más › Ajustes.', 0);
  const models = [settings.geminiModel, ...FALLBACK_MODELS].filter((m, i, a) => m && a.indexOf(m) === i);
  let lastErr;
  for (const model of models) {
    try {
      const body = {
        contents: [{ role: 'user', parts }],
        generationConfig: { temperature, ...(json ? { responseMimeType: 'application/json' } : {}) },
      };
      if (system) body.systemInstruction = { parts: [{ text: system }] };
      const res = await call(key, `/v1beta/models/${model}:generateContent`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      }, 6, onWait);
      const data = await res.json();
      const text = ((data.candidates || [])[0]?.content?.parts || []).map((p) => p.text || '').join('');
      if (!text) throw new GeminiError('Gemini devolvió una respuesta vacía.', 0);
      if (!json) return text;
      return parseJSON(text);
    } catch (e) {
      lastErr = e;
      if (e.status === 404 || e.status === 403 || e.status === 429) continue;
      throw e;
    }
  }
  throw lastErr;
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
