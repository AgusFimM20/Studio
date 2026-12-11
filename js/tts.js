// Lectura en voz alta con las voces del dispositivo (funciona sin internet).
const synth = window.speechSynthesis;
let voices = [];
let queue = [];        // [{ text, pause, kind }]
let idx = 0;
let playing = false;
let pauseTimer = null;
let listeners = new Set();
let opts = { voice: '', rate: 1 };
let current = { title: '', total: 0 };

function loadVoices() {
  if (!synth) return [];
  voices = synth.getVoices().filter((v) => /^es/i.test(v.lang));
  return voices;
}
if (synth) {
  loadVoices();
  synth.onvoiceschanged = () => { loadVoices(); emit(); };
}

export function supported() { return !!synth; }

// Debe llamarse dentro de un toque del usuario: en iPhone habilita la voz para después.
export function unlock() {
  if (!synth) return;
  try { synth.resume(); const u = new SpeechSynthesisUtterance(' '); u.volume = 0; u.lang = 'es-AR'; synth.speak(u); } catch (e) {}
}
export function listVoices() { return loadVoices(); }

const PREF = ['es-AR', 'es-UY', 'es-419', 'es-US', 'es-MX', 'es-CO', 'es-CL', 'es-ES'];
function pickVoice() {
  const all = loadVoices();
  if (opts.voice) {
    const v = all.find((x) => x.voiceURI === opts.voice || x.name === opts.voice);
    if (v) return v;
  }
  for (const p of PREF) {
    const v = all.find((x) => x.lang.replace('_', '-').toLowerCase() === p.toLowerCase());
    if (v) return v;
  }
  return all[0] || null;
}

function emit() { for (const f of listeners) try { f(status()); } catch (e) {} }
export function onChange(f) { listeners.add(f); return () => listeners.delete(f); }

export function status() {
  return { playing, idx, total: queue.length, title: current.title, kind: queue[idx] && queue[idx].kind, text: queue[idx] && queue[idx].text, voice: (pickVoice() || {}).name || '' };
}

export function setOptions(o) { opts = { ...opts, ...o }; }

function split(text) {
  const parts = String(text).replace(/\s+/g, ' ').match(/[^.!?¿¡;:]+[.!?;:]*|[¿¡][^?!]+[?!]/g) || [text];
  const out = [];
  let buf = '';
  for (const p of parts) {
    if ((buf + ' ' + p).length > 220 && buf) { out.push(buf.trim()); buf = p; } else buf += ' ' + p;
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}

// segments: [{ text, pause (seg), kind }]
export function play(title, segments) {
  stop(false);
  current.title = title;
  queue = [];
  for (const s of segments) {
    const chunks = split(s.text || '');
    if (!String(s.text || '').trim()) { if (queue.length) queue[queue.length - 1].pause = (queue[queue.length - 1].pause || 0) + (s.pause || 0); continue; }
    chunks.forEach((c, i) => queue.push({ text: c, kind: s.kind || 'texto', pause: i === chunks.length - 1 ? (s.pause || 0) : 0 }));
  }
  idx = 0;
  playing = true;
  if (synth && (synth.speaking || synth.pending)) { synth.cancel(); setTimeout(speakCurrent, 120); } else speakCurrent();
  emit();
}

function speakCurrent() {
  if (!playing || !synth) return;
  if (idx >= queue.length) { playing = false; emit(); return; }
  const item = queue[idx];
  try { synth.resume(); } catch (e) {}
  const u = new SpeechSynthesisUtterance(item.text);
  const v = pickVoice();
  if (v) { u.voice = v; u.lang = v.lang; } else u.lang = 'es-AR';
  u.rate = opts.rate || 1;
  u.onend = () => {
    if (!playing) return;
    const go = () => { idx++; emit(); speakCurrent(); };
    if (item.pause) { pauseTimer = setTimeout(go, item.pause * 1000); } else go();
  };
  u.onerror = (e) => { if (e.error === 'interrupted' || e.error === 'canceled') return; idx++; speakCurrent(); };
  synth.speak(u);
}

export function toggle() {
  if (!synth) return;
  if (playing) { playing = false; clearTimeout(pauseTimer); synth.cancel(); }
  else if (queue.length) { playing = true; if (idx >= queue.length) idx = 0; speakCurrent(); }
  emit();
}

export function skip(n) {
  if (!queue.length) return;
  clearTimeout(pauseTimer);
  idx = Math.max(0, Math.min(queue.length - 1, idx + n));
  if (synth) synth.cancel();
  if (playing) setTimeout(speakCurrent, 60);
  emit();
}

export function stop(notify = true) {
  playing = false;
  clearTimeout(pauseTimer);
  if (synth) synth.cancel();
  if (notify) { queue = []; idx = 0; current.title = ''; emit(); }
}
