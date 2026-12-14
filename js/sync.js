// Sincronización entre dispositivos con Supabase (cuenta gratuita del usuario).
import { state, kv, save } from './store.js';

export const SQL = `create table if not exists public.studio_data (
  user_id uuid primary key references auth.users(id) on delete cascade,
  data jsonb not null,
  updated_at timestamptz not null default now()
);
alter table public.studio_data enable row level security;
drop policy if exists "leer lo propio" on public.studio_data;
drop policy if exists "crear lo propio" on public.studio_data;
drop policy if exists "editar lo propio" on public.studio_data;
create policy "leer lo propio" on public.studio_data for select using (auth.uid() = user_id);
create policy "crear lo propio" on public.studio_data for insert with check (auth.uid() = user_id);
create policy "editar lo propio" on public.studio_data for update using (auth.uid() = user_id);
grant usage on schema public to authenticated;
grant select, insert, update on public.studio_data to authenticated;
grant select, update on public.studio_data to service_role;`;

let sb = null;
let sbKey = '';

function loadLib() {
  return new Promise((res, rej) => {
    if (window.supabase) return res();
    const s = document.createElement('script');
    s.src = './vendor/supabase.js'; s.onload = res; s.onerror = () => rej(new Error('No se pudo cargar Supabase'));
    document.head.appendChild(s);
  });
}

async function client() {
  const { sbUrl, sbAnon } = state.settings;
  if (!sbUrl || !sbAnon) throw new Error('Faltan la URL y la clave pública de Supabase.');
  await loadLib();
  const k = sbUrl + '|' + sbAnon;
  if (!sb || sbKey !== k) {
    sb = window.supabase.createClient(sbUrl.trim(), sbAnon.trim(), { auth: { persistSession: true, storageKey: 'studio-sb', autoRefreshToken: true } });
    sbKey = k;
  }
  return sb;
}

export async function user() {
  try { const c = await client(); const { data } = await c.auth.getUser(); return data.user || null; } catch (e) { return null; }
}

export async function signIn(email, password) {
  const c = await client();
  let { data, error } = await c.auth.signInWithPassword({ email, password });
  if (error && /invalid login|invalid credentials/i.test(error.message)) {
    const r = await c.auth.signUp({ email, password });
    if (r.error) throw new Error(r.error.message);
    if (!r.data.session) return { needsConfirm: true };
    return { user: r.data.user };
  }
  if (error) throw new Error(/confirm/i.test(error.message) ? 'Falta confirmar el email: abrí el link que te mandó Supabase y volvé a entrar.' : error.message);
  return { user: data.user };
}

export async function signOut() { const c = await client(); await c.auth.signOut(); }

async function snapshot() {
  return {
    progress: state.progress, srs: state.srs, history: state.history, extra: state.extra, extraItems: state.extraItems,
    sprints: state.sprints || [], tomb: state.tomb || {}, tests: state.tests || {}, materias: (await kv.get('materias')) || [],
    prefs: { fechas: state.settings.fechas || {}, rate: state.settings.rate, pausas: state.settings.pausas, materia: state.settings.materia, archivadas: state.settings.archivadas || [], matEstado: state.settings.matEstado || {}, cursada: state.settings.cursada || {} },
  };
}

const newer = (a, b, f) => ((a && f(a)) || 0) >= ((b && f(b)) || 0) ? a : b;

function mergeMap(a = {}, b = {}, f) {
  const out = { ...a };
  for (const k of Object.keys(b)) out[k] = k in a ? newer(a[k], b[k], f) : b[k];
  return out;
}

function mergeLists(a = {}, b = {}, tomb = {}) {
  const out = {};
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const seen = new Map();
    for (const it of [...(a[k] || []), ...(b[k] || [])]) if (it && !tomb[it.id] && !seen.has(it.id)) seen.set(it.id, it);
    out[k] = [...seen.values()];
  }
  return out;
}

