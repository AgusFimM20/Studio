// Almacenamiento local en IndexedDB (clave-valor). Todo queda en el dispositivo.
const DB_NAME = 'studio';
const STORE = 'kv';
let dbp = null;

function db() {
  if (!dbp) {
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbp;
}

async function tx(mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(STORE, mode);
    const s = t.objectStore(STORE);
    const r = fn(s);
    t.oncomplete = () => resolve(r && 'result' in r ? r.result : undefined);
    t.onerror = () => reject(t.error);
  });
}

export const kv = {
  get: (k) => tx('readonly', (s) => s.get(k)),
  set: (k, v) => tx('readwrite', (s) => s.put(v, k)),
  del: (k) => tx('readwrite', (s) => s.delete(k)),
  keys: () => tx('readonly', (s) => s.getAllKeys()),
};

// Estado de la app en memoria, persistido en bloques.
export const state = {
  progress: {},   // temaId -> { estado: 'pendiente'|'visto'|'aprendido', vistoEn, aprendidoEn }
  srs: {},        // itemId -> tarjeta FSRS
  history: [],    // { t, tipo, temaId, itemId, ok, nota }
  extra: {},      // temaId -> [{ id, src:'ia'|'material'|'nota', titulo, md, fecha }]
  extraItems: {}, // temaId -> { tarjetas:[], quiz:[], oral:[] } agregados por IA
  audios: {},     // temaId -> { fecha, dur, size, estilo } (los blobs van aparte, en 'audio:<id>')
  sprints: [],    // [{ id, inicio, fin, objetivo, temas:[], cerrado, retro, t }]
  tomb: {},
  tests: {},     // tests sin terminar: key -> estado       // ids borrados (para que la sincronización no los reviva)
  settings: { geminiKey: '', geminiModel: '', voice: '', rate: 1, pausas: false, audioEstilo: 'narrador', vozA: 'Kore', vozB: 'Puck', groqKey: '', openrouterKey: '', sbUrl: '', sbAnon: '', sbEmail: '' },
};

const BLOCKS = ['progress', 'srs', 'history', 'extra', 'extraItems', 'audios', 'sprints', 'tomb', 'tests', 'settings'];

export async function loadState() {
  for (const b of BLOCKS) {
    try {
      const v = await kv.get(b);
      if (v !== undefined) state[b] = b === 'settings' ? { ...state.settings, ...v } : v;
    } catch (e) { console.warn('No se pudo leer', b, e); }
  }
  try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (e) {}
}

const pending = new Set();
let timer = null;
export async function flush() {
  clearTimeout(timer);
  const list = [...pending];
  pending.clear();
  for (const b of list) {
    try { await kv.set(b, state[b]); } catch (e) { console.warn('No se pudo guardar', b, e); }
  }
}
export function save(block) {
  pending.add(block);
  clearTimeout(timer);
  timer = setTimeout(flush, 150);
}
// Guardar enseguida si la app se cierra o pasa a segundo plano.
addEventListener('pagehide', () => { flush(); });
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });

export function exportBackup() {
  const data = {};
  for (const b of BLOCKS) data[b] = state[b];
  data.settings = { ...state.settings, geminiKey: '', groqKey: '', openrouterKey: '' };
  return { app: 'studio', version: 2, fecha: new Date().toISOString(), data };
}

export async function importBackup(obj) {
  if (!obj || obj.app !== 'studio' || !obj.data) throw new Error('El archivo no es un respaldo de Studio.');
  const keep = { geminiKey: state.settings.geminiKey, groqKey: state.settings.groqKey, openrouterKey: state.settings.openrouterKey };
  for (const b of BLOCKS) {
    if (obj.data[b] !== undefined) state[b] = b === 'settings' ? { ...state.settings, ...obj.data[b] } : obj.data[b];
  }
  for (const k of Object.keys(keep)) state.settings[k] = state.settings[k] || keep[k];
  for (const b of BLOCKS) await kv.set(b, state[b]);
}
