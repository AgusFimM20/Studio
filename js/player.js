// Reproductor unificado: usa el audio con voz natural si está descargado y, si no, la voz del dispositivo.
import * as tts from './tts.js';

const audio = new Audio();
audio.preload = 'auto';
audio.setAttribute('playsinline', '');
let queue = [];      // [{ id, title }]
let pos = 0;
let mode = null;     // 'audio' | 'tts' | null
let title = '';
let playing = false;
let rate = 1;
let hooks = { getBlob: async () => null, hasBlob: () => false, getSegments: () => [], onItem: () => {} };
const listeners = new Set();
let url = null;

// iPhone: el audio solo arranca si se habilita dentro del toque del usuario.
const SILENCIO = 'data:audio/wav;base64,UklGRkQDAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YSADAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==';
let unlocked = false;
export function unlock() {
  try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (e) {}
  if (unlocked) return;
  unlocked = true;
  try { audio.src = SILENCIO; const p = audio.play(); if (p && p.then) p.then(() => audio.pause()).catch(() => {}); } catch (e) {}
  tts.unlock();
}

export function configure(h) { hooks = { ...hooks, ...h }; }
export function onChange(f) { listeners.add(f); return () => listeners.delete(f); }
// La voz del iPhone se corta con la pantalla apagada: mientras suena, se mantiene la pantalla prendida.
let wake = null;
async function keepAwake(on) {
  try {
    if (on && !wake && 'wakeLock' in navigator && document.visibilityState === 'visible') { wake = await navigator.wakeLock.request('screen'); wake.addEventListener('release', () => { wake = null; }); }
    if (!on && wake) { await wake.release(); wake = null; }
  } catch (e) { wake = null; }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && playing && mode === 'tts') keepAwake(true); });

function emit() { keepAwake(playing && mode === 'tts'); for (const f of listeners) try { f(status()); } catch (e) {} }

export function status() {
  const t = tts.status();
  const cur = queue[pos];
  let progress = 0;
  if (mode === 'audio' && audio.duration) progress = audio.currentTime / audio.duration;
  if (mode === 'tts' && t.total) progress = t.idx / t.total;
  return {
    playing, title, mode, pos, total: queue.length, item: cur ? cur.title : '',
    natural: mode === 'audio', progress,
    time: mode === 'audio' ? audio.currentTime : 0, dur: mode === 'audio' ? audio.duration || 0 : 0,
    line: mode === 'tts' ? (t.kind === 'pregunta' ? 'Pregunta: ' : '') + (t.text || '') : '',
    voice: t.voice,
  };
}

export function setRate(r) { rate = r; audio.playbackRate = r; tts.setOptions({ rate: r }); }

function media() {
  if (!('mediaSession' in navigator)) return;
  const cur = queue[pos];
  try {
    navigator.mediaSession.metadata = new MediaMetadata({ title: cur ? cur.title : title, artist: 'Studio', album: title });
    navigator.mediaSession.setActionHandler('play', () => toggle(true));
    navigator.mediaSession.setActionHandler('pause', () => toggle(false));
    navigator.mediaSession.setActionHandler('nexttrack', () => next(1));
    navigator.mediaSession.setActionHandler('previoustrack', () => next(-1));
    navigator.mediaSession.setActionHandler('seekbackward', () => seek(-15));
    navigator.mediaSession.setActionHandler('seekforward', () => seek(15));
  } catch (e) {}
}

async function startItem() {
  stopCurrent();
  if (pos >= queue.length) { playing = false; mode = null; emit(); return; }
  const cur = queue[pos];
  hooks.onItem(cur.id);
  // Sin audio descargado: arrancar la voz del dispositivo enseguida, sin esperas (iPhone lo exige).
  if (!hooks.hasBlob(cur.id)) {
    mode = 'tts';
    tts.setOptions({ rate });
    tts.play(cur.title, hooks.getSegments(cur.id));
    media(); emit();
    return;
  }
  const blob = await hooks.getBlob(cur.id);
  if (!playing) return;
  if (blob) {
    mode = 'audio';
    url = URL.createObjectURL(blob);
    audio.src = url;
    audio.playbackRate = rate;
    try { await audio.play(); } catch (e) { playing = false; emit(); }
  } else {
    mode = 'tts';
    tts.setOptions({ rate });
    tts.play(cur.title, hooks.getSegments(cur.id));
  }
  media();
  emit();
}

function stopCurrent() {
  try { audio.pause(); } catch (e) {}
  if (url) { URL.revokeObjectURL(url); url = null; }
  tts.stop(false);
}

audio.addEventListener('ended', () => { if (playing) { pos++; startItem(); } });
audio.addEventListener('timeupdate', () => emit());
tts.onChange((s) => {
  if (mode !== 'tts') return;
  if (playing && !s.playing && s.total && s.idx >= s.total) { pos++; startItem(); return; }
  emit();
});

// items: [{ id, title }]
export function play(name, items, start = 0) {
  title = name; queue = items; pos = start; playing = true;
  startItem();
}

export function toggle(force) {
  const want = force === undefined ? !playing : force;
  if (!queue.length) return;
  if (want === playing) return;
  playing = want;
  if (mode === 'audio') { if (want) audio.play().catch(() => {}); else audio.pause(); }
  else if (mode === 'tts') tts.toggle();
  else if (want) startItem();
  emit();
}

export function next(n) {
  if (!queue.length) return;
  if (mode === 'tts' && Math.abs(n) === 1 && false) return;
  pos = Math.max(0, Math.min(queue.length - 1, pos + n));
  playing = true;
  startItem();
}

export function seek(sec) {
  if (mode === 'audio') audio.currentTime = Math.max(0, Math.min((audio.duration || 0), audio.currentTime + sec));
  else if (mode === 'tts') tts.skip(sec > 0 ? 1 : -1);
  emit();
}

export function stop() {
  playing = false; stopCurrent(); queue = []; pos = 0; mode = null; title = ''; emit();
}