function mergeItems(a = {}, b = {}) {
  const out = {};
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const r = {};
    for (const kind of ['tarjetas', 'quiz', 'oral']) {
      const seen = new Map();
      for (const it of [...((a[k] || {})[kind] || []), ...((b[k] || {})[kind] || [])]) if (it && !seen.has(it.id)) seen.set(it.id, it);
      r[kind] = [...seen.values()];
    }
    out[k] = r;
  }
  return out;
}

export function merge(L, R) {
  const tomb = { ...(L.tomb || {}), ...(R.tomb || {}) };
  const hist = new Map();
  for (const h of [...(L.history || []), ...(R.history || [])]) hist.set(`${h.t}|${h.itemId}|${h.tipo}`, h);
  const byId = (x, y, f) => { const m = new Map(); for (const it of [...(x || []), ...(y || [])]) { const prev = m.get(it.id); m.set(it.id, prev ? newer(prev, it, f) : it); } return [...m.values()]; };
  return {
    progress: mergeMap(L.progress, R.progress, (p) => p.t || p.aprendidoEn || p.vistoEn || 0),
    srs: mergeMap(L.srs, R.srs, (c) => c.last || 0),
    history: [...hist.values()].sort((a, b) => a.t - b.t).slice(-5000),
    extra: mergeLists(L.extra, R.extra, tomb),
    extraItems: mergeItems(L.extraItems, R.extraItems),
    sprints: byId(L.sprints, R.sprints, (s) => s.t || 0),
    tests: (() => { const o = { ...(R.tests || {}) }; for (const [k, v] of Object.entries(L.tests || {})) if (!o[k] || (v.t || 0) >= (o[k].t || 0)) o[k] = v; return o; })(),
    materias: byId(L.materias, R.materias, (m) => m.t || 0).filter((m) => !tomb[m.id]),
    tomb,
    prefs: { ...(R.prefs || {}), ...(L.prefs || {}), fechas: { ...((R.prefs || {}).fechas || {}), ...((L.prefs || {}).fechas || {}) }, matEstado: mergeMap((L.prefs || {}).matEstado, (R.prefs || {}).matEstado, (x) => x.t || 0), cursada: mergeMap((L.prefs || {}).cursada, (R.prefs || {}).cursada, (x) => x.t || 0) },
  };
}

export async function syncNow() {
  const c = await client();
  const { data: ud } = await c.auth.getUser();
  if (!ud.user) throw new Error('Iniciá sesión para sincronizar.');
  const { data: row, error } = await c.from('studio_data').select('data, updated_at').eq('user_id', ud.user.id).maybeSingle();
  if (error) throw new Error(/relation|does not exist|schema cache/i.test(error.message) ? 'Falta crear la tabla en Supabase (copiá el SQL de Ajustes).' : /permission denied/i.test(error.message) ? 'Supabase no dio permiso sobre la tabla. Corré de nuevo el SQL de Ajustes (incluye los permisos).' : error.message);
  const local = await snapshot();
  const merged = row ? merge(local, row.data) : local;
  // Aplicar localmente
  state.progress = merged.progress; state.srs = merged.srs; state.history = merged.history;
  state.extra = merged.extra; state.extraItems = merged.extraItems; state.sprints = merged.sprints; state.tomb = merged.tomb; state.tests = merged.tests || {};
  state.settings.fechas = merged.prefs.fechas || {};
  if (merged.prefs.archivadas) state.settings.archivadas = merged.prefs.archivadas;
  if (merged.prefs.matEstado) state.settings.matEstado = merged.prefs.matEstado;
  if (merged.prefs.cursada) state.settings.cursada = merged.prefs.cursada;
  ['progress', 'srs', 'history', 'extra', 'extraItems', 'sprints', 'tomb', 'tests', 'settings'].forEach(save);
  await kv.set('materias', merged.materias);
  const up = await c.from('studio_data').upsert({ user_id: ud.user.id, data: merged, updated_at: new Date().toISOString() });
  if (up.error) throw new Error(up.error.message);
  state.settings.lastSync = Date.now(); save('settings');
  return { pulled: !!row };
}
