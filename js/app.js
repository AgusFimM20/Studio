import { state, loadState, save, exportBackup, importBackup, kv } from './store.js';
import { review, isDue, nextLabel, retrievability } from './fsrs.js';
import { md, esc, plain } from './md.js';
import { I, STATUS_ICON } from './icons.js';
import * as tts from './tts.js';
import * as G from './gemini.js';
import * as player from './player.js';
import * as sync from './sync.js';
import { DIAGRAMS, renderDiagram } from './diagrams.js';

export const VERSION = '0.9.3';
const $ = (sel, el = document) => el.querySelector(sel);
const view = $('#view');

// ---------- Datos de las materias ----------
let MATERIAS = [];      // [{ id, nombre, unidades:[{ id, num, nombre, temas:[...] }], examen }]
const TEMAS = new Map(); // temaId -> { tema, unidad, materia }

async function loadContent() {
  MATERIAS = [];
  try {
    const idx = await (await fetch('./content/index.json')).json();
    for (const f of idx.materias) {
      try { MATERIAS.push(await (await fetch('./content/' + f)).json()); } catch (e) { console.warn('No se pudo cargar', f, e); }
    }
  } catch (e) { console.warn('Sin índice de contenido', e); }
  const propias = (await kv.get('materias')) || [];
  MATERIAS.push(...propias);
  TEMAS.clear();
  for (const m of MATERIAS) for (const u of m.unidades) for (const t of u.temas) TEMAS.set(t.id, { tema: t, unidad: u, materia: m });
}

// Estado de cada materia: activa, pendiente (desaprobada, a retomar), aprobada o archivada (estas dos son cerradas).
const archivadas = () => state.settings.archivadas || [];
function estadoMat(id) { const x = (state.settings.matEstado || {})[id]; return x ? x.e : archivadas().includes(id) ? 'archivada' : 'activa'; }
function setEstadoMat(id, e, extra = {}) {
  const me = state.settings.matEstado || {};
  me[id] = { e, ...extra, t: Date.now() };
  state.settings.matEstado = me;
  state.settings.archivadas = archivadas().filter((x) => x !== id);
  if (e === 'aprobada' || e === 'archivada') { if (state.settings.materia === id) state.settings.materia = visibles()[0]?.id; }
  save('settings');
}
const activas = () => MATERIAS.filter((m) => estadoMat(m.id) === 'activa');
const pendientesMat = () => MATERIAS.filter((m) => estadoMat(m.id) === 'pendiente');
const cerradas = () => MATERIAS.filter((m) => ['aprobada', 'archivada'].includes(estadoMat(m.id)));
const visibles = () => [...activas(), ...pendientesMat()];
const DIAS = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
const cursada = (id) => ((state.settings.cursada || {})[id] || {}).dias || [];

function selectorMaterias() {
  const act = visibles();
  const cur = materiaActual();
  if (act.length < 2) return '';
  return `<div class="filters">${act.map((m) => `<button class="fbtn ${m.id === cur?.id ? 'on' : ''}" data-act="materia-go" data-id="${m.id}">${esc(m.nombre.length > 28 ? m.nombre.slice(0, 26) + '…' : m.nombre)}</button>`).join('')}<a class="fbtn" href="#/materias" style="display:inline-flex;align-items:center">Todas</a></div>`;
}

function materiaActual() {
  const vs = visibles();
  return vs.find((m) => m.id === state.settings.materia) || vs[0];
}
function temasDe(m) { return m ? m.unidades.flatMap((u) => u.temas) : []; }

function items(temaId) {
  const { tema } = TEMAS.get(temaId) || {};
  const x = state.extraItems[temaId] || {};
  const tarjetas = [...(tema?.tarjetas || []).map((c, i) => ({ ...c, id: `${temaId}:t${i}` })), ...(x.tarjetas || [])];
  const quiz = [...(tema?.quiz || []).map((c, i) => ({ ...c, id: `${temaId}:q${i}` })), ...(x.quiz || [])];
  const oral = [...(tema?.oral || []).map((c, i) => ({ ...c, id: `${temaId}:o${i}` })), ...(x.oral || [])];
  return { tarjetas, quiz, oral };
}

// ---------- Estado de cada tema ----------
function estado(temaId) { return (state.progress[temaId] || {}).estado || 'pendiente'; }

function setEstado(temaId, est, auto = false) {
  const p = state.progress[temaId] || {};
  if (auto && (p.estado === 'aprendido' || p.estado === 'visto')) return;
  p.estado = est;
  p.t = Date.now();
  if (est === 'visto' && !p.vistoEn) p.vistoEn = Date.now();
  if (est === 'aprendido') p.aprendidoEn = Date.now();
  state.progress[temaId] = p;
  save('progress');
}

function quizRatio(temaId, n = 6) {
  const h = state.history.filter((x) => x.temaId === temaId && (x.tipo === 'quiz' || x.tipo === 'oral' || x.tipo === 'rapido')).slice(-n);
  if (!h.length) return null;
  return h.reduce((a, x) => a + (x.ok ? 1 : 0), 0) / h.length;
}

function memoria(temaId) {
  const { tarjetas, oral } = items(temaId);
  const rs = [...tarjetas, ...oral].map((c) => state.srs[c.id]).filter((c) => c && c.last).map((c) => retrievability(c));
  if (!rs.length) return null;
  return rs.reduce((a, b) => a + b, 0) / rs.length;
}

function aRepasar(temaId) {
  if (estado(temaId) !== 'aprendido') return false;
  const q = quizRatio(temaId);
  const r = memoria(temaId);
  return (q !== null && q < 0.7) || (r !== null && r < 0.75);
}

function iconoTema(t) {
  const e = estado(t.id);
  if (e === 'aprendido') return aRepasar(t.id) ? STATUS_ICON.repasar : STATUS_ICON.aprendido;
  if (e === 'visto') return STATUS_ICON.visto;
  return t.enApuntes === false ? STATUS_ICON.falta : STATUS_ICON.pendiente;
}

// Prioridad para estudiar: más alto = estudiar antes.
function prioridad(t) {
  const e = estado(t.id);
  let p = e === 'pendiente' ? 3 : e === 'visto' ? 2 : 0;
  if (aRepasar(t.id)) p += 2.5;
  const q = quizRatio(t.id);
  if (q !== null) p += (1 - q) * 2;
  return p;
}

function counts(m) {
  const c = { aprendido: 0, visto: 0, pendiente: 0, repasar: 0, total: 0 };
  for (const t of temasDe(m)) { c[estado(t.id)]++; c.total++; if (aRepasar(t.id)) c.repasar++; }
  return c;
}

function diasHasta(fecha) {
  if (!fecha) return null;
  const d = new Date(fecha + 'T09:00:00');
  return Math.ceil((d - new Date()) / 86400000);
}

function record(tipo, temaId, itemId, ok, nota) {
  state.history.push({ t: Date.now(), tipo, temaId, itemId, ok, nota });
  if (state.history.length > 5000) state.history = state.history.slice(-4000);
  save('history');
}

// ---------- Utilidades de interfaz ----------
function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), ms);
}

function shuffle(a) { const b = [...a]; for (let i = b.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [b[i], b[j]] = [b[j], b[i]]; } return b; }

function weightedPick(list, n, weight) {
  const pool = list.map((x) => ({ x, w: Math.max(0.05, weight(x)) }));
  const out = [];
  while (out.length < n && pool.length) {
    const total = pool.reduce((a, p) => a + p.w, 0);
    let r = Math.random() * total;
    let i = 0;
    for (; i < pool.length; i++) { r -= pool[i].w; if (r <= 0) break; }
    out.push(pool.splice(Math.min(i, pool.length - 1), 1)[0].x);
  }
  return out;
}

const fechaLarga = () => new Date().toLocaleDateString('es-AR', { weekday: 'long', day: 'numeric', month: 'long' }).replace(/^./, (c) => c.toUpperCase());

// ---------- Actualización de la app ----------
let swReg = null;
let updateReady = false;

async function registerSW() {
  if (!('serviceWorker' in navigator)) return;
  try {
    swReg = await navigator.serviceWorker.register('./sw.js');
    const watch = (w) => {
      if (!w) return;
      w.addEventListener('statechange', () => { if (w.state === 'installed' && navigator.serviceWorker.controller) { updateReady = true; renderTop(); } });
    };
    if (swReg.waiting && navigator.serviceWorker.controller) updateReady = true;
    swReg.addEventListener('updatefound', () => watch(swReg.installing));
    let reloading = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (!reloading) { reloading = true; location.reload(); } });
    setInterval(() => swReg.update().catch(() => {}), 30 * 60 * 1000);
    swReg.update().catch(() => {});
  } catch (e) { console.warn('SW', e); }
}

async function checkUpdate() {
  if (!navigator.onLine) { toast('Sin conexión: no se puede buscar una versión nueva.'); return; }
  const btn = $('[data-act="update"]');
  if (btn) btn.classList.add('spin');
  try {
    if (swReg) {
      await swReg.update();
      await new Promise((r) => setTimeout(r, 1500));
      const w = swReg.waiting || swReg.installing;
      if (w) {
        toast('Instalando la versión nueva...');
        if (w.state === 'installed') w.postMessage({ type: 'SKIP_WAITING' });
        else w.addEventListener('statechange', () => { if (w.state === 'installed') w.postMessage({ type: 'SKIP_WAITING' }); });
        return;
      }
    }
    toast(`Ya tenés la última versión (v${VERSION}).`);
  } catch (e) {
    toast('No se pudo buscar la actualización.');
  } finally { if (btn) btn.classList.remove('spin'); }
}

// ---------- Marco: barra superior, pestañas, menú lateral ----------
const TABS = [
  { r: 'hoy', n: 'Hoy', i: I.home },
  { r: 'temario', n: 'Temario', i: I.list },
  { r: 'practicar', n: 'Practicar', i: I.cards },
  { r: 'escuchar', n: 'Escuchar', i: I.head },
  { r: 'mas', n: 'Más', i: I.more },
];
let top = { kicker: '', title: '', back: null };

function renderTop() {
  const online = navigator.onLine;
  const actions = `<div class="t-right">
      <a class="iconbtn" href="#/buscar" aria-label="Buscar temas y palabras">${I.search}</a>
      <span class="chip ${online ? 'ok' : 'off'}">${online ? 'Offline listo' : 'Sin conexión'}</span>
      <button class="iconbtn" data-act="update" aria-label="${updateReady ? 'Actualizar: hay una versión nueva' : 'Buscar actualización'}">${I.refresh}${updateReady ? '<span class="dot"></span>' : ''}</button>
    </div>`;
  const flecha = (href, lbl, d, id) => href ? `<a class="navarrow" href="${href}" aria-label="${lbl}" data-act="leer-sig" data-id="${id}">${d ? I.back.replace('m15 18-6-6 6-6', 'm9 18 6-6-6-6') : I.back}</a>` : '<span class="navarrow off" aria-hidden="true"></span>';
  const titles = `<div class="t-left grow">
        ${top.kicker ? `<span class="t-kicker">${esc(top.kicker)}</span>` : ''}
        ${top.nav ? `<div class="row" style="gap:10px;align-items:center">${flecha(top.nav.prev, 'Tema anterior', 0, top.nav.id)}<h1 class="grow" style="${top.small ? 'font-size:23px' : ''}">${esc(top.title)}</h1>${flecha(top.nav.next, top.nav.nextLbl, 1, top.nav.id)}</div>` : `<h1 style="${top.small ? 'font-size:23px' : ''}">${esc(top.title)}</h1>`}
      </div>`;
  $('#topbar').classList.toggle('two', !!top.back);
  $('#topbar').innerHTML = top.back
    ? `<div class="row" style="justify-content:space-between;width:100%"><a class="back" href="${top.back}" aria-label="Volver">${I.back}</a>${actions}</div>${titles}`
    : `${titles}${actions}`;
}

function renderNav(route) {
  const base = route.split('/')[0];
  const map = { buscar: 'temario', escrito: 'practicar', rapido: 'practicar', resumen: 'temario', leer: 'temario', materias: 'mas', graficos: 'practicar', tema: 'temario', quiz: 'practicar', repaso: 'practicar', oral: 'practicar', feynman: 'practicar', ensayo: 'temario', sprint: 'hoy', cargar: 'mas', ajustes: 'mas', materia: 'mas' };
  const cur = map[base] || base;
  $('#tabbar').innerHTML = TABS.map((t) => `<a href="#/${t.r}" class="${cur === t.r ? 'on' : ''}">${t.i}${t.n}</a>`).join('');
  $('#sidebar').innerHTML = `<span class="brand">Studio</span>
    <nav>${TABS.map((t) => `<a href="#/${t.r}" class="${cur === t.r ? 'on' : ''}">${t.i}${t.r === 'mas' ? 'Material y ajustes' : t.n}</a>`).join('')}</nav>
    <div class="col">
      <span class="kicker" style="padding:0 10px">Materias</span>
      ${visibles().map((m) => { const c = counts(m); return `<a href="#/hoy" data-act="materia" data-id="${m.id}" style="padding:8px 10px;border-radius:10px;display:flex;flex-direction:column;gap:6px;${m.id === materiaActual()?.id ? 'background:var(--bg)' : ''}">
        <span style="font-size:14px;font-weight:600">${esc(m.nombre)}</span>
        <span class="pbar"><i style="width:${c.total ? (c.aprendido / c.total) * 100 : 0}%;background:var(--ok)"></i><i style="width:${c.total ? (c.visto / c.total) * 100 : 0}%;background:var(--accent)"></i></span></a>`; }).join('')}
      <a href="#/materias" class="small" style="padding:6px 10px;color:var(--accent);font-weight:600">Gestionar materias</a>
    </div>`;
}

// ---------- Router ----------
let cleanup = null;
let session = null; // sesión de práctica en curso

async function route() {
  const hash = location.hash.replace(/^#\/?/, '') || 'hoy';
  const [name, ...rest] = hash.split('/');
  if (cleanup) { try { cleanup(); } catch (e) {} cleanup = null; }
  if (grab && ['grabando', 'pie', 'preparando'].includes(grab.estado) && !location.hash.startsWith(`#/grabar/${grab.id}`)) grabarFin();
  if (rapida && !location.hash.startsWith(`#/grabar/${rapida.id}`)) { const r = rapida; r.estado = 'fin'; clearInterval(r.timer); try { r.sr.abort(); } catch (e) {} rapida = null; }
  top = { kicker: '', title: '', back: null };
  let fn = ROUTES[name] || ROUTES.hoy;
  if (!materiaActual() && !['mas', 'materias', 'materia', 'ajustes', 'tema', 'buscar', 'proponer', 'importar'].includes(name)) fn = ROUTES.sinMaterias;
  view.innerHTML = '';
  await fn(...rest.map(decodeURIComponent));
  renderTop();
  renderNav(hash);
  renderPlayer();
  window.scrollTo(0, 0);
  if (name === 'tema' && sessionStorage.getItem('resaltar')) { const q = sessionStorage.getItem('resaltar'); sessionStorage.removeItem('resaltar'); resaltarEnVista(q); }
}

// ---------- Vistas ----------
const ROUTES = {};

// Al abrir un tema vacío con IA disponible, se genera solo.
function autoGenerarTema(id) {
  const ref = TEMAS.get(id);
  if (!ref || !hayIA() || generando.has(id) || bloquesTema(ref.tema).length || (state.extra[id] || []).length) return;
  generarUno(id, (sec, prov) => { const o = $('#gen-out'); if (o) o.textContent = prov ? `Probando con ${prov}...` : `Límite gratuito de la IA: sigo en ${sec} s...`; })
    .then(() => { if (location.hash === `#/tema/${id}`) route(); })
    .catch((e) => { const o = $('#gen-out'); if (o) o.textContent = 'No se pudo generar: ' + e.message; });
  setTimeout(() => { const o = $('#gen-out'); if (o && !o.textContent) o.textContent = 'Generando el contenido de este tema...'; }, 0);
}

ROUTES.hoy = () => {
  const m = materiaActual();
  top = { kicker: fechaLarga(), title: 'Hoy' };
  if (!m) { view.innerHTML = `<div class="empty">No hay materias cargadas.</div>`; return; }
  const c = counts(m);
  const dias = diasHasta(m.examen?.fecha);
  const due = dueCards(m).slice(0, 40);
  const faltan = temasDe(m).filter((t) => estado(t.id) !== 'aprendido' || aRepasar(t.id)).length;
  const porDia = dias && dias > 0 ? Math.min(10, Math.max(2, Math.ceil(faltan / dias))) : 4;
  const sp = sprintActivo(m);
  const pool = sp ? temasDe(m).filter((t) => sp.temas.includes(t.id)) : temasDe(m);
  const plan = [...pool].filter((t) => estado(t.id) !== 'aprendido' || aRepasar(t.id)).sort((a, b) => prioridad(b) - prioridad(a)).slice(0, porDia);
    const ls = state.settings.lastSync;
  const hace = ls ? (() => { const mi = Math.round((Date.now() - ls) / 60000); return mi < 1 ? 'recién' : mi < 60 ? `hace ${mi} min` : mi < 1440 ? `hace ${Math.round(mi / 60)} h` : new Date(ls).toLocaleDateString('es-AR'); })() : 'nunca';
  view.innerHTML = `
    ${state.settings.sbUrl || state.settings.geminiKey ? `<div class="card col" style="padding:10px 12px 12px 14px;gap:10px">${state.settings.sbUrl ? `<div class="row" style="gap:10px"><span class="small muted grow" id="sync-hoy">Sincronizado ${hace}</span><button class="btn sm" data-act="sb-sync-hoy">${I.refresh} Sincronizar ahora</button></div>` : ''}${barraIA()}</div>` : ''}
    ${selectorMaterias()}
    ${temasVacios(m).length ? `<section class="card col" style="gap:8px"><b>${temasVacios(m).length} de ${c.total} temas todavía sin contenido</b><span class="small gen-estado" style="color:var(--accent);line-height:1.45">${esc(genTodoEstado || (hayIA() ? 'Tocá Generar y se arma el resumen, las tarjetas y el quiz de cada tema. También se genera solo cuando abrís un tema.' : 'Para generar el contenido hace falta la clave de Gemini (Más, Ajustes).'))}</span>${genActivo[m.id] || !hayIA() ? '' : `<div class="btnrow"><button class="btn sm" data-act="gen-todo">${I.sparkle} Generar</button></div>`}</section>` : ''}
    ${testsPendientes().slice(0, 2).map((x) => `<div class="card row" style="padding:12px 14px"><span class="col grow" style="gap:2px"><b style="font-size:14px">${esc(nombreTest(x))} sin terminar</b><span class="small muted">Vas por la pregunta ${x.i + 1} de ${x.list.length} · ${x.ok} bien</span></span><a class="btn sm" href="${x.key}">Seguir</a><button class="btn ghost sm" data-act="descartar-test" data-key="${esc(x.key)}" aria-label="Descartar" style="width:40px;padding:0">${I.close}</button></div>`).join('')}
    <section class="card dark col" style="gap:12px">
      <div class="row" style="justify-content:space-between">
        <span class="kicker">${esc(m.tipo === 'autodidacta' ? 'Aprendizaje propio' + (m.examen?.fecha ? ' · meta' : '') : m.tipo === 'tesis' ? 'Defensa de tesis' : m.examen?.tipo === 'oral' ? 'Final oral' : 'Examen')}${dias !== null ? ` · ${dias > 1 ? `en ${dias} días` : dias === 1 ? 'mañana' : dias === 0 ? 'hoy' : 'ya pasó'}` : ''}</span>
        <span class="kicker">${c.total} temas</span>
      </div>
      <h2 style="font-size:21px">${esc(m.nombre)}</h2>
      <div class="pbar" style="background:#3A3E47;height:8px;border-radius:4px"><i style="width:${(c.aprendido / c.total) * 100}%;background:#4ED1A7"></i><i style="width:${(c.visto / c.total) * 100}%;background:#8E9BFF"></i></div>
      <div class="row small" style="gap:14px;color:#D5D9E0;flex-wrap:wrap"><span>${c.aprendido} aprendidos</span><span>${c.visto} vistos</span><span>${c.pendiente} pendientes</span>${c.repasar ? `<span style="color:#FFB27D">${c.repasar} a repasar</span>` : ''}</div>
    </section>

    <section class="card row">
      <div class="col grow" style="gap:3px">
        <span class="small muted" style="font-weight:500">Repaso espaciado</span>
        <span style="font-family:var(--head);font-size:21px;font-weight:600">${due.length ? `${due.length} tarjetas · ${Math.max(1, Math.round(due.length * 0.6))} min` : 'Al día'}</span>
        <span class="small" style="color:var(--warn);font-weight:600">${due.filter((x) => !state.srs[x.id]).length} nuevas · de a 40 por sesión</span>
      </div>
      <a class="btn" href="#/repaso">${due.length ? 'Empezar' : 'Repasar igual'}</a>
    </section>

    ${sp ? sprintCard(m, sp) : `<a class="card row" href="#/sprint" style="padding:12px 14px"><span class="playbtn">${I.list}</span><span class="col grow" style="gap:2px"><b style="font-size:14px">Armar un sprint</b><span class="small muted">Objetivo de unos días, tablero y retro al cierre</span></span></a>`}
${planHoyHTML(m, plan, porDia, dias)}

    <div class="grid2">
      <a class="tile" href="#/quiz/rapido">${I.bolt}<b>Quiz rápido</b><span>5 preguntas</span></a>
      <a class="tile" href="#/oral/final">${I.clock}<b>Simulacro de final</b><span>Oral · 6 preguntas</span></a>
      <a class="tile" href="#/feynman">${I.mic}<b>Explicalo vos</b><span>Método Feynman</span></a>
      <a class="tile" href="#/cargar">${I.plus}<b>Cargar material</b><span>Word, PDF, audio, video</span></a>
    </div>

    ${panelPregunta('')}
    <button class="card row" data-act="listen-review" style="text-align:left;padding:12px 14px">
      <span class="playbtn">${I.play}</span>
      <span class="col grow" style="gap:2px"><b style="font-size:14px">Escuchar un repaso de 20 min</b><span class="small muted">Temas flojos primero, con pausas para responder</span></span>
    </button>`;
};


ROUTES.sinMaterias = () => {
  top = { kicker: fechaLarga(), title: 'Hoy' };
  const c = cerradas();
  view.innerHTML = `<section class="card col" style="gap:10px"><b>No tenés materias activas</b><span class="small muted" style="line-height:1.5">${c.length ? `Tenés ${c.length} cerrada${c.length > 1 ? 's' : ''}. ` : ''}Agregá una materia nueva o reactivá una desde Materias.</span><div class="btnrow"><a class="btn ghost sm" href="#/materias">Ir a Materias</a><a class="btn ghost sm" href="#/materia">${I.plus} Nueva materia</a></div></section>
  <a class="card row" href="#/proponer" data-act="prop-nuevo"><span class="playbtn">${I.sparkle}</span><span class="col grow" style="gap:2px"><b>Elegí algo nuevo para aprender</b><span class="small muted">Unas preguntas rápidas y te propongo temas para estudiar por tu cuenta</span></span></a>`;
};

// Plan del día para todas las materias activas (y pendientes con fecha de examen).
function planMaterias() {
  const hoyD = new Date().getDay(), manD = (hoyD + 1) % 7;
  return visibles().map((m) => {
    const dias = diasHasta(m.examen?.fecha);
    const pend = estadoMat(m.id) === 'pendiente';
    const ts = temasDe(m).filter((t) => estado(t.id) !== 'aprendido' || aRepasar(t.id));
    const cd = cursada(m.id);
    const cursaHoy = cd.includes(hoyD), cursaMan = cd.includes(manD);
    const futura = dias !== null && dias >= 0;
    if (pend && !futura) return { m, fuera: true, pend, ts, dias };
    let score = futura ? 100 / (dias + 1) : 0.5;
    if (dias === 0) score += 1000;
    if (cursaMan) score += 3; if (cursaHoy) score += 1.5;
    score += ts.length / Math.max(1, temasDe(m).length);
    const cupo = !ts.length ? 0 : futura && dias > 0 ? Math.min(8, Math.max(1, Math.ceil(ts.length / dias))) : dias === 0 ? Math.min(6, ts.length) : cursaHoy || cursaMan ? 2 : 1;
    const cupoF = cursaMan && ts.length ? Math.max(cupo, Math.min(2, ts.length)) : cupo;
    const motivos = [];
    if (dias === 0) motivos.push(['warn', 'Rendís hoy']);
    else if (dias === 1) motivos.push(['warn', 'Rendís mañana']);
    else if (futura) motivos.push([dias <= 14 ? 'warn' : 'acc', `Rendís en ${dias} días`]);
    else motivos.push(['off', 'Sin fecha de examen']);
    if (cursaHoy) motivos.push(['acc', 'Hoy cursás']);
    if (cursaMan) motivos.push(['acc', 'Mañana cursás']);
    if (pend) motivos.push(['warn', 'Pendiente']);
    return { m, score, cupo: cupoF, motivos, ts: [...ts].sort((a, b) => prioridad(b) - prioridad(a)), dias, cursaHoy, cursaMan };
  }).sort((a, b) => (a.fuera ? 1 : 0) - (b.fuera ? 1 : 0) || (b.score || 0) - (a.score || 0));
}

function planHoyHTML(m, plan, porDia, dias) {
  const todas = planMaterias();
  const filtro = sessionStorage.getItem('plan-filtro') || 'todas';
  const enPlan = todas.filter((x) => !x.fuera);
  if (enPlan.length < 2) {
    const x = enPlan[0];
    return `<section class="col" style="gap:8px">
      <span class="kicker">Para hoy${dias && dias > 0 ? ` · ${porDia} temas por día para llegar ${m.tipo === 'autodidacta' ? 'a tu meta' : 'al examen'}` : ', según tu avance'}</span>
      ${x && (x.cursaHoy || x.cursaMan) ? `<div class="row" style="gap:6px;flex-wrap:wrap">${x.motivos.filter((k) => k[1].includes('cursás')).map(([c, t]) => `<span class="chip ${c}">${t}</span>`).join('')}</div>` : ''}
      <div class="card" style="padding:4px 0">
        ${plan.length ? '' : '<div class="empty">Todo aprendido. Hacé un simulacro para confirmarlo, o <a href="#/proponer" data-act="prop-nuevo" style="color:var(--accent);font-weight:600">elegí algo nuevo para aprender</a>.</div>'}${plan.map(filaTema).join('')}
      </div>
      ${pendientesSinFecha(todas)}
    </section>`;
  }
  const pasa = (x) => filtro === 'todas' || (filtro === 'cursada' ? x.cursaHoy || x.cursaMan : x.dias !== null && x.dias >= 0 && x.dias <= 14);
  const lista = enPlan.filter(pasa);
  const total = lista.reduce((a, x) => a + Math.min(x.cupo, x.ts.length), 0);
  return `<section class="col" style="gap:8px">
    <span class="kicker">Plan de hoy · ${enPlan.length} materias · ${total} temas</span>
    <div class="filters">${[['todas', 'Todas'], ['cursada', 'Curso hoy o mañana'], ['examen', 'Examen en 14 días']].map(([k, n]) => `<button class="fbtn ${filtro === k ? 'on' : ''}" data-act="plan-filtro" data-v="${k}">${n}</button>`).join('')}</div>
    ${lista.length ? lista.map((x, k) => `<section class="card col" style="gap:8px;padding:12px 0 4px">
      <div class="row" style="padding:0 16px;gap:8px"><span class="col grow" style="gap:6px"><b style="font-size:15px">${k === 0 ? 'Primero: ' : ''}${esc(x.m.nombre)}</b><span class="row" style="gap:6px;flex-wrap:wrap">${x.motivos.map(([c, t]) => `<span class="chip ${c}" style="height:24px">${t}</span>`).join('')}</span></span>${x.m.id === m.id ? '' : `<button class="btn ghost sm" data-act="materia-go" data-id="${x.m.id}">Ir</button>`}</div>
      ${x.ts.length ? x.ts.slice(0, x.cupo).map(filaTema).join('') : '<div class="small muted" style="padding:4px 16px 10px">Todo aprendido. Repasá con un simulacro.</div>'}
    </section>`).join('') : '<div class="empty">Ninguna materia cumple ese filtro.</div>'}
    ${pendientesSinFecha(todas)}
  </section>`;
}
function filaTema(t) { return `<a class="topic" href="#/tema/${t.id}" style="border-top:none">${iconoTema(t)}<span class="tn">${esc(t.nombre)}</span>${aRepasar(t.id) ? '<span class="tag warn">A repasar</span>' : t.enApuntes === false ? '<span class="tag warn">Falta en apuntes</span>' : ''}</a>`; }
function pendientesSinFecha(todas) {
  const f = todas.filter((x) => x.fuera);
  return f.length ? `<a class="card row" href="#/materias" style="padding:12px 14px"><span class="col grow" style="gap:2px"><b style="font-size:14px">Pendiente${f.length > 1 ? 's' : ''} de retomar: ${f.map((x) => esc(x.m.nombre)).join(', ')}</b><span class="small muted">Poné la fecha de la próxima mesa para sumarla al plan.</span></span></a>` : '';
}


// ---------- Cuestionario para proponer temas de aprendizaje autodidacta ----------
const PREGUNTAS_PROP = [
  { q: '¿Para qué querés aprender algo nuevo ahora?', multi: true, ops: ['Para el trabajo', 'Para conseguir otro trabajo', 'Para un emprendimiento', 'Por curiosidad', 'Para la tesis o un posgrado', 'Para manejar mejor mi plata'] },
  { q: '¿Qué áreas te atraen?', multi: true, ops: ['Comercio exterior', 'Finanzas e inversiones', 'Datos y tecnología', 'Idiomas', 'Marketing y ventas', 'Gestión de personas', 'Derecho y contratos', 'Economía y geopolítica'] },
  { q: '¿Cuánto tiempo le podés dar por semana?', ops: ['Menos de 2 horas', 'De 2 a 4 horas', 'De 4 a 8 horas', 'Más de 8 horas'] },
  { q: '¿Qué preferís que te deje lo que aprendas?', ops: ['Una herramienta que pueda usar ya', 'Entender cómo funciona algo', 'Un certificado o algo para mostrar en el CV', 'Un proyecto propio terminado'] },
  { q: '¿Cómo te gusta aprender?', multi: true, ops: ['Leyendo resúmenes', 'Escuchando audios', 'Haciendo ejercicios', 'Con casos reales', 'Con un proyecto práctico'] },
  { q: '¿Qué tan técnico puede ser?', ops: ['Nada técnico', 'Algo de números o planillas', 'Con programación si hace falta'] },
  { q: '¿Qué te gustaría poder hacer en seis meses?', multi: true, ops: ['Armar un análisis con datos', 'Negociar con clientes de otro país', 'Invertir mis ahorros con criterio', 'Presentar y defender una idea', 'Liderar un equipo', 'Lanzar un producto o servicio'] },
  { q: '¿Con qué arrancarías el día libre?', ops: ['Una planilla o un tablero', 'Un libro o un artículo', 'Un podcast', 'Un video tutorial', 'Charlar con alguien que sabe'] },
  { q: '¿Qué tema de la facultad te quedó picando?', multi: true, ops: ['Estrategia y competencia', 'Comercio internacional', 'Finanzas', 'Marketing', 'Economía', 'Derecho', 'Ninguno en particular'] },
  { q: '¿Querés algo relacionado con lo que ya estudiaste o algo distinto?', ops: ['Bien relacionado', 'Un poco relacionado', 'Algo completamente distinto'] },
  { q: '¿Qué nivel de desafío buscás?', ops: ['Algo liviano', 'Un desafío intermedio', 'Algo difícil que me exija'] },
  { q: '¿En qué contexto lo usarías?', multi: true, ops: ['En una empresa grande', 'En una pyme', 'Trabajando por mi cuenta', 'En el exterior', 'En mi vida personal'] },
];
const CATALOGO_PROP = [
  { tema: 'Incoterms 2020 y operatoria de comercio exterior', tags: ['Comercio exterior', 'Comercio internacional', 'Negociar con clientes de otro país', 'Para el trabajo', 'Una herramienta que pueda usar ya'] },
  { tema: 'Excel avanzado para análisis de negocios', tags: ['Datos y tecnología', 'Algo de números o planillas', 'Una planilla o un tablero', 'Una herramienta que pueda usar ya', 'Para el trabajo'] },
  { tema: 'Power BI desde cero', tags: ['Datos y tecnología', 'Armar un análisis con datos', 'Una planilla o un tablero', 'Un certificado o algo para mostrar en el CV'] },
  { tema: 'SQL para análisis de datos', tags: ['Datos y tecnología', 'Con programación si hace falta', 'Armar un análisis con datos'] },
  { tema: 'Python para análisis de datos', tags: ['Datos y tecnología', 'Con programación si hace falta', 'Armar un análisis con datos', 'Algo difícil que me exija'] },
  { tema: 'Finanzas personales e inversiones en Argentina', tags: ['Finanzas e inversiones', 'Finanzas', 'Para manejar mejor mi plata', 'Invertir mis ahorros con criterio', 'En mi vida personal'] },
  { tema: 'Valuación de empresas y finanzas corporativas', tags: ['Finanzas e inversiones', 'Finanzas', 'Algo de números o planillas', 'Algo difícil que me exija'] },
  { tema: 'Inglés para negocios internacionales', tags: ['Idiomas', 'Negociar con clientes de otro país', 'En el exterior', 'Para conseguir otro trabajo'] },
  { tema: 'Portugués para negocios con Brasil', tags: ['Idiomas', 'Comercio exterior', 'Negociar con clientes de otro país', 'Algo completamente distinto'] },
  { tema: 'Negociación internacional', tags: ['Comercio exterior', 'Negociar con clientes de otro país', 'Presentar y defender una idea', 'Con casos reales'] },
  { tema: 'Marketing digital para pymes', tags: ['Marketing y ventas', 'Marketing', 'En una pyme', 'Para un emprendimiento', 'Lanzar un producto o servicio'] },
  { tema: 'Ventas B2B y gestión de clientes (CRM)', tags: ['Marketing y ventas', 'Para el trabajo', 'En una empresa grande'] },
  { tema: 'Liderazgo y gestión de equipos', tags: ['Gestión de personas', 'Liderar un equipo', 'Para el trabajo', 'En una empresa grande'] },
  { tema: 'Oratoria y presentaciones efectivas', tags: ['Presentar y defender una idea', 'Para la tesis o un posgrado', 'Algo liviano', 'Escuchando audios'] },
  { tema: 'Contratos comerciales internacionales', tags: ['Derecho y contratos', 'Derecho', 'Comercio exterior', 'Negociar con clientes de otro país'] },
  { tema: 'Régimen aduanero argentino', tags: ['Comercio exterior', 'Comercio internacional', 'Derecho y contratos', 'Para el trabajo', 'Bien relacionado'] },
  { tema: 'Geopolítica y comercio mundial', tags: ['Economía y geopolítica', 'Economía', 'Entender cómo funciona algo', 'Por curiosidad', 'Un podcast'] },
  { tema: 'Macroeconomía argentina para entender las noticias', tags: ['Economía y geopolítica', 'Economía', 'Entender cómo funciona algo', 'Por curiosidad', 'En mi vida personal'] },
  { tema: 'Modelo de negocio y Lean Startup aplicado', tags: ['Para un emprendimiento', 'Lanzar un producto o servicio', 'Estrategia y competencia', 'Un proyecto propio terminado', 'Trabajando por mi cuenta'] },
  { tema: 'Gestión de proyectos con métodos ágiles (Scrum)', tags: ['Gestión de personas', 'Para el trabajo', 'Un certificado o algo para mostrar en el CV', 'Liderar un equipo'] },
  { tema: 'Logística internacional y cadena de suministro', tags: ['Comercio exterior', 'Comercio internacional', 'Para el trabajo', 'En una empresa grande'] },
  { tema: 'Inteligencia artificial aplicada al trabajo', tags: ['Datos y tecnología', 'Una herramienta que pueda usar ya', 'Por curiosidad', 'Algo liviano'] },
  { tema: 'Estrategia competitiva con casos de empresas', tags: ['Estrategia y competencia', 'Con casos reales', 'Bien relacionado', 'Entender cómo funciona algo'] },
  { tema: 'Metodología de investigación para posgrado', tags: ['Para la tesis o un posgrado', 'Leyendo resúmenes', 'Un poco relacionado'] },
  { tema: 'Mercado de capitales y bolsa', tags: ['Finanzas e inversiones', 'Finanzas', 'Invertir mis ahorros con criterio', 'Algo de números o planillas'] },
  { tema: 'Diseño de presentaciones y visualización de datos', tags: ['Presentar y defender una idea', 'Armar un análisis con datos', 'Nada técnico', 'Una planilla o un tablero'] },
];
let prop = null; // { preguntas, resp, propuestas, sel, vistos, cargando, error }
function nuevoCuestionario() {
  const pool = [...PREGUNTAS_PROP].sort(() => Math.random() - 0.5).slice(0, 4);
  prop = { preguntas: pool.map((p) => ({ ...p, ops: [...p.ops].sort(() => Math.random() - 0.5) })), resp: {}, propuestas: null, sel: new Set(), vistos: (prop && prop.vistos) || [], cargando: false, error: '' };
}
const hayIA = () => !!(state.settings.geminiKey || state.settings.groqKey || state.settings.openrouterKey);

async function proponerTemas() {
  if (prop.propio) return proponerVariantes();
  const respuestas = prop.preguntas.map((p, i) => `${p.q} ${(prop.resp[i] || []).join(', ') || 'sin respuesta'}`).join('\n');
  const yaTengo = MATERIAS.map((m) => m.nombre);
  if (hayIA()) {
    const r = await G.generate(state.settings, { json: true, temperature: 0.9, parts: [{ text: `Soy estudiante universitario en Argentina (carrera de negocios internacionales). Quiero aprender algo nuevo por mi cuenta. Mis respuestas a un cuestionario:
${respuestas}
Materias o temas que ya tengo: ${yaTengo.join('; ') || 'ninguno'}.
Temas que ya me propusiste y no elegí (no los repitas): ${prop.vistos.join('; ') || 'ninguno'}.
Proponé 6 temas concretos y distintos entre sí para aprender de forma autodidacta. Devolvé SOLO JSON: {"propuestas": [{"tema": "nombre corto y concreto", "porque": "una oración sobre por qué encaja con mis respuestas", "semanas": número estimado de semanas}]}. Español rioplatense, sin exagerar.` }] });
    const l = (r.propuestas || []).filter((x) => x && x.tema).slice(0, 8);
    if (l.length) return l;
  }
  // Sin IA: catálogo local puntuado por las respuestas
  const marcadas = Object.values(prop.resp).flat();
  return CATALOGO_PROP.filter((c) => !prop.vistos.includes(c.tema) && !yaTengo.includes(c.tema))
    .map((c) => ({ ...c, s: c.tags.filter((t) => marcadas.includes(t)).length + Math.random() * 0.5 }))
    .sort((a, b) => b.s - a.s).slice(0, 6).map((c) => ({ tema: c.tema, porque: c.s >= 1 ? 'Coincide con lo que marcaste en ' + c.tags.filter((t) => marcadas.includes(t)).slice(0, 2).join(' y ').toLowerCase() + '.' : 'Para ampliar un poco lo que ya sabés.' }));
}

// Tema propuesto por vos: la IA repregunta para entender a qué te referís y después arma versiones concretas.
async function aclararTema(texto) {
  const r = await G.generate(state.settings, { json: true, temperature: 0.5, parts: [{ text: `Soy estudiante universitario en Argentina (negocios internacionales). Quiero aprender por mi cuenta esto: "${texto}".
Antes de armarme un temario, necesitás entender bien a qué me refiero. Devolvé SOLO JSON: {"entendi": "una oración con lo que entendiste que quiero, en segunda persona", "preguntas": [{"q": "pregunta corta para aclarar", "multi": true o false, "ops": ["opción concreta", "..."]}]}
Entre 2 y 4 preguntas, de 3 a 5 opciones cada una. Preguntá solo lo que cambia el temario: el alcance o la parte del tema, para qué lo quiero usar, mi nivel, el enfoque (teórico, práctico, con casos) y el contexto (Argentina, otro país, un sector). No preguntes lo que ya está claro en lo que escribí. Español rioplatense.` }] });
  return { entendi: r.entendi || '', preguntas: (r.preguntas || []).filter((x) => x && x.q && (x.ops || []).length).slice(0, 4) };
}
function resumenAclaracion() {
  const pp = prop.propio;
  return pp.preguntas.map((p, i) => { const r = [...(pp.resp[i] || []), ...(pp.otro[i] ? [pp.otro[i]] : [])]; return r.length ? `${p.q} ${r.join(', ')}` : ''; }).filter(Boolean).join('. ');
}
async function proponerVariantes() {
  const pp = prop.propio;
  const r = await G.generate(state.settings, { json: true, temperature: 0.8, parts: [{ text: `Quiero aprender por mi cuenta: "${pp.texto}".
Lo que aclaré: ${resumenAclaracion() || 'nada más'}.
Versiones que ya me propusiste y no elegí (no las repitas): ${prop.vistos.join('; ') || 'ninguna'}.
Proponé de 3 a 5 formas concretas de encarar este tema, distintas entre sí en alcance o enfoque, que respeten lo que aclaré. Devolvé SOLO JSON: {"propuestas": [{"tema": "nombre corto y concreto", "porque": "una oración sobre qué cubre y por qué encaja con lo que aclaré", "semanas": número estimado de semanas}]}. Español rioplatense, sin exagerar.` }] });
  return (r.propuestas || []).filter((x) => x && x.tema).slice(0, 6);
}

async function crearAutodidacta(tema, objetivo = '', nivel = 'Desde cero', horas = '4', fecha = '') {
  const r = await G.generate(state.settings, { json: true, parts: [{ text: PROMPT_AUTO(tema, objetivo, nivel, horas) }] });
  const id = 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  const romanos = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X'];
  const mat = { id, nombre: r.nombre || tema, propia: true, tipo: 'autodidacta', objetivo, nivel, examen: { tipo: 'meta', fecha }, t: Date.now(),
    unidades: (r.unidades || []).map((u, i) => ({ id: `${id}-u${i + 1}`, num: romanos[i] || String(i + 1), nombre: u.nombre, temas: (u.temas || []).map((x, j) => ({ id: `${id}-u${i + 1}-t${j + 1}`, nombre: typeof x === 'string' ? x : x.nombre, bloques: [], tarjetas: [], quiz: [], oral: [] })) })) };
  if (!mat.unidades.length) throw new Error('La respuesta no trajo unidades.');
  await guardarMateria(mat);
  return mat;
}

ROUTES.proponer = () => {
  top = { kicker: 'Aprender por mi cuenta', title: 'Qué aprender', back: visibles().length ? '#/materias' : '#/hoy' };
  if (!prop) nuevoCuestionario();
  if (prop.cargando) { view.innerHTML = `<div class="card row small"><span class="spinner"></span><span>${esc(prop.cargando)}</span></div>`; return; }
  if (prop.propio && !prop.propuestas) {
    const pp = prop.propio;
    view.innerHTML = `<section class="card col" style="gap:6px"><span class="small muted">Tu tema</span><b style="font-size:16px">${esc(pp.texto)}</b>${pp.entendi ? `<span class="small" style="color:var(--ink2);line-height:1.45">${esc(pp.entendi)}</span>` : ''}</section>
      <p class="small muted" style="line-height:1.5;margin:0">Para entender mejor a qué te referís. Respondé lo que quieras; si ninguna opción te representa, escribilo abajo de cada pregunta.</p>
      ${pp.preguntas.map((p, i) => `<section class="card col" style="gap:8px"><b style="font-size:15px">${esc(p.q)}</b>${p.multi ? '<span class="small muted">Podés elegir varias</span>' : ''}
        <div class="row" style="gap:6px;flex-wrap:wrap">${p.ops.map((o) => `<button class="fbtn ${(pp.resp[i] || []).includes(o) ? 'on' : ''}" style="height:auto;min-height:36px;white-space:normal;padding:6px 12px;text-align:left" data-act="prop-aop" data-i="${i}" data-o="${esc(o)}">${esc(o)}</button>`).join('')}</div>
        <input type="text" data-act="prop-otro" data-i="${i}" value="${esc(pp.otro[i] || '')}" placeholder="Otra cosa" autocomplete="off"></section>`).join('')}
      <button class="btn block" data-act="prop-ver">${I.sparkle} Listo, proponeme cómo encararlo</button>
      <button class="btn ghost sm" data-act="prop-directo">Armalo así como lo escribí</button>
      <button class="btn ghost sm" data-act="prop-nuevo">Volver</button>
      ${prop.error ? `<div class="card small" style="color:#9A1B1B">${esc(prop.error)}</div>` : ''}`;
    return;
  }
  if (!prop.propuestas) {
    view.innerHTML = `<section class="card col" style="gap:8px"><b style="font-size:15px">¿Ya tenés un tema en mente?</b><span class="small muted" style="line-height:1.45">Escribilo como te salga. ${hayIA() ? 'Te hago unas preguntas para entender a qué te referís y te propongo cómo encararlo.' : 'Te llevo a armar el temario con ese tema.'}</span>
      <input id="prop-tema" type="text" placeholder="Ej: entender cómo funcionan los fondos comunes" autocomplete="off" enterkeyhint="go">
      <button class="btn sm" data-act="prop-propio">Proponer este tema</button></section>
    <span class="kicker" style="margin-top:4px">O te propongo yo</span>
    <p class="small muted" style="line-height:1.5;margin:0">Cuatro preguntas rápidas. Cada vez que vuelvas te toca otra tanda. Podés marcar más de una opción donde lo dice.</p>
      ${prop.preguntas.map((p, i) => `<section class="card col" style="gap:8px"><b style="font-size:15px">${esc(p.q)}</b>${p.multi ? '<span class="small muted">Podés elegir varias</span>' : ''}
        <div class="row" style="gap:6px;flex-wrap:wrap">${p.ops.map((o) => `<button class="fbtn ${(prop.resp[i] || []).includes(o) ? 'on' : ''}" style="height:auto;min-height:36px;white-space:normal;padding:6px 12px;text-align:left" data-act="prop-op" data-i="${i}" data-o="${esc(o)}">${esc(o)}</button>`).join('')}</div></section>`).join('')}
      <button class="btn block" data-act="prop-ver">${I.sparkle} Proponeme temas</button>
      <button class="btn ghost sm" data-act="prop-nuevo">Otras preguntas</button>
      ${prop.error ? `<div class="card small" style="color:#9A1B1B">${esc(prop.error)}</div>` : ''}`;
    return;
  }
  const n = prop.sel.size;
  view.innerHTML = `${prop.propio ? `<section class="card col" style="gap:4px"><span class="small muted">Formas de encarar</span><b>${esc(prop.propio.texto)}</b></section>` : ''}<p class="small muted" style="line-height:1.5;margin:0">Elegí los que quieras: ninguno, uno, varios o todos. ${hayIA() ? 'Con cada uno se arma un temario de aprendizaje y queda como materia autodidacta.' : 'Sin clave de IA, te llevo a la pantalla de aprendizaje propio con el tema cargado.'}</p>
    <div class="card" style="padding:4px 16px">${prop.propuestas.map((x, k) => `<label class="check" style="align-items:flex-start;gap:12px;padding:12px 0"><input type="checkbox" data-act="prop-sel" data-k="${k}" ${prop.sel.has(k) ? 'checked' : ''} style="margin-top:3px"><span class="col" style="gap:3px"><b style="font-size:15px">${esc(x.tema)}</b>${x.porque ? `<span class="small muted" style="line-height:1.45">${esc(x.porque)}${x.semanas ? ` Unas ${esc(x.semanas)} semanas.` : ''}</span>` : ''}</span></label>`).join('')}</div>
    <div class="btnrow"><button class="btn" data-act="prop-crear" ${n ? '' : 'disabled'}>${n ? `Empezar ${n === 1 ? 'este' : `estos ${n}`}` : 'Elegí al menos uno'}</button><button class="btn ghost" data-act="prop-todos">${n === prop.propuestas.length ? 'Ninguno' : 'Todos'}</button></div>
    <button class="btn ghost block" data-act="prop-otros">Ninguno me convence: proponé otros</button>
    ${prop.propio ? `<button class="btn ghost sm" data-act="prop-reaclarar">Cambiar mis respuestas</button>` : ''}
    <button class="btn ghost sm" data-act="prop-nuevo">Volver a empezar</button>
    ${prop.error ? `<div class="card small" style="color:#9A1B1B">${esc(prop.error)}</div>` : ''}`;
};

async function propAccion(act, el) {
  if (act === 'prop-nuevo') { nuevoCuestionario(); if (location.hash !== '#/proponer') location.hash = '#/proponer'; else route(); return; }
  if (!prop) nuevoCuestionario();
  if (act === 'prop-op') {
    const i = +el.dataset.i, o = el.dataset.o, p = prop.preguntas[i];
    const cur = prop.resp[i] || [];
    prop.resp[i] = p.multi ? (cur.includes(o) ? cur.filter((x) => x !== o) : [...cur, o]) : (cur.includes(o) ? [] : [o]);
    const y = window.scrollY; ROUTES.proponer(); window.scrollTo(0, y); return;
  }
  if (act === 'prop-propio') {
    const texto = ($('#prop-tema')?.value || '').trim();
    if (!texto) { toast('Escribí el tema.'); return; }
    if (!hayIA()) { sessionStorage.setItem('au-prefill', texto); location.hash = '#/materia/auto'; return; }
    prop.cargando = 'Leyendo tu tema...'; prop.error = ''; ROUTES.proponer();
    try { const a = await aclararTema(texto); prop.propio = { texto, entendi: a.entendi, preguntas: a.preguntas, resp: {}, otro: {} }; prop.vistos = []; if (!a.preguntas.length) { prop.cargando = false; return propAccion('prop-ver'); } }
    catch (e) { prop.error = e.message; }
    prop.cargando = false; route(); return;
  }
  if (act === 'prop-aop') {
    const i = +el.dataset.i, o = el.dataset.o, pp = prop.propio, p = pp.preguntas[i];
    const cur = pp.resp[i] || [];
    pp.resp[i] = p.multi ? (cur.includes(o) ? cur.filter((x) => x !== o) : [...cur, o]) : (cur.includes(o) ? [] : [o]);
    const y = window.scrollY; ROUTES.proponer(); window.scrollTo(0, y); return;
  }
  if (act === 'prop-reaclarar') { prop.propuestas = null; prop.sel = new Set(); route(); return; }
  if (act === 'prop-directo') { prop.propuestas = [{ tema: prop.propio.texto }]; prop.sel = new Set([0]); return propAccion('prop-crear'); }
  if (act === 'prop-ver' || act === 'prop-otros') {
    if (prop.propio) document.querySelectorAll('input[data-act=prop-otro]').forEach((x) => { prop.propio.otro[+x.dataset.i] = x.value.trim(); });
    if (act === 'prop-otros' && prop.propuestas) prop.vistos.push(...prop.propuestas.map((x) => x.tema));
    prop.cargando = 'Buscando temas que te encajen...'; prop.error = ''; ROUTES.proponer();
    try { prop.propuestas = await proponerTemas(); prop.sel = new Set(); if (!prop.propuestas.length) prop.error = 'No quedan propuestas nuevas en la lista sin IA. Probá con otras preguntas.'; }
    catch (e) { prop.error = e.message; }
    prop.cargando = false; route(); return;
  }
  if (act === 'prop-todos') { prop.sel = prop.sel.size === prop.propuestas.length ? new Set() : new Set(prop.propuestas.map((_, k) => k)); ROUTES.proponer(); return; }
  if (act === 'prop-crear') {
    const elegidos = [...prop.sel].map((k) => prop.propuestas[k]);
    if (!hayIA()) { sessionStorage.setItem('au-prefill', elegidos[0].tema); location.hash = '#/materia/auto'; return; }
    const horas = { 'Menos de 2 horas': '2', 'De 2 a 4 horas': '3', 'De 4 a 8 horas': '6', 'Más de 8 horas': '10' };
    const h = Object.values(prop.resp).flat().map((x) => horas[x]).find(Boolean) || '4';
    const hechos = [];
    try {
      for (const [k, x] of elegidos.entries()) { prop.cargando = `Armando el temario ${k + 1} de ${elegidos.length}: ${x.tema}...`; ROUTES.proponer(); const m = await crearAutodidacta(x.tema, prop.propio ? [prop.propio.texto, resumenAclaracion()].filter(Boolean).join('. ') : '', 'Desde cero', h); hechos.push(m); }
    } catch (e) { prop.error = `${hechos.length ? `Se armaron ${hechos.length}. ` : ''}${e.message}`; }
    prop.cargando = false;
    if (hechos.length) { state.settings.materia = hechos[0].id; save('settings'); prop = null;
      (async () => { for (const h of hechos) await generarTodo(MATERIAS.find((x) => x.id === h.id)); })(); toast(hechos.length === 1 ? 'Materia creada' : `${hechos.length} materias creadas`); location.hash = '#/temario'; }
    else route();
  }
}

ROUTES.temario = () => {
  const m = materiaActual();
  top = { kicker: m?.oficial || 'Temario', title: m?.nombre || 'Temario', small: (m?.nombre || '').length > 22 };
  if (!m) { view.innerHTML = `<div class="empty">No hay materias.</div>`; return; }
  const filtro = sessionStorage.getItem('filtro') || 'todos';
  const open = JSON.parse(sessionStorage.getItem('open') || '{}');
  const c = counts(m);
  const pasa = (t) => filtro === 'todos' || (filtro === 'repasar' ? aRepasar(t.id) : filtro === 'falta' ? t.enApuntes === false : estado(t.id) === filtro);
  const F = [['todos', 'Todos'], ['repasar', `A repasar · ${c.repasar}`], ['pendiente', `Pendientes · ${c.pendiente}`], ['visto', `Vistos · ${c.visto}`], ['aprendido', `Aprendidos · ${c.aprendido}`], ['falta', 'Faltaban en apuntes']];
  view.innerHTML = `
    ${selectorMaterias()}
    ${m.tipo === 'tesis' ? cardMiParte(m) : ''}
    ${temasVacios(m).length ? `<section class="card col" style="gap:8px"><b>${temasVacios(m).length} temas todavía sin contenido</b><span class="small muted" style="line-height:1.5">Podés cargar tu material, o pedirle a la IA un primer resumen con preguntas para cada tema.</span><div class="btnrow"><a class="btn ghost sm" href="#/cargar">Cargar material</a>${state.settings.geminiKey || state.settings.groqKey || state.settings.openrouterKey ? `<button class="btn sm" data-act="gen-todo">${I.sparkle} Generar con IA</button>` : ''}</div><span class="small gen-estado" style="color:var(--accent)">${esc(genTodoEstado || '')}</span></section>` : ''}
    <section class="card col" style="gap:10px">
      <b>Recorrido completo</b>
      <span class="small muted" style="line-height:1.5">Leés cada unidad tema por tema con la flecha. Al terminar cada unidad, test${parciales(m).length ? '; al cerrar cada parcial, test del parcial' : ''}; al final, test de todo el programa.</span>
      <div class="btnrow"><a class="btn sm" href="#/leer/${(ultimaLectura(m) || {}).u || m.unidades[0].id}/${(ultimaLectura(m) || {}).i || 0}">${ultimaLectura(m) ? 'Seguir donde quedé' : 'Empezar por la Unidad ' + m.unidades[0].num}</a>${parciales(m).map((p, k) => `<a class="btn ghost sm" href="#/quiz/parcial/${k}">Test ${esc(p.nombre.toLowerCase())}</a>`).join('')}<a class="btn ghost sm" href="#/quiz/total">Test final (${m.unidades[0].num} a ${m.unidades[m.unidades.length - 1].num})</a><a class="btn ghost sm" href="#/resumen">${I.book} Apuntes completos</a></div>
      <a class="btn block" href="#/rapido/${m.unidades[0].id}">${I.bolt} Repaso rápido: lo central de cada tema, unidad por unidad</a>
      <a class="btn ghost block" href="#/escrito/${m.unidades[0].id}">Repaso escrito: respondés y se chequean las palabras clave</a>
      <button class="btn ghost sm" data-act="renovar" data-modo="total" data-id="">${I.sparkle} Nuevas preguntas</button><span class="small" id="renovar-out" style="color:var(--accent)">${esc(renovarEstado)}</span>
    </section>
    <div class="filters">${F.map(([k, n]) => `<button class="fbtn ${filtro === k ? 'on' : ''}" data-act="filtro" data-v="${k}">${n}</button>`).join('')}</div>
    ${m.unidades.map((u) => {
      const ts = u.temas.filter(pasa);
      if (!ts.length && filtro !== 'todos') return '';
      const isOpen = filtro !== 'todos' || open[u.id];
      const ap = u.temas.filter((t) => estado(t.id) === 'aprendido').length;
      return `<section class="unit ${isOpen ? 'open' : ''}">
        <button class="unit-h" data-act="toggle-unit" data-id="${u.id}" aria-expanded="${!!isOpen}">
          <span class="num">${esc(u.num)}</span><span class="name">${esc(u.nombre)}</span><span class="cnt" style="color:${ap === u.temas.length ? 'var(--ok)' : 'var(--muted)'}">${ap}/${u.temas.length}</span>
        </button>
        ${isOpen && filtro === 'todos' ? `<div class="btnrow" style="padding:4px 14px 10px"><a class="btn sm" href="#/leer/${u.id}/0">${I.play} Leer la unidad completa</a><a class="btn ghost sm" href="#/rapido/${u.id}">Repaso rápido</a><a class="btn ghost sm" href="#/escrito/${u.id}">Repaso escrito</a><a class="btn ghost sm" href="#/quiz/unidad/${u.id}">Test de la unidad</a><button class="btn ghost sm" data-act="listen-unidad" data-id="${u.id}">${I.play} Escuchar</button></div>` : ''}
        ${isOpen ? ts.map((t) => `<a class="topic" href="#/tema/${t.id}">${iconoTema(t)}<span class="tn">${esc(t.nombre)}</span>${aRepasar(t.id) ? `<span class="tag warn">${Math.round((quizRatio(t.id) ?? 0) * 100)}% último</span>` : t.enApuntes === false && estado(t.id) === 'pendiente' ? '<span class="tag warn">Falta en apuntes</span>' : (state.extra[t.id] || []).length ? '<span class="tag acc">+ material</span>' : ''}</a>`).join('') : ''}
      </section>`;
    }).join('')}
    <p class="small muted" style="line-height:1.5">Vos marcás "aprendido". La app marca "visto" cuando leés el tema un rato o lo practicás, y avisa "a repasar" si fallás en un tema que tenías aprendido.</p>`;
};

ROUTES.tema = (id) => {
  const ref = TEMAS.get(id);
  if (!ref) { view.innerHTML = `<div class="empty">No encontré ese tema.</div>`; return; }
  const { tema: t, unidad: u } = ref;
  if (ref.materia.id !== state.settings.materia && visibles().includes(ref.materia)) { state.settings.materia = ref.materia.id; save('settings'); }
  setTimeout(() => autoGenerarTema(t.id), 0);
  const us = ref.materia.unidades;
  const ui = us.indexOf(u), ti = u.temas.indexOf(t);
  const prevT = ti > 0 ? u.temas[ti - 1] : ui > 0 ? us[ui - 1].temas[us[ui - 1].temas.length - 1] : null;
  const ultimo = ti === u.temas.length - 1;
  const nextHref = ultimo ? `#/quiz/unidad/${u.id}` : `#/tema/${u.temas[ti + 1].id}`;
  top = { kicker: `Unidad ${u.num} · ${u.nombre} · ${ti + 1} de ${u.temas.length}`, title: t.nombre, back: '#/temario', small: t.nombre.length > 28,
    nav: { id, prev: prevT ? `#/tema/${prevT.id}` : '', next: nextHref, nextLbl: ultimo ? 'Test de la unidad' : 'Tema siguiente' } };
  const e = estado(id);
  const it = items(id);
  const extra = state.extra[id] || [];
  view.innerHTML = `
    <div class="bar">${u.temas.map((_, k) => `<span style="background:${k < ti ? 'var(--ok)' : k === ti ? 'var(--accent)' : 'var(--line2)'}"></span>`).join('')}</div>
    <div class="seg" role="group" aria-label="Estado del tema">
      ${['pendiente', 'visto', 'aprendido'].map((v) => `<button data-act="estado" data-id="${id}" data-v="${v}" class="${e === v ? 'on' : ''}">${v[0].toUpperCase() + v.slice(1)}</button>`).join('')}
    </div>
    <div class="btnrow">
      <button class="btn dark sm" data-act="listen-tema" data-id="${id}">${I.play} Escuchar</button>
      ${it.quiz.length ? `<a class="btn ghost sm" href="#/quiz/tema/${id}">Quiz</a>` : ''}
      ${it.oral.length ? `<a class="btn ghost sm" href="#/oral/tema/${id}">Oral</a>` : ''}
      ${it.tarjetas.length ? `<a class="btn ghost sm" href="#/repaso/tema/${id}">Tarjetas</a>` : ''}
      ${t.tipo === 'guion' ? `<a class="btn sm" href="#/ensayo/${id}">${I.clock} Ensayar con cronómetro</a>` : ''}
      ${t.memo ? `<a class="btn sm" href="#/memo/${id}">Memorizar</a>${/dimensi/i.test(t.nombre) ? '' : `<a class="btn sm" href="#/grabar/${id}">${I.mic} Grabar de memoria</a>`}` : ''}
      ${t.memo && !/dimensi/i.test(t.nombre) ? botonBucle(t, u).replace('btn ghost block', 'btn sm') : ''}
    </div>
    ${state.audios[id] ? `<div class="row small muted" style="gap:8px">${I.head.replace('width="22" height="22"', 'width="16" height="16"')}<span class="grow">Audio con voz natural descargado · ${Math.max(1, Math.round((state.audios[id].dur || 0) / 60))} min</span><button class="btn ghost sm" style="height:32px;font-size:12px" data-act="share-audio" data-id="${id}">Guardar en Archivos</button></div>` : ''}
    ${panelPregunta(id)}
    ${aRepasar(id) ? `<div class="chip warn" style="align-self:flex-start;height:auto;padding:8px 12px;white-space:normal">Lo tenías aprendido, pero tus últimas respuestas bajaron. Conviene repasarlo.</div>` : ''}
    ${!bloquesTema(t).length && !extra.length ? `<section class="card col" style="gap:8px"><b>Este tema todavía no tiene contenido</b><span class="small muted" style="line-height:1.5">Cargá tu material o pedile a la IA un primer resumen con tarjetas, quiz y preguntas de oral. Lo que genere queda marcado como "Agregado por IA".</span><div class="btnrow"><a class="btn ghost sm" href="#/cargar">Cargar material</a><button class="btn sm" data-act="gen-tema" data-id="${id}">${I.sparkle} Generar con IA</button></div><div id="gen-out" class="small" style="color:var(--accent)">${generando.has(id) ? 'Generando el contenido de este tema...' : hayIA() ? '' : 'Para generarlo hace falta la clave de Gemini (Más, Ajustes).'}</div></section>` : ''}
    <article class="col" style="gap:14px">
      ${bloquesTema(t).map(bloque).join('')}
      ${extra.map(bloqueExtra).join('')}
    </article>
    ${fuentesTema(t)}
    ${it.oral.length ? `<section class="col" style="gap:8px"><span class="kicker">Preguntas de oral probables</span>
      <div class="card" style="padding:4px 16px">${it.oral.map((o) => `<details class="check" style="display:block"><summary style="font-weight:500;cursor:pointer;list-style-position:outside">${esc(o.q)}</summary><ul style="margin:8px 0 0;padding-left:20px;color:var(--ink2);font-size:14px;line-height:1.5">${(o.guia || []).map((g) => `<li>${esc(g)}</li>`).join('')}</ul></details>`).join('')}</div></section>` : ''}
    <section class="card col" style="gap:10px">
      <span class="kicker">Con IA (necesita internet)</span>
      ${barraIA()}
      <div class="btnrow">
        <button class="btn ghost sm" data-act="ia-tema" data-id="${id}" data-modo="profundizar">Explicame mejor</button>
        <button class="btn ghost sm" data-act="ia-tema" data-id="${id}" data-modo="ejemplo">Dame un ejemplo</button>
        <button class="btn ghost sm" data-act="ia-tema" data-id="${id}" data-modo="grafico">Haceme un gráfico</button>
        <button class="btn ghost sm" data-act="ia-tema" data-id="${id}" data-modo="caso">Un caso real</button>
        <button class="btn ghost sm" data-act="ia-tema" data-id="${id}" data-modo="preguntas">Más preguntas</button>
      </div>
      <div id="ia-out"></div>
    </section>
    <nav class="reader-nav">
      ${prevT ? `<a class="btn ghost" href="#/tema/${prevT.id}" data-act="leer-sig" data-id="${id}" aria-label="Tema anterior">${I.back}</a>` : '<span></span>'}
      <a class="btn grow" href="${nextHref}" data-act="leer-sig" data-id="${id}">${ultimo ? `Terminé la Unidad ${esc(u.num)}: hacer el test` : `Siguiente: ${esc(u.temas[ti + 1].nombre.length > 34 ? u.temas[ti + 1].nombre.slice(0, 32) + '…' : u.temas[ti + 1].nombre)}`}</a>
    </nav>`;
  // Marca "visto" después de 40 segundos de lectura.
  const tm = setTimeout(() => { if (estado(id) === 'pendiente') { setEstado(id, 'visto', true); toast('Tema marcado como visto'); document.querySelectorAll(`[data-act=estado][data-id="${id}"]`).forEach((b) => b.classList.toggle('on', b.dataset.v === 'visto')); } }, 40000);
  cleanup = () => clearTimeout(tm);
};

// Texto unificado del tema: si existe t.texto (apuntes + cátedra + IA en uno), se parte en bloques con los gráficos en su lugar.
function bloquesTema(t) {
  if (!t || !t.texto) return (t && t.bloques) || [];
  const out = [];
  t.texto.split(/\[\[grafico:([\w-]+)\]\]/).forEach((p, i) => {
    if (i % 2) out.push({ src: 'grafico', id: p });
    else if (p.trim()) out.push({ src: 'texto', md: p.trim() });
  });
  return out;
}
function fuentesTema(t) {
  if (!t.texto) return '';
  const bs = (t.bloques || []).filter((b) => b.src !== 'grafico' && b.md);
  if (!bs.length) return '';
  return `<details class="card fuentes" style="padding:4px 16px"><summary style="cursor:pointer;font-weight:500;padding:10px 0">Ver de dónde sale cada parte</summary><div class="col" style="gap:14px;padding:6px 0 14px">${bs.map(bloque).join('')}</div></details>`;
}

function bloque(b) {
  if (b.src === 'texto') return `<div class="prose">${md(b.md)}</div>`;
  if (b.src === 'grafico') return renderDiagram(b.id);
  if (b.src === 'catedra') return `<div class="col" style="gap:6px"><span class="src">Material de la cátedra${b.titulo ? ' · ' + esc(b.titulo) : ''}</span><div class="prose">${md(b.md)}</div></div>`;
  if (b.src === 'ia' && b.titulo) return `<section class="ia"><span class="ia-h">${I.sparkle.replace('width="22" height="22"', 'width="14" height="14"')} ${esc(b.titulo)} · completado por IA</span><div class="prose">${md(b.md)}</div></section>`;
  if (b.src === 'ia') return `<section class="ia"><span class="ia-h">${I.sparkle.replace('width="22" height="22"', 'width="14" height="14"')} Completado por IA · verificar con la bibliografía</span><div class="prose">${md(b.md)}</div></section>`;
  return `<div class="col" style="gap:6px">${b.titulo ? `<span class="src">${esc(b.titulo)}</span>` : ''}<div class="prose">${md(b.md)}</div></div>`;
}
function bloqueExtra(b) {
  const lbl = b.src === 'material' ? `De tu material${b.origen ? ': ' + esc(b.origen) : ''}` : b.src === 'nota' ? 'Tu nota' : 'Agregado por IA';
  return `<section class="${b.src === 'ia' ? 'ia' : 'user-block'}"><div class="row" style="justify-content:space-between"><span class="${b.src === 'ia' ? 'ia-h' : 'src'}">${lbl}${b.titulo ? ' · ' + esc(b.titulo) : ''}</span><button class="btn ghost sm" style="height:32px;padding:0 10px;font-size:12px" data-act="del-extra" data-tema="${b.temaId}" data-id="${b.id}">Quitar</button></div>${b.svg ? `<div class="ia-svg">${b.svg}</div>` : ''}${b.md ? `<div class="prose">${md(b.md)}</div>` : ''}</section>`;
}

ROUTES.practicar = () => {
  const m = materiaActual();
  top = { kicker: m?.nombre || '', title: 'Practicar' };
  const due = dueCards(m);
  view.innerHTML = `
    <a class="card row" href="#/repaso"><span class="playbtn">${I.cards}</span><span class="col grow" style="gap:2px"><b>Repaso del día</b><span class="small muted">${due.length} tarjetas · repaso espaciado (FSRS)</span></span></a>
    <a class="card row" href="#/rapido/${m?.unidades[0].id}"><span class="playbtn">${I.bolt}</span><span class="col grow" style="gap:2px"><b>Repaso rápido por unidad</b><span class="small muted">Una pregunta central por tema, como en el oral</span></span></a>
    <a class="card row" href="#/escrito/${m?.unidades[0].id}"><span class="playbtn">${I.mic}</span><span class="col grow" style="gap:2px"><b>Repaso escrito por unidad</b><span class="small muted">Escribís la respuesta y se chequean las palabras clave</span></span></a>
    <a class="card row" href="#/quiz/rapido"><span class="playbtn">${I.bolt}</span><span class="col grow" style="gap:2px"><b>Quiz rápido</b><span class="small muted">5 preguntas de opción múltiple, temas flojos primero</span></span></a>
    <a class="card row" href="#/oral/final"><span class="playbtn">${I.clock}</span><span class="col grow" style="gap:2px"><b>Simulacro de final oral</b><span class="small muted">6 preguntas de todas las unidades, con cronómetro</span></span></a>
    <a class="card row" href="#/oral/practica"><span class="playbtn">${I.q}</span><span class="col grow" style="gap:2px"><b>Práctica de oral</b><span class="small muted">Preguntas sueltas con puntos clave</span></span></a>
    <a class="card row" href="#/feynman"><span class="playbtn">${I.mic}</span><span class="col grow" style="gap:2px"><b>Explicalo vos</b><span class="small muted">Explicás un tema y ves qué te faltó</span></span></a>
    <a class="card row" href="#/graficos"><span class="playbtn">${I.book}</span><span class="col grow" style="gap:2px"><b>Matrices y modelos</b><span class="small muted">Todos los gráficos con para qué se usa cada uno</span></span></a>
    <section class="col" style="gap:8px"><span class="kicker">Por unidad</span>
      ${(m?.unidades || []).map((u) => `<div class="card row" style="padding:12px 14px;flex-wrap:wrap"><span class="grow" style="font-weight:600">${esc(u.num)} · ${esc(u.nombre)}</span><a class="btn ghost sm" href="#/rapido/${u.id}">Rápido</a><a class="btn ghost sm" href="#/escrito/${u.id}">Escrito</a><a class="btn ghost sm" href="#/quiz/unidad/${u.id}">Quiz</a><a class="btn ghost sm" href="#/oral/unidad/${u.id}">Oral</a></div>`).join('')}
    </section>`;
};

// ---------- Tarjetas con repaso espaciado ----------
function dueCards(m, temaId) {
  const ts = temaId ? [TEMAS.get(temaId)?.tema].filter(Boolean) : temasDe(m);
  const now = Date.now();
  const out = [];
  for (const t of ts) for (const c of items(t.id).tarjetas) {
    const card = state.srs[c.id];
    if (temaId || isDue(card, now)) out.push({ ...c, temaId: t.id });
  }
  // Primero las vencidas, después las nuevas de temas vistos, después el resto.
  const rank = (x) => { const c = state.srs[x.id]; if (c) return c.due; return now + (estado(x.temaId) === 'pendiente' ? 2e10 : 1e10); };
  return out.sort((a, b) => rank(a) - rank(b));
}

ROUTES.repaso = (modo, id) => {
  const m = materiaActual();
  const temaId = modo === 'tema' ? id : null;
  if (!session || session.kind !== 'repaso' || session.key !== location.hash) {
    let list = dueCards(m, temaId);
    if (!list.length && !temaId) list = shuffle(temasDe(m).flatMap((t) => items(t.id).tarjetas.map((c) => ({ ...c, temaId: t.id })))).slice(0, 20);
    session = { kind: 'repaso', key: location.hash, list: list.slice(0, 40), i: 0, shown: false, done: 0 };
  }
  top = { kicker: temaId ? TEMAS.get(temaId)?.tema.nombre : 'Repaso espaciado', title: 'Tarjetas', back: temaId ? `#/tema/${temaId}` : '#/practicar' };
  const s = session;
  if (s.i >= s.list.length) {
    view.innerHTML = `<div class="card col" style="gap:12px;text-align:center;padding:28px"><h2>Listo por ahora</h2><p class="muted">Repasaste ${s.done} tarjetas. Las que fallaste vuelven en unos minutos.</p><a class="btn" href="#/hoy">Volver a Hoy</a></div>`;
    session = null;
    return;
  }
  const c = s.list[s.i];
  const card = state.srs[c.id];
  view.innerHTML = `
    <div class="row small muted"><span class="grow">${esc(TEMAS.get(c.temaId)?.tema.nombre || '')}</span><span>${s.i + 1}/${s.list.length}</span></div>
    <button class="card flash" data-act="flip">
      <span class="face">${esc(c.f)}</span>
      ${s.shown ? `<span class="back-side">${md(c.b)}</span>` : `<span class="small muted">Pensá la respuesta y tocá para ver</span>`}
    </button>
    ${s.shown ? `<div class="rate">
      ${[[1, 'Otra vez'], [2, 'Difícil'], [3, 'Bien'], [4, 'Fácil']].map(([g, n]) => `<button data-act="grade" data-g="${g}">${n}<small>${nextLabel(card, g)}</small></button>`).join('')}
    </div>` : `<button class="btn block" data-act="flip">Mostrar respuesta</button>`}
    <button class="btn ghost sm" data-act="speak" data-text="${esc(c.f + '. ' + (s.shown ? plain(c.b) : ''))}">${I.play} Leer en voz alta</button>`;
};

// ---------- Quiz de opción múltiple ----------
// Tests sin terminar: se guardan (y se sincronizan) para seguirlos en otro dispositivo.
function guardarTest(s) {
  if (!s || s.kind !== 'quiz' || s.modo === 'rapido') return;
  state.tests = state.tests || {};
  if (s.i >= s.list.length) state.tests[s.key] = { key: s.key, hecho: true, t: Date.now() };
  else state.tests[s.key] = { key: s.key, modo: s.modo, id: s.id, list: s.list, i: s.i, ok: s.ok, fallos: s.fallos, back: s.back, materia: materiaActual()?.id, t: Date.now() };
  save('tests');
}
function testsPendientes() {
  const m = materiaActual();
  return Object.values(state.tests || {}).filter((x) => !x.hecho && x.list && x.materia === m?.id && x.i < x.list.length).sort((a, b) => b.t - a.t);
}
function nombreTest(x) {
  const m = materiaActual();
  if (x.modo === 'unidad') return `Test de la Unidad ${m.unidades.find((u) => u.id === x.id)?.num || ''}`;
  if (x.modo === 'parcial') return `Test del ${(parciales(m)[+x.id]?.nombre || 'parcial').toLowerCase()}`;
  if (x.modo === 'total') { const mm = materiaActual(); return mm ? `Test final (${mm.unidades[0].num} a ${mm.unidades[mm.unidades.length - 1].num})` : 'Test final'; }
  return `Quiz: ${TEMAS.get(x.id)?.tema.nombre || ''}`;
}

ROUTES.quiz = (modo, id) => {
  const m = materiaActual();
  const guardado = (state.tests || {})[location.hash];
  if ((!session || session.kind !== 'quiz' || session.key !== location.hash) && guardado && !guardado.hecho && guardado.list && guardado.i < guardado.list.length) {
    session = { kind: 'quiz', key: guardado.key, modo: guardado.modo, id: guardado.id, list: guardado.list, i: guardado.i, picked: null, ok: guardado.ok, fallos: guardado.fallos || [], back: guardado.back };
    toast(`Seguís donde dejaste: pregunta ${guardado.i + 1} de ${guardado.list.length}`);
  }
  if (!session || session.kind !== 'quiz' || session.key !== location.hash) {
    let pool = [];
    let temas = temasDe(m);
    if (modo === 'tema') temas = [TEMAS.get(id)?.tema].filter(Boolean);
    if (modo === 'unidad') temas = (m.unidades.find((u) => u.id === id)?.temas) || [];
    if (modo === 'parcial') { const pa = parciales(m)[+id]; temas = m.unidades.filter((u) => pa && pa.unidades.includes(u.id)).flatMap((u) => u.temas); }
    for (const t of temas) for (const q of items(t.id).quiz) pool.push({ ...q, temaId: t.id });
    const n = modo === 'tema' ? pool.length : modo === 'unidad' ? Math.min(15, pool.length) : modo === 'parcial' ? Math.min(20, pool.length) : modo === 'total' ? Math.min(30, pool.length) : 5;
    const list = modo === 'tema' ? shuffle(pool).sort((a, b) => vecesVista(a.id) - vecesVista(b.id)) : weightedPick(pool, n, (q) => {
      const last = state.history.filter((h) => h.itemId === q.id).slice(-1)[0];
      return (last ? (last.ok ? 0.25 : 2.5) : 3) * (1 + prioridad(TEMAS.get(q.temaId).tema) / 3);
    });
    // En los tests de unidad, parcial o total: al menos una pregunta por tema, después ponderado.
    let lista = list;
    if (modo === 'unidad' || modo === 'parcial' || modo === 'total') {
      const base = [];
      for (const t of temas) {
        const qs = shuffle(pool.filter((q) => q.temaId === t.id)).sort((a, b) => vecesVista(a.id) - vecesVista(b.id));
        if (qs.length) base.push(qs[0]);
      }
      const resto = list.filter((q) => !base.includes(q));
      lista = shuffle([...base, ...resto].slice(0, Math.max(n, base.length)));
    }
    lista = lista.map((q) => { const ord = shuffle(q.ops.map((_, k) => k)); return { ...q, ops: ord.map((k) => q.ops[k]), ok: ord.indexOf(q.ok) }; });
    session = { kind: 'quiz', key: location.hash, modo, id, list: lista, i: 0, picked: null, ok: 0, fallos: [], back: modo === 'tema' ? `#/tema/${id}` : modo === 'unidad' || modo === 'parcial' || modo === 'total' ? '#/temario' : '#/practicar' };
  }
  const s = session;
  const uq = modo === 'unidad' ? m.unidades.find((u) => u.id === id) : null;
  top = { kicker: 'Quiz', title: modo === 'rapido' ? 'Quiz rápido' : modo === 'unidad' ? `Test de la Unidad ${uq?.num || ''}` : modo === 'parcial' ? `Test: ${parciales(m)[+id]?.nombre || 'parcial'}` : modo === 'total' ? `Test final: Unidades ${m.unidades[0].num} a ${m.unidades[m.unidades.length - 1].num}` : 'Quiz del tema', back: s.back };
  if (!s.list.length) { view.innerHTML = `<div class="empty">No hay preguntas para esto todavía.</div>`; return; }
  if (s.i >= s.list.length) {
    const pct = Math.round((s.ok / s.list.length) * 100);
    const fallados = [...new Set(s.fallos)].map((tid) => TEMAS.get(tid)?.tema).filter(Boolean);
    view.innerHTML = `<div class="card col" style="gap:12px;text-align:center;padding:28px"><span class="kicker">Resultado</span><span class="timer">${s.ok}/${s.list.length}</span><p class="muted">${pct >= 80 ? 'Muy bien.' : 'Los temas que fallaste suben en la lista de "Para hoy".'}</p></div>
    ${fallados.length ? `<section class="col" style="gap:8px"><span class="kicker">Releé estos antes de seguir</span><div class="card" style="padding:4px 0">${fallados.map((t) => `<a class="topic" href="#/tema/${t.id}" style="border-top:none">${iconoTema(t)}<span class="tn">${esc(t.nombre)}</span></a>`).join('')}</div></section>` : ''}
    ${siguientePaso(m, modo, id)}
    ${modo !== 'rapido' ? `<div class="col" style="gap:6px"><button class="btn block" data-act="renovar" data-modo="${modo}" data-id="${esc(id || '')}">${I.sparkle} Nuevas preguntas</button><span class="small" id="renovar-out" style="color:var(--accent)">${esc(renovarEstado)}</span></div>` : ''}
    <div class="btnrow"><a class="btn ghost" href="${s.back}">Volver</a><button class="btn ghost" data-act="again">Repetir el test</button></div>`;
    return;
  }
  const q = s.list[s.i];
  const letters = 'ABCDEF';
  view.innerHTML = `
    <div class="bar">${s.list.map((_, k) => `<span style="background:${k < s.i ? 'var(--ok)' : k === s.i ? 'var(--accent)' : 'var(--line2)'}"></span>`).join('')}</div>
    <span class="chip acc" style="align-self:flex-start">${esc(TEMAS.get(q.temaId)?.tema.nombre || '')}</span>
    <h2 class="qtitle">${esc(q.q)}</h2>
    <div class="col" style="gap:10px">
      ${q.ops.map((o, k) => {
        let cls = '';
        if (s.picked !== null) { if (k === q.ok) cls = 'good'; else if (k === s.picked) cls = 'bad'; }
        return `<button class="opt ${cls}" data-act="pick" data-k="${k}" ${s.picked !== null ? 'disabled' : ''}><span class="let">${letters[k]}</span><span class="grow">${esc(o)}</span></button>`;
      }).join('')}
    </div>
    ${s.picked !== null ? `<div class="fb ${s.picked === q.ok ? 'good' : 'bad'}"><b style="font-size:15px">${s.picked === q.ok ? 'Correcto' : 'Era la ' + letters[q.ok] + ': ' + esc(q.ops[q.ok])}</b><span><b>Por qué:</b> ${esc(q.exp || `la respuesta correcta es "${q.ops[q.ok]}".`)}</span><a href="#/tema/${q.temaId}" style="font-size:13px;font-weight:600;text-decoration:underline">Repasar este tema</a></div>
      <button class="btn block" data-act="next">${s.i + 1 < s.list.length ? 'Siguiente' : 'Ver resultado'}</button>` : `<p class="small muted" style="text-align:center">Elegí una opción. Funciona sin conexión.</p>`}`;
};

// ---------- Oral: simulacro y práctica ----------
ROUTES.oral = (modo, id) => {
  const m = materiaActual();
  if (!session || session.kind !== 'oral' || session.key !== location.hash) {
    let temas = temasDe(m);
    if (modo === 'tema') temas = [TEMAS.get(id)?.tema].filter(Boolean);
    if (modo === 'unidad') temas = (m.unidades.find((u) => u.id === id)?.temas) || [];
    let list = [];
    if (modo === 'final') {
      // Una pregunta por unidad como mínimo, el resto ponderado por debilidad.
      for (const u of m.unidades) {
        const pool = u.temas.flatMap((t) => items(t.id).oral.map((o) => ({ ...o, temaId: t.id })));
        list.push(...weightedPick(pool, 1, (o) => 1 + prioridad(TEMAS.get(o.temaId).tema)));
      }
      const rest = temas.flatMap((t) => items(t.id).oral.map((o) => ({ ...o, temaId: t.id }))).filter((o) => !list.find((x) => x.id === o.id));
      list.push(...weightedPick(rest, Math.max(0, 6 - list.length), (o) => 1 + prioridad(TEMAS.get(o.temaId).tema)));
      list = shuffle(list);
    } else {
      const pool = temas.flatMap((t) => items(t.id).oral.map((o) => ({ ...o, temaId: t.id })));
      list = modo === 'tema' ? pool : weightedPick(pool, 5, (o) => { const c = state.srs[o.id]; return (c ? (isDue(c) ? 2 : 0.5) : 1.5) * (1 + prioridad(TEMAS.get(o.temaId).tema) / 2); });
    }
    session = { kind: 'oral', key: location.hash, modo, list, i: 0, phase: 'q', start: Date.now(), qStart: Date.now(), checked: {}, answer: '', results: [], back: modo === 'tema' ? `#/tema/${id}` : '#/practicar' };
  }
  const s = session;
  top = { kicker: modo === 'final' ? 'Simulacro de final oral' : 'Práctica de oral', title: modo === 'final' ? 'Mesa de examen' : 'Oral', back: s.back };
  if (!s.list.length) { view.innerHTML = `<div class="empty">No hay preguntas de oral para esto todavía.</div>`; return; }
  if (s.i >= s.list.length) return renderOralFin(s);
  const o = s.list[s.i];
  const ref = TEMAS.get(o.temaId);
  view.innerHTML = `
    <div class="row"><div class="bar grow">${s.list.map((_, k) => `<span style="background:${k < s.i ? 'var(--ok)' : k === s.i ? 'var(--accent)' : 'var(--line2)'}"></span>`).join('')}</div><span class="timer" id="clock" style="font-size:20px">0:00</span></div>
    <span class="chip acc" style="align-self:flex-start">Unidad ${esc(ref?.unidad.num)} · ${esc(ref?.tema.nombre)}</span>
    <h2 class="qtitle">${esc(o.q)}</h2>
    <div class="btnrow"><button class="btn ghost sm" data-act="speak" data-text="${esc(o.q)}">${I.play} Leer la pregunta</button></div>
    ${s.phase === 'q' ? `
      <p class="small muted" style="line-height:1.5">Respondé en voz alta como en la mesa, entre 1 y 3 minutos. Si querés que la IA te corrija, dictá la respuesta con el micrófono del teclado.</p>
      <label class="lbl" for="ans">Tu respuesta (opcional)</label>
      <textarea id="ans" placeholder="Tocá acá y usá el micrófono del teclado para dictar">${esc(s.answer)}</textarea>
      <button class="btn block" data-act="oral-reveal">Ya respondí: ver puntos clave</button>` : `
      <section class="card col" style="gap:0;padding:6px 16px">
        <span class="kicker" style="padding:10px 0 6px">Marcá lo que mencionaste</span>
        ${(o.guia || []).map((g, k) => `<label class="check"><input type="checkbox" data-act="oral-check" data-k="${k}" ${s.checked[k] ? 'checked' : ''}><span>${esc(g)}</span></label>`).join('')}
      </section>
      ${s.answer && state.settings.geminiKey ? `<button class="btn ghost block" data-act="oral-ia">${I.sparkle} Que la IA evalúe mi respuesta</button>` : ''}
      <div id="ia-out"></div>
      <span class="small muted" style="text-align:center">¿Cómo te salió?</span>
      <div class="rate">${[[1, 'Mal'], [2, 'Flojo'], [3, 'Bien'], [4, 'Muy bien']].map(([g, n]) => `<button data-act="oral-grade" data-g="${g}" style="${g === sugerida(s, o) ? 'border:2px solid var(--accent)' : ''}">${n}<small>${nextLabel(state.srs[o.id], g)}</small></button>`).join('')}</div>`}`;
  const clock = $('#clock');
  const tick = () => { if (!clock.isConnected) return; const sec = Math.floor((Date.now() - (s.modo === 'final' ? s.start : s.qStart)) / 1000); clock.textContent = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`; };
  tick();
  const iv = setInterval(tick, 1000);
  cleanup = () => { clearInterval(iv); const a = $('#ans'); if (a) s.answer = a.value; };
};

function sugerida(s, o) {
  const n = (o.guia || []).length || 1;
  const r = Object.values(s.checked).filter(Boolean).length / n;
  return r < 0.35 ? 1 : r < 0.65 ? 2 : r < 0.9 ? 3 : 4;
}

function renderOralFin(s) {
  const ok = s.results.filter((r) => r.g >= 3).length;
  const mins = Math.round((Date.now() - s.start) / 60000);
  const flojos = s.results.filter((r) => r.g <= 2);
  view.innerHTML = `
    <div class="card col" style="gap:10px;text-align:center;padding:24px"><span class="kicker">Resultado</span><span class="timer">${ok}/${s.results.length} bien</span><span class="muted small">${mins} min en total</span></div>
    ${flojos.length ? `<section class="col" style="gap:8px"><span class="kicker">Para repasar</span><div class="card" style="padding:4px 0">${flojos.map((r) => `<a class="topic" href="#/tema/${r.temaId}" style="border-top:none">${iconoTema(TEMAS.get(r.temaId).tema)}<span class="tn">${esc(TEMAS.get(r.temaId).tema.nombre)}</span></a>`).join('')}</div></section>` : ''}
    <div class="btnrow"><a class="btn ghost" href="${s.back}">Volver</a><button class="btn" data-act="again">Otra mesa</button></div>`;
}

// ---------- Método Feynman ----------
ROUTES.feynman = (id) => {
  const m = materiaActual();
  top = { kicker: 'Método Feynman', title: 'Explicalo vos', back: '#/practicar' };
  if (!id) {
    const sug = [...temasDe(m)].filter((t) => estado(t.id) !== 'pendiente').sort((a, b) => prioridad(b) - prioridad(a));
    const lista = sug.length ? sug : temasDe(m);
    view.innerHTML = `<p class="muted" style="line-height:1.5">Elegí un tema y explicalo con tus palabras, como si se lo contaras a alguien que no cursó la materia. Donde te trabás está lo que todavía no entendiste.</p>
      <div class="card" style="padding:4px 0">${lista.map((t) => `<a class="topic" href="#/feynman/${t.id}" style="border-top:none">${iconoTema(t)}<span class="tn">${esc(t.nombre)}</span></a>`).join('')}</div>`;
    return;
  }
  const ref = TEMAS.get(id);
  const t = ref.tema;
  const guia = items(id).oral.flatMap((o) => o.guia || []).slice(0, 8);
  view.innerHTML = `
    <h2 class="qtitle">${esc(t.nombre)}</h2>
    <p class="small muted" style="line-height:1.5">Explicalo en voz alta o dictalo acá. Usá un ejemplo propio y evitá repetir frases del apunte.</p>
    <textarea id="fey" style="min-height:180px" placeholder="Tocá acá y dictá con el micrófono del teclado"></textarea>
    <div class="btnrow">
      ${state.settings.geminiKey ? `<button class="btn" data-act="feynman-ia" data-id="${id}">${I.sparkle} Evaluar con IA</button>` : ''}
      <button class="btn ghost" data-act="feynman-self" data-id="${id}">Comparar con el resumen</button>
    </div>
    <div id="ia-out"></div>
    <section id="fey-self" hidden class="card col" style="gap:0;padding:6px 16px">
      <span class="kicker" style="padding:10px 0 6px">¿Lo dijiste?</span>
      ${guia.map((g) => `<label class="check"><input type="checkbox"><span>${esc(g)}</span></label>`).join('')}
    </section>`;
};

// ---------- Escuchar ----------
// Quita oraciones que repiten casi lo mismo (por ejemplo, una definición que está en tus apuntes y también en lo completado por IA).
function sinRepetir(textos) {
  const vistos = [];
  const clave = (o) => new Set(o.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').match(/[a-zñ]{4,}/g) || []);
  const parecido = (a, b) => { if (!a.size || !b.size) return 0; let n = 0; for (const w of a) if (b.has(w)) n++; return n / Math.min(a.size, b.size); };
  return textos.map((txt) => {
    const oraciones = txt.match(/[^.!?]+[.!?]*/g) || [txt];
    const quedan = [];
    for (const o of oraciones) {
      const k = clave(o);
      if (k.size >= 3 && vistos.some((v) => parecido(k, v) >= 0.7)) continue;
      if (k.size) vistos.push(k);
      quedan.push(o.trim());
    }
    return quedan.join(' ');
  });
}

function segmentosTema(id, conPausas) {
  const ref = TEMAS.get(id);
  if (!ref) return [];
  const t = ref.tema;
  const crudos = [];
  for (const b of t.bloques || []) {
    if (b.src === 'grafico') { if (DIAGRAMS[b.id]) crudos.push(`${DIAGRAMS[b.id].titulo}. ${DIAGRAMS[b.id].uso}`); continue; }
    crudos.push(plain((b.md || '').replace(/^Este tema está en el programa y no aparece en tus apuntes\.\s*/, '').replace(/^"[^"]*" figura como título, sin desarrollo\.\s*/, '')));
  }
  for (const b of state.extra[id] || []) crudos.push(plain(b.md));
  const segs = [{ text: `${t.nombre}.`, kind: 'titulo', pause: 0.8 }];
  for (const txt of sinRepetir(crudos)) if (txt.trim()) segs.push({ text: txt, kind: 'texto', pause: 0.4 });
  if (conPausas) {
    for (const o of items(id).oral.slice(0, 2)) {
      segs.push({ text: `Pregunta. ${o.q} Respondé en voz alta.`, kind: 'pregunta', pause: 12 });
      segs.push({ text: `Puntos clave: ${(o.guia || []).join('. ')}.`, kind: 'respuesta', pause: 1 });
    }
  }
  return segs;
}

function palabras(id) { return segmentosTema(id, false).reduce((a, s) => a + s.text.split(/\s+/).length, 0); }

function escucharTema(id) {
  player.setRate(state.settings.rate || 1);
  player.play(TEMAS.get(id).tema.nombre, [{ id, title: TEMAS.get(id).tema.nombre }]);
}

function escucharUnidad(uid) {
  const u = materiaActual().unidades.find((x) => x.id === uid);
  if (!u) return;
  player.setRate(state.settings.rate || 1);
  u.temas.forEach((t) => setEstado(t.id, 'visto', true));
  // Todos con voz natural: uno tras otro. Si no, una sola lectura continua de la unidad entera.
  if (u.temas.every((t) => state.audios[t.id])) player.play(`Unidad ${u.num}: ${u.nombre}`, u.temas.map((t) => ({ id: t.id, title: t.nombre })));
  else player.play(`Unidad ${u.num}: ${u.nombre}`, [{ id: 'unidad:' + u.id, title: `Unidad ${u.num}: ${u.nombre}` }]);
}

async function descargarUnidad(uid, btn) {
  const u = materiaActual().unidades.find((x) => x.id === uid);
  const faltan = u.temas.filter((t) => !state.audios[t.id]);
  if (faltan.length) { toast(`Faltan ${faltan.length} audios de esta unidad. Tocá "Generar todos" primero.`); return; }
  if (btn) btn.disabled = true;
  try {
    const chunks = []; let rate = 0;
    for (const t of u.temas) {
      const a = await kv.get('audio:' + t.id);
      if (!a) continue;
      const buf = new Uint8Array(await a.blob.arrayBuffer());
      const dv = new DataView(buf.buffer);
      const r = dv.getUint32(24, true);
      if (!rate) rate = r;
      chunks.push(buf.slice(44));
      chunks.push(G.silence(1.5, rate));
    }
    const blob = G.makeWav(chunks, rate || 24000);
    const name = `Unidad ${u.num} - ${u.nombre}`.replace(/[^\p{L}\p{N} ._-]/gu, '').slice(0, 70) + '.wav';
    const file = new File([blob], name, { type: 'audio/wav' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) { try { await navigator.share({ files: [file], title: name }); return; } catch (e) { if (e.name === 'AbortError') return; } }
    const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 8000);
  } catch (e) { toast('No se pudo armar el archivo: ' + e.message); }
  finally { if (btn) btn.disabled = false; }
}

function escucharRepaso(min = 20) {
  const m = materiaActual();
  const orden = [...temasDe(m)].sort((a, b) => prioridad(b) - prioridad(a));
  let total = 0;
  const elegidos = [];
  for (const t of orden) {
    const mins = state.audios[t.id] ? (state.audios[t.id].dur || 300) / 60 : palabras(t.id) / 150 + (state.settings.pausas ? 0.6 : 0);
    if (total + mins > min && elegidos.length) break;
    total += mins;
    elegidos.push(t);
  }
  player.setRate(state.settings.rate || 1);
  player.play(`Repaso: ${elegidos.length} temas`, elegidos.map((t) => ({ id: t.id, title: t.nombre })));
  toast(`Repaso de ${elegidos.length} temas, unos ${Math.round(total)} minutos`);
}

player.configure({
  getBlob: async (id) => { try { const a = await kv.get('audio:' + id); return a ? a.blob : null; } catch (e) { return null; } },
  hasBlob: (id) => !id.startsWith('unidad:') && !!state.audios[id],
  getSegments: (id) => {
    if (id.startsWith('unidad:')) {
      const u = materiaActual().unidades.find((x) => x.id === id.slice(7));
      return [{ text: `Unidad ${u.num}. ${u.nombre}.`, kind: 'titulo', pause: 1 }, ...u.temas.flatMap((t) => [...segmentosTema(t.id, false), { text: '', kind: 'texto', pause: 1.2 }])];
    }
    return segmentosTema(id, state.settings.pausas);
  },
  onItem: (id) => { if (!id.startsWith('unidad:')) setEstado(id, 'visto', true); },
});

// ---------- Audios con voz natural (Gemini) ----------
const audioJobs = new Map(); // temaId -> texto de estado
async function generarAudio(id) {
  if (audioJobs.has(id)) return;
  const ref = TEMAS.get(id);
  const t = ref.tema;
  const charla = state.settings.audioEstilo === 'charla';
  const base = [...bloquesTema(t), ...(state.extra[id] || [])].map((b) => b.src === 'grafico' ? (DIAGRAMS[b.id] ? `Gráfico: ${DIAGRAMS[b.id].titulo}. ${DIAGRAMS[b.id].uso}` : '') : b.md).join('\n\n');
  const orales = items(id).oral.slice(0, 2).map((o) => `Pregunta: ${o.q} Puntos clave: ${(o.guia || []).join('; ')}`).join('\n');
  const setJob = (txt) => { audioJobs.set(id, txt); refreshEscuchar(); };
  try {
    setJob('Escribiendo el guion...');
    const guion = await G.generate(state.settings, { temperature: 0.6, parts: [{ text: `Materia: ${ref.materia.nombre}. Tema: ${t.nombre}.
Material:
${base}
${orales}

Escribí un guion para escuchar mientras el alumno entrena o camina, para preparar un final oral. Entre 600 y 900 palabras.
${charla ? 'Formato: diálogo entre A (docente que explica) y B (alumna que pregunta y resume). Cada línea empieza con "A:" o "B:".' : 'Formato: un solo narrador, docente, hablando directo al alumno.'}
Estilo: español rioplatense, oral, frases cortas, un ejemplo concreto, sin listas ni símbolos. Empezá diciendo el nombre del tema.
Incluí dos momentos de práctica: hacé una pregunta de examen, escribí la marca [PAUSA] sola en una línea, y después da la respuesta modelo breve.
Cerrá con un resumen de tres oraciones. No inventes datos que no estén en el material.` }] });
    const partes = guion.split(/\n?\s*\[PAUSA\]\s*\n?/i);
    const voices = { A: state.settings.vozA || 'Kore', B: state.settings.vozB || 'Puck' };
    const chunks = []; let rate = 24000;
    for (let i = 0; i < partes.length; i++) {
      let turns = [];
      if (charla) {
        for (const line of partes[i].split('\n').map((x) => x.trim()).filter(Boolean)) {
          const m2 = line.match(/^([AB])\s*:\s*(.*)$/);
          if (m2) turns.push({ speaker: m2[1], text: m2[2] }); else if (turns.length) turns[turns.length - 1].text += ' ' + line; else turns.push({ speaker: 'A', text: line });
        }
      } else turns = [{ text: partes[i].replace(/\n+/g, ' ').trim() }];
      // Grupos de hasta ~2500 caracteres por llamada
      const grupos = []; let g = []; let n = 0;
      for (const tu of turns) { if (n + tu.text.length > 2500 && g.length) { grupos.push(g); g = []; n = 0; } g.push(tu); n += tu.text.length; }
      if (g.length) grupos.push(g);
      for (let k = 0; k < grupos.length; k++) {
        setJob(`Generando voz: parte ${i + 1}.${k + 1}...`);
        const r = await G.speak(state.settings, grupos[k], { voices, onWait: (sec) => setJob(`Límite gratuito: reintento en ${sec} s...`) });
        rate = r.rate; chunks.push(...r.pcm);
      }
      if (i < partes.length - 1) chunks.push(G.silence(10, rate));
    }
    const blob = G.makeWav(chunks, rate);
    const dur = (blob.size - 44) / (rate * 2);
    await kv.set('audio:' + id, { blob, fecha: Date.now(), dur, estilo: charla ? 'charla' : 'narrador', guion });
    state.audios[id] = { fecha: Date.now(), dur, size: blob.size, estilo: charla ? 'charla' : 'narrador' };
    save('audios');
    audioJobs.delete(id);
    toast(`Audio listo: ${t.nombre}`);
  } catch (e) {
    audioJobs.set(id, 'Error: ' + (e.message || e));
    setTimeout(() => { audioJobs.delete(id); refreshEscuchar(); }, 8000);
  }
  refreshEscuchar();
}

async function generarAudiosUnidad(uid) {
  const u = materiaActual().unidades.find((x) => x.id === uid);
  for (const t of u.temas) if (!state.audios[t.id]) await generarAudio(t.id);
}

async function borrarAudio(id) { await kv.del('audio:' + id); delete state.audios[id]; save('audios'); refreshEscuchar(); }

async function compartirAudio(id) {
  const a = await kv.get('audio:' + id);
  if (!a) return;
  const name = TEMAS.get(id).tema.nombre.replace(/[^\p{L}\p{N} ._-]/gu, '').slice(0, 60) + '.wav';
  const file = new File([a.blob], name, { type: 'audio/wav' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) { try { await navigator.share({ files: [file], title: name }); return; } catch (e) { if (e.name === 'AbortError') return; } }
  const el = document.createElement('a'); el.href = URL.createObjectURL(file); el.download = name; el.click(); setTimeout(() => URL.revokeObjectURL(el.href), 5000);
}

function refreshEscuchar() { if (location.hash.startsWith('#/escuchar')) ROUTES.escuchar(); }

let escOff = null;
let escLast = 0;
ROUTES.escuchar = () => {
  const m = materiaActual();
  top = { kicker: m?.nombre || '', title: 'Escuchar' };
  const st = player.status();
  const fmt = (x) => `${Math.floor(x / 60)}:${String(Math.floor(x % 60)).padStart(2, '0')}`;
  const puedeGenerar = !!state.settings.geminiKey && navigator.onLine;
  const nAudios = Object.keys(state.audios).length;
  const scroll = window.scrollY;
  view.innerHTML = `
    <section class="card listen col" style="gap:16px;padding:20px">
      <div class="col" style="gap:4px">
        <span class="kicker" style="color:#8E9BFF">${st.playing ? (st.natural ? 'Reproduciendo · voz natural' : 'Reproduciendo · voz del dispositivo') : st.total ? 'En pausa' : 'Nada en reproducción'}${st.total > 1 ? ` · ${st.pos + 1} de ${st.total}` : ''}</span>
        <span style="font-family:var(--head);font-size:22px;font-weight:600;line-height:1.2">${esc(st.item || 'Elegí un tema o armá un repaso')}</span>
        <span class="small muted" style="min-height:36px;line-height:1.4">${esc(st.natural ? `${fmt(st.time)} / ${fmt(st.dur)}` : (st.line || '').slice(0, 120))}</span>
      </div>
      <div class="pbar" style="background:#2C3038"><i style="width:${(st.progress || 0) * 100}%;background:#8E9BFF"></i></div>
      <div class="row" style="justify-content:space-between">
        <button class="ctl" data-act="rate" aria-label="Velocidad">${String(state.settings.rate).replace('.', ',')}x</button>
        <button class="ctl" style="border:none;width:52px;height:52px" data-act="seek" data-n="-15" aria-label="Retroceder">${I.rew}</button>
        <button class="bigplay" data-act="tts-toggle" aria-label="${st.playing ? 'Pausar' : 'Reproducir'}">${st.playing ? I.pause : I.play}</button>
        <button class="ctl" style="border:none;width:52px;height:52px" data-act="seek" data-n="15" aria-label="Adelantar">${I.fwd}</button>
        <button class="ctl" data-act="pnext" aria-label="Siguiente tema">${I.back.replace('m15 18-6-6 6-6', 'm9 18 6-6-6-6')}</button>
      </div>
      <div class="row small" style="justify-content:space-between;gap:8px;flex-wrap:wrap">
        <button class="ctl ${state.settings.pausas ? 'on' : ''}" style="width:auto;padding:0 12px;font-size:12px" data-act="pausas">${state.settings.pausas ? 'Pausas para responder: sí' : 'Pausas para responder: no'}</button>
        <span class="muted">${nAudios} audios con voz natural</span>
      </div>
    </section>
    <button class="btn block" data-act="listen-review">Armar repaso de 20 min</button>
    ${!state.settings.geminiKey ? `<p class="small muted" style="line-height:1.5">Para descargar audios con voz natural cargá la clave de Gemini en Ajustes. Mientras tanto se usa la voz del dispositivo.</p>` : ''}
    ${(m?.unidades || []).map((u) => `<section class="col" style="gap:0">
      <div class="row" style="padding:8px 0"><span class="kicker grow">${esc(u.num)} · ${esc(u.nombre)}</span>${puedeGenerar && u.temas.some((t) => !state.audios[t.id]) ? `<button class="btn ghost sm" style="height:32px;font-size:12px" data-act="gen-unidad" data-id="${u.id}">Generar todos</button>` : ''}</div>
      <div class="btnrow" style="padding-bottom:6px"><button class="btn sm" data-act="listen-unidad" data-id="${u.id}">${I.play} Escuchar la unidad entera · ${Math.max(1, Math.round(u.temas.reduce((a, t) => a + (state.audios[t.id] ? state.audios[t.id].dur / 60 : palabras(t.id) / 150), 0)))} min</button>${u.temas.every((t) => state.audios[t.id]) ? `<button class="btn ghost sm" data-act="dl-unidad" data-id="${u.id}">${I.download} Guardar unidad</button>` : ''}</div>
      ${u.temas.map((t) => { const a = state.audios[t.id]; const job = audioJobs.get(t.id); return `<div class="qrow">
        <button class="playbtn" data-act="listen-tema" data-id="${t.id}" aria-label="Escuchar ${esc(t.nombre)}">${I.play}</button>
        <span class="col grow" style="gap:2px"><span style="font-size:15px;font-weight:500">${esc(t.nombre)}</span>
          <span class="small ${job ? '' : 'muted'}" style="${job ? 'color:var(--accent)' : ''}">${job ? esc(job) : a ? `Voz natural · ${Math.max(1, Math.round(a.dur / 60))} min · ${(a.size / 1048576).toFixed(0)} MB` : `Voz del dispositivo · ${Math.max(1, Math.round(palabras(t.id) / 150))} min`}</span></span>
        ${job ? '<span class="spinner"></span>' : a ? `<button class="btn ghost sm" style="height:32px;padding:0 10px;font-size:12px" data-act="del-audio" data-id="${t.id}" aria-label="Borrar audio">Borrar</button>` : puedeGenerar ? `<button class="btn ghost sm" style="height:32px;padding:0 10px;font-size:12px" data-act="gen-audio" data-id="${t.id}">Generar</button>` : ''}
      </div>`; }).join('')}
    </section>`).join('')}
    <p class="small muted" style="line-height:1.5">Con la voz del iPhone la pantalla queda prendida mientras escuchás, porque el iPhone corta esa voz al bloquearse. Bajá el brillo si querés. Para escuchar con la pantalla apagada, generá los audios con voz natural y usá "Guardar unidad": el archivo suena bloqueado desde Archivos.</p>`;
  window.scrollTo(0, scroll);
  if (escOff) escOff();
  escOff = player.onChange(() => { const now = Date.now(); if (now - escLast > 900 && location.hash.startsWith('#/escuchar')) { escLast = now; ROUTES.escuchar(); } });
  cleanup = () => { if (escOff) { escOff(); escOff = null; } };
};

function renderPlayer() {
  const p = $('#player');
  const st = player.status();
  const onListen = location.hash.startsWith('#/escuchar');
  if (!st.total || onListen) { p.hidden = true; return; }
  p.hidden = false;
  p.innerHTML = `<span class="mp-t">${esc(st.item || st.title)}</span><button data-act="tts-toggle" aria-label="${st.playing ? 'Pausar' : 'Reproducir'}">${st.playing ? I.pause : I.play}</button><button data-act="tts-stop" aria-label="Cerrar">${I.close}</button>`;
}
player.onChange(() => { clearTimeout(renderPlayer._t); renderPlayer._t = setTimeout(renderPlayer, 300); });

// ---------- Más: material, ajustes, respaldo ----------
ROUTES.mas = () => {
  top = { kicker: `Studio v${VERSION}`, title: 'Más' };
  view.innerHTML = `
    <section class="card col" style="gap:10px">
      <b>Abrir en la computadora</b>
      <p class="small muted" style="line-height:1.5">Copiá este link y abrilo en Chrome, Edge o Safari de la compu. Para pasar tu avance usá Respaldo o la sincronización.</p>
      <input type="text" readonly value="${esc(appURL())}" data-act="sel" aria-label="Link de la app">
      <div class="btnrow"><button class="btn sm" data-act="copy-link">Copiar link</button><button class="btn ghost sm" data-act="share-link">Compartir</button></div>
    </section>
    <a class="card row" href="#/cargar"><span class="playbtn">${I.upload}</span><span class="col grow" style="gap:2px"><b>Cargar material</b><span class="small muted">Apuntes, PDF, Word, fotos, clases grabadas</span></span></a>
    <a class="card row" href="#/materias"><span class="playbtn">${I.book}</span><span class="col grow" style="gap:2px"><b>Materias</b><span class="small muted">Elegir cuál estudiar, crear, archivar</span></span></a>
    <a class="card row" href="#/materia/tesis"><span class="playbtn">${I.mic}</span><span class="col grow" style="gap:2px"><b>Defensa de tesis</b><span class="small muted">Subí la tesis: preguntas del tribunal, puntos débiles y guion</span></span></a>
    <a class="card row" href="#/sprint"><span class="playbtn">${I.list}</span><span class="col grow" style="gap:2px"><b>Sprint</b><span class="small muted">Objetivo de unos días, tablero y retro</span></span></a>
    <a class="card row" href="#/ajustes"><span class="playbtn">${I.gear}</span><span class="col grow" style="gap:2px"><b>Ajustes</b><span class="small muted">Gemini, voces, IAs de respaldo, sincronización</span></span></a>
    <section class="card col" style="gap:10px">
      <b>Respaldo</b>
      <p class="small muted" style="line-height:1.5">Tu avance vive en este dispositivo. Exportalo para pasarlo a la compu o guardarlo en Archivos. La clave de Gemini no se exporta.</p>
      <div class="btnrow"><button class="btn ghost sm" data-act="export">${I.download} Exportar</button><label class="btn ghost sm" style="cursor:pointer">${I.upload} Importar<input type="file" accept="application/json,.json" data-act="import" hidden></label></div>
    </section>
    <section class="card col" style="gap:10px">
      <b>Versión ${VERSION}</b>
      <p class="small muted">El botón de arriba a la derecha busca e instala actualizaciones sin borrar tus datos.</p>
      <button class="btn ghost sm" data-act="update">${I.refresh} Buscar actualización</button>
    </section>`;
};

ROUTES.ajustes = () => {
  top = { kicker: 'Más', title: 'Ajustes', back: '#/mas' };
  const st = state.settings;
  const vs = tts.listVoices();
  const m = materiaActual();
  view.innerHTML = `
    <section class="card col" style="gap:10px">
      <b>Gemini</b>
      <p class="small muted" style="line-height:1.5">Se usa para procesar material nuevo y corregir respuestas. Sacás la clave gratis en aistudio.google.com. Queda guardada solo en este dispositivo.</p>
      <label class="lbl" for="gk">Clave</label>
      <input id="gk" type="password" autocomplete="off" value="${esc(st.geminiKey)}" placeholder="Pegá tu clave">
      <div class="row"><button class="btn sm" data-act="save-key">Guardar y probar</button><span class="small muted grow" id="gk-out">${st.geminiModel ? 'Modelo: ' + esc(st.geminiModel) : ''}</span></div>
      ${barraIA()}
      <label class="lbl" for="lim">Pedidos gratis por día (aproximado)</label>
      <input id="lim" type="text" inputmode="numeric" data-act="set" data-k="limiteIA" value="${esc(st.limiteIA || 250)}">
      <p class="small muted" style="line-height:1.5">Google no informa cuánto cupo te queda: la app cuenta tus pedidos de hoy y avisa cuando Gemini responde que se terminó. Si ves que se corta antes o después, ajustá el número. El cupo se renueva a la medianoche de California (las ${horaRenovacion()} en tu hora).</p>
    </section>
    <section class="card col" style="gap:10px">
      <b>Voz</b>
      <label class="lbl" for="voz">Voz para escuchar</label>
      <select id="voz" data-act="voice"><option value="">Automática (prioriza español rioplatense)</option>${vs.map((v) => `<option value="${esc(v.voiceURI)}" ${st.voice === v.voiceURI ? 'selected' : ''}>${esc(v.name)} · ${esc(v.lang)}</option>`).join('')}</select>
      <button class="btn ghost sm" data-act="speak" data-text="Hola. Esta es la voz que vas a escuchar en tus repasos.">${I.play} Probar voz</button>
      <p class="small muted" style="line-height:1.5">En iPhone podés bajar más voces en Ajustes › Accesibilidad › Contenido leído › Voces › Español.</p>
    </section>
    <section class="card col" style="gap:10px">
      <b>Audios con voz natural (Gemini)</b>
      <label class="lbl" for="aes">Estilo</label>
      <select id="aes" data-act="set" data-k="audioEstilo"><option value="narrador" ${st.audioEstilo !== 'charla' ? 'selected' : ''}>Un docente que explica (recomendado)</option><option value="charla" ${st.audioEstilo === 'charla' ? 'selected' : ''}>Charla entre docente y alumna</option></select>
      <div class="grid2"><div class="col"><label class="lbl" for="va">Voz principal</label><select id="va" data-act="set" data-k="vozA">${G.VOICES.map((v) => `<option ${st.vozA === v ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
      <div class="col"><label class="lbl" for="vb">Segunda voz</label><select id="vb" data-act="set" data-k="vozB">${G.VOICES.map((v) => `<option ${st.vozB === v ? 'selected' : ''}>${v}</option>`).join('')}</select></div></div>
      <p class="small muted" style="line-height:1.5">Los audios se generan desde Escuchar. Si cambiás de voz, los ya generados quedan como estaban.</p>
    </section>
    <section class="card col" style="gap:10px">
      <b>IAs de respaldo (opcional)</b>
      <p class="small muted" style="line-height:1.5">Si Gemini se queda sin cupo, el texto se procesa con estas. Las dos tienen cuentas gratuitas: console.groq.com y openrouter.ai.</p>
      <label class="lbl" for="gq">Clave de Groq</label><input id="gq" type="password" data-act="set" data-k="groqKey" value="${esc(st.groqKey || '')}" autocomplete="off">
      <label class="lbl" for="orr">Clave de OpenRouter</label><input id="orr" type="password" data-act="set" data-k="openrouterKey" value="${esc(st.openrouterKey || '')}" autocomplete="off">
    </section>
    <section class="card col" style="gap:10px" id="sync-sec">
      <b>Sincronizar iPhone y computadora</b>
      <p class="small muted" style="line-height:1.5">Con una cuenta gratuita de Supabase tu avance pasa de un dispositivo al otro. Los audios no se sincronizan, porque ocupan mucho.</p>
      <details><summary class="small" style="cursor:pointer;font-weight:600">Cómo configurarlo (una sola vez)</summary>
        <ol class="small" style="line-height:1.6;padding-left:18px">
          <li>Creá una cuenta en supabase.com y un proyecto nuevo (plan gratuito).</li>
          <li>En el proyecto, abrí SQL Editor, pegá el código de abajo y tocá Run.</li>
          <li>En Project Settings › API copiá la URL del proyecto y la clave pública (anon o publishable).</li>
          <li>Pegalas acá, poné tu email y una contraseña, y tocá Entrar. Si Supabase te manda un email de confirmación, abrilo y volvé a tocar Entrar.</li>
          <li>Repetí el paso 4 en el otro dispositivo con el mismo email y contraseña.</li>
        </ol>
        <button class="btn ghost sm" data-act="copy-sql">Copiar código SQL</button></details>
      <label class="lbl" for="sbu">URL del proyecto</label><input id="sbu" type="text" data-act="set" data-k="sbUrl" value="${esc(st.sbUrl || '')}" placeholder="https://xxxx.supabase.co" autocomplete="off">
      <label class="lbl" for="sbk">Clave pública</label><input id="sbk" type="password" data-act="set" data-k="sbAnon" value="${esc(st.sbAnon || '')}" autocomplete="off">
      <label class="lbl" for="sbe">Email</label><input id="sbe" type="text" inputmode="email" data-act="set" data-k="sbEmail" value="${esc(st.sbEmail || '')}" autocomplete="username">
      <label class="lbl" for="sbp">Contraseña</label><input id="sbp" type="password" autocomplete="current-password">
      <div class="btnrow"><button class="btn sm" data-act="sb-login">Entrar</button><button class="btn ghost sm" data-act="sb-sync">Sincronizar ahora</button></div>
      <span class="small muted" id="sb-out">${st.lastSync ? 'Última sincronización: ' + new Date(st.lastSync).toLocaleString('es-AR') : ''}</span>
    </section>
    ${m ? `<section class="card col" style="gap:10px">
      <b>Fecha del examen · ${esc(m.nombre)}</b>
      <input type="date" data-act="exam-date" value="${esc(m.examen?.fecha || '')}">
    </section>` : ''}
    <section class="card col" style="gap:10px">
      <b>Borrar progreso</b>
      <p class="small muted">Borra estados, repasos e historial de este dispositivo. El contenido de las materias queda.</p>
      <button class="btn ghost sm" data-act="reset" style="color:#9A1B1B">Borrar mi progreso</button>
    </section>`;
};

// ---------- Cargar material con IA ----------
let cargaFile = null;
ROUTES.cargar = () => {
  top = { kicker: 'Material', title: 'Cargar material', back: '#/mas' };
  const m = materiaActual();
  view.innerHTML = `
    ${!state.settings.geminiKey ? `<div class="chip warn" style="height:auto;padding:10px 12px;white-space:normal;line-height:1.4">Para procesar material hace falta la clave de Gemini. <a href="#/ajustes" style="text-decoration:underline;margin-left:4px">Cargarla</a></div>` : ''}
    <label class="lbl" for="mat-materia">Materia</label>
    <select id="mat-materia">${MATERIAS.map((x) => `<option value="${x.id}" ${x.id === m?.id ? 'selected' : ''}>${esc(x.nombre)}</option>`).join('')}</select>
    <label class="drop" style="cursor:pointer">
      ${I.upload}
      <b id="mat-fname">Elegí un archivo</b>
      <span class="small muted">PDF, Word, texto, fotos de apuntes, audio o video de clases (hasta 2 GB)</span>
      <input type="file" id="mat-file" hidden accept=".pdf,.docx,.txt,.md,image/*,audio/*,video/*,application/pdf">
    </label>
    <label class="lbl" for="mat-text">O pegá texto</label>
    <textarea id="mat-text" placeholder="Resumen, transcripción, apuntes..."></textarea>
    <label class="lbl" for="mat-nota">Indicaciones para la IA (opcional)</label>
    <input id="mat-nota" type="text" placeholder="Ej: esta clase fue sobre la Unidad IV">
    <button class="btn block" data-act="procesar" ${state.settings.geminiKey ? '' : 'disabled'}>${I.sparkle} Procesar con IA</button>
    <details class="card"><summary style="font-weight:600;cursor:pointer">Sin clave o sin cupo: hacerlo con otra IA</summary>
      <div class="col" style="gap:10px;margin-top:10px"><span class="small muted" style="line-height:1.5">1. Copiá el pedido. 2. Abrí ChatGPT, Gemini, NotebookLM o Claude, adjuntá tu material y pegalo. 3. Copiá la respuesta completa y pegala acá.</span>
      <button class="btn ghost sm" data-act="mat-copy">Copiar pedido</button>
      <textarea id="mat-json" placeholder="Pegá acá la respuesta (JSON)"></textarea>
      <button class="btn sm" data-act="mat-manual">Usar esta respuesta</button></div></details>
    <div id="mat-log" class="col" style="gap:8px"></div>`;
};

async function procesarMaterial() {
  const m = MATERIAS.find((x) => x.id === $('#mat-materia').value);
  const file = $('#mat-file').files[0];
  const text = $('#mat-text').value.trim();
  const nota = $('#mat-nota').value.trim();
  const log = $('#mat-log');
  const say = (h) => { log.innerHTML = `<div class="card row small">${h.includes('spinner') ? '' : ''}${h}</div>`; };
  if (!file && !text) { toast('Elegí un archivo o pegá texto.'); return; }
  const btn = $('[data-act="procesar"]');
  btn.disabled = true;
  const onWait = (s) => say(`<span class="spinner"></span><span>Límite gratuito de Gemini alcanzado. Reintento en ${s} s...</span>`);
  try {
    const temario = m.unidades.map((u) => `Unidad ${u.num}: ${u.nombre}\n` + u.temas.map((t) => `  [${t.id}] ${t.nombre}`).join('\n')).join('\n');
    let notas = '';
    let parts = [];
    let origen = file ? file.name : 'texto pegado';
    if (file) {
      const ext = (file.name.split('.').pop() || '').toLowerCase();
      if (ext === 'docx') {
        say('<span class="spinner"></span><span>Leyendo el Word...</span>');
        await loadScript('./vendor/mammoth.browser.min.js');
        const r = await window.mammoth.extractRawText({ arrayBuffer: await file.arrayBuffer() });
        parts.push({ text: r.value });
      } else if (ext === 'txt' || ext === 'md') {
        parts.push({ text: await file.text() });
      } else if (file.size < 15 * 1024 * 1024 && !file.type.startsWith('video/')) {
        say('<span class="spinner"></span><span>Preparando el archivo...</span>');
        parts.push({ inline_data: { mime_type: file.type || 'application/pdf', data: await G.fileToBase64(file) } });
      } else {
        say('<span class="spinner"></span><span>Subiendo a Gemini: 0%</span>');
        const f = await G.uploadFile(state.settings, file, (p) => say(`<span class="spinner"></span><span>Subiendo a Gemini: ${Math.round(p * 100)}%</span>`));
        const esAV = file.type.startsWith('video/') || file.type.startsWith('audio/');
        if (esAV) {
          // Clases largas: se procesan en tramos de 30 minutos para no pasar los límites gratuitos.
          const dur = await mediaDuration(file);
          const tramo = 1800;
          const n = Math.max(1, Math.ceil((dur || tramo) / tramo));
          for (let k = 0; k < n; k++) {
            say(`<span class="spinner"></span><span>Escuchando la clase: tramo ${k + 1} de ${n}...</span>`);
            const seg = { file_data: { mime_type: f.mimeType, file_uri: f.uri } };
            if (file.type.startsWith('video/') && dur) seg.video_metadata = { start_offset: `${k * tramo}s`, end_offset: `${Math.min(dur, (k + 1) * tramo)}s`, fps: 0.2 };
            const txt = await G.generate(state.settings, {
              parts: [seg, { text: `Esta es una clase grabada de la materia "${m.nombre}". ${file.type.startsWith('audio/') && n > 1 ? `Trabajá solo el tramo entre el minuto ${k * 30} y el minuto ${(k + 1) * 30}.` : ''} Escribí apuntes completos y fieles de lo que explica el docente en este tramo: conceptos, definiciones, ejemplos, autores, lo que dice que entra en el examen. Usá markdown simple, en español rioplatense. No inventes nada que no se diga.` }],
              onWait,
            });
            notas += `\n\n### Tramo ${k + 1}\n${txt}`;
          }
          parts = [{ text: notas }];
        } else {
          parts.push({ file_data: { mime_type: f.mimeType, file_uri: f.uri } });
        }
      }
    }
    if (text) parts.push({ text });
    say('<span class="spinner"></span><span>Ordenando el material según el temario...</span>');
    const prompt = `Sos un tutor universitario. Tenés el material de arriba y este temario de la materia "${m.nombre}":
${temario}
${nota ? `Indicaciones del alumno: ${nota}\n` : ''}
Devolvé SOLO un JSON con esta forma:
{"resumen_general": "markdown breve de qué trata el material",
 "asignaciones": [{"temaId": "id exacto del temario", "titulo": "título corto", "md": "resumen del material para ese tema, en markdown simple, claro y completo, con definiciones y ejemplos del propio material", "tarjetas": [{"f": "pregunta corta", "b": "respuesta"}], "quiz": [{"q": "pregunta", "ops": ["A","B","C","D"], "ok": 0, "exp": "por qué"}], "oral": [{"q": "pregunta de examen oral", "guia": ["punto clave 1", "punto clave 2"]}]}],
 "temas_nuevos": [{"unidad": "número romano", "nombre": "tema que aparece en el material y no está en el temario"}]}
Reglas: escribí en español rioplatense, sin relleno. Basate en el material; si agregás algo que no está en el material, aclaralo con "(agregado)". Solo incluí temas que el material trate de verdad. Entre 2 y 4 tarjetas, 1 a 3 preguntas de quiz y 1 a 2 de oral por tema.`;
    const res = await G.generate(state.settings, { parts: [...parts, { text: prompt }], json: true, onWait, temperature: 0.3 });
    mostrarResultado(m, res, origen, notas);
  } catch (e) {
    say(`<span style="color:#9A1B1B">${esc(e.message || String(e))}</span>`);
  } finally { btn.disabled = false; }
}

function mostrarResultado(m, res, origen, notas) {
  const log = $('#mat-log');
  const asig = (res.asignaciones || []).filter((a) => TEMAS.has(a.temaId));
  window.__pending = { asig, origen, notas, materia: m.id };
  log.innerHTML = `
    <section class="card col" style="gap:8px"><span class="kicker">Qué encontró la IA</span><div class="prose" style="font-size:15px">${md(res.resumen_general || '')}</div></section>
    ${asig.length ? `<section class="card col" style="gap:0;padding:6px 16px"><span class="kicker" style="padding:10px 0 6px">Agregar a estos temas</span>
      ${asig.map((a, k) => `<label class="check"><input type="checkbox" data-k="${k}" checked><span><b>${esc(TEMAS.get(a.temaId).tema.nombre)}</b><br><span class="small muted">${esc(a.titulo || '')} · ${(a.tarjetas || []).length} tarjetas · ${(a.quiz || []).length} quiz · ${(a.oral || []).length} oral</span></span></label>`).join('')}
    </section>` : '<div class="empty">No encontró temas del temario en este material.</div>'}
    ${(res.temas_nuevos || []).length ? `<section class="card col" style="gap:6px"><span class="kicker">Temas que no están en el temario</span>${res.temas_nuevos.map((t) => `<span class="small">Unidad ${esc(t.unidad)} · ${esc(t.nombre)}</span>`).join('')}</section>` : ''}
    ${asig.length ? `<button class="btn block" data-act="aceptar-material">Guardar en la app</button>` : ''}`;
}

function aceptarMaterial() {
  const p = window.__pending;
  if (!p) return;
  const marcados = [...document.querySelectorAll('#mat-log input[type=checkbox]')].filter((c) => c.checked).map((c) => +c.dataset.k);
  const fecha = Date.now();
  for (const k of marcados) {
    const a = p.asig[k];
    const id = a.temaId;
    const bid = 'x' + fecha.toString(36) + k;
    (state.extra[id] = state.extra[id] || []).push({ id: bid, temaId: id, src: 'material', origen: p.origen, titulo: a.titulo || '', md: a.md || '', fecha });
    const x = state.extraItems[id] = state.extraItems[id] || { tarjetas: [], quiz: [], oral: [] };
    (a.tarjetas || []).forEach((c, i) => x.tarjetas.push({ f: c.f, b: c.b, id: `${id}:${bid}t${i}` }));
    (a.quiz || []).forEach((c, i) => { if (Array.isArray(c.ops) && c.ops.length >= 2) x.quiz.push({ q: c.q, ops: c.ops, ok: +c.ok || 0, exp: c.exp || '', id: `${id}:${bid}q${i}` }); });
    (a.oral || []).forEach((c, i) => x.oral.push({ q: c.q, guia: c.guia || [], id: `${id}:${bid}o${i}` }));
    setEstado(id, 'visto', true);
  }
  save('extra'); save('extraItems');
  kv.get('materiales').then((l) => { l = l || []; l.push({ fecha, origen: p.origen, materia: p.materia, temas: marcados.length, notas: p.notas ? p.notas.slice(0, 200000) : '' }); kv.set('materiales', l); });
  window.__pending = null;
  toast(`Guardado en ${marcados.length} temas`);
  location.hash = '#/temario';
}

function loadScript(src) {
  return new Promise((res, rej) => {
    if (document.querySelector(`script[src="${src}"]`)) return res();
    const s = document.createElement('script');
    s.src = src; s.onload = res; s.onerror = () => rej(new Error('No se pudo cargar ' + src));
    document.head.appendChild(s);
  });
}

function mediaDuration(file) {
  return new Promise((res) => {
    const el = document.createElement(file.type.startsWith('video/') ? 'video' : 'audio');
    el.preload = 'metadata';
    const url = URL.createObjectURL(file);
    el.onloadedmetadata = () => { URL.revokeObjectURL(url); res(isFinite(el.duration) ? el.duration : 0); };
    el.onerror = () => res(0);
    setTimeout(() => res(0), 15000);
    el.src = url;
  });
}

// ---------- Nueva materia ----------
ROUTES.materia = (tipo) => {
  top = { kicker: 'Más', title: tipo === 'tesis' ? 'Defensa de tesis' : 'Nueva materia', back: '#/mas' };
  if (tipo === 'auto') top.title = 'Aprender por mi cuenta';
  const tabs = `<div class="seg" style="grid-template-columns:repeat(3,minmax(0,1fr))"><button class="${!tipo ? 'on' : ''}" data-act="go" data-href="#/materia">Materia</button><button class="${tipo === 'auto' ? 'on' : ''}" data-act="go" data-href="#/materia/auto">Autodidacta</button><button class="${tipo === 'tesis' ? 'on' : ''}" data-act="go" data-href="#/materia/tesis">Tesis</button></div>`;
  if (tipo === 'auto') {
    view.innerHTML = `${tabs}
      <p class="small muted" style="line-height:1.5">Para algo que estudiás por tu cuenta, sin programa. Contale a la IA qué querés aprender y arma un temario progresivo: primero lo esencial, después profundiza. Después genera el contenido de cada tema.</p>
      <label class="lbl" for="au-t">¿Qué querés aprender?</label><input id="au-t" type="text" value="${esc(sessionStorage.getItem('au-prefill') || '')}" placeholder="Ej: Incoterms 2020, Power BI, inglés para negocios">
      <label class="lbl" for="au-o">¿Para qué? (opcional)</label><input id="au-o" type="text" placeholder="Ej: para trabajar en una importadora">
      <div class="grid2"><div class="col"><label class="lbl" for="au-n">Nivel</label><select id="au-n"><option>Desde cero</option><option>Algo sé</option><option>Avanzado</option></select></div>
      <div class="col"><label class="lbl" for="au-h">Horas por semana</label><input id="au-h" type="text" inputmode="numeric" value="4"></div></div>
      <label class="lbl" for="au-f">Fecha meta (opcional)</label><input id="au-f" type="date">
      <button class="btn block" data-act="au-ia" ${state.settings.geminiKey || state.settings.groqKey || state.settings.openrouterKey ? '' : 'disabled'}>${I.sparkle} Armar el temario con IA</button>
      <details class="card"><summary style="font-weight:600;cursor:pointer">Sin clave o sin cupo: hacerlo con otra IA</summary>
        <div class="col" style="gap:10px;margin-top:10px"><span class="small muted" style="line-height:1.5">Copiá el pedido, pegalo en ChatGPT, Gemini o Claude, y pegá acá la respuesta.</span>
        <button class="btn ghost sm" data-act="au-copy">Copiar pedido</button>
        <textarea id="au-json" placeholder="Pegá acá la respuesta (JSON)"></textarea>
        <button class="btn sm" data-act="au-manual">Crear con esta respuesta</button></div></details>
      <div id="nm-out"></div>`;
    return;
  }
  if (tipo === 'tesis') {
    view.innerHTML = `${tabs}
      <p class="small muted" style="line-height:1.5">Subí tu tesis y la IA arma: resumen, capítulos con tarjetas, 12 a 20 preguntas probables del tribunal con cómo responderlas, puntos débiles y un guion de exposición para ensayar con cronómetro.</p>
      <label class="lbl" for="te-n">Título (opcional)</label><input id="te-n" type="text">
      <div class="grid2"><div class="col"><label class="lbl" for="te-f">Fecha de la defensa</label><input id="te-f" type="date"></div><div class="col"><label class="lbl" for="te-min">Minutos de exposición</label><input id="te-min" type="text" inputmode="numeric" value="20"></div></div>
      <label class="drop" style="cursor:pointer">${I.upload}<b id="te-fname">Elegí la tesis</b><span class="small muted">PDF o Word</span><input type="file" id="te-file" hidden accept=".pdf,.docx,.txt,.md,application/pdf"></label>
      <button class="btn block" data-act="te-ia" ${state.settings.geminiKey ? '' : 'disabled'}>${I.sparkle} Preparar la defensa con IA</button>
      <details class="card"><summary style="font-weight:600;cursor:pointer">Sin clave o sin cupo: hacerlo con otra IA</summary>
        <div class="col" style="gap:10px;margin-top:10px"><span class="small muted" style="line-height:1.5">1. Copiá el pedido. 2. Abrí ChatGPT, Gemini, NotebookLM o Claude, adjuntá la tesis y pegalo. 3. Copiá la respuesta completa y pegala acá.</span>
        <button class="btn ghost sm" data-act="te-copy">Copiar pedido</button>
        <textarea id="te-json" placeholder="Pegá acá la respuesta (JSON)"></textarea>
        <button class="btn sm" data-act="te-manual">Crear con esta respuesta</button></div></details>
      <div id="nm-out"></div>`;
    return;
  }
  view.innerHTML = `${tabs}
    <label class="lbl" for="nm-n">Nombre</label>
    <input id="nm-n" type="text" placeholder="Ej: Comercio Exterior II">
    <label class="lbl" for="nm-f">Fecha del examen (opcional)</label>
    <input id="nm-f" type="date">
    <label class="lbl" for="nm-t">Temario o programa</label>
    <textarea id="nm-t" style="min-height:200px" placeholder="Pegá el programa o una lista de temas. Sin IA: una línea por tema, y las líneas que empiezan con # son unidades."></textarea>
    <div class="btnrow">
      ${state.settings.geminiKey || state.settings.groqKey || state.settings.openrouterKey ? `<button class="btn" data-act="nm-ia">${I.sparkle} Ordenar con IA</button>` : ''}
      <button class="btn ghost" data-act="nm-manual">Crear sin IA</button>
    </div>
    <div id="nm-out"></div>`;
};

async function crearMateria(conIA) {
  const nombre = $('#nm-n').value.trim();
  const txt = $('#nm-t').value.trim();
  const fecha = $('#nm-f').value;
  if (!nombre || !txt) { toast('Completá nombre y temario.'); return; }
  const id = 'm' + Date.now().toString(36);
  let unidades = [];
  if (conIA) {
    $('#nm-out').innerHTML = `<div class="card row small"><span class="spinner"></span><span>Ordenando el temario...</span></div>`;
    try {
      const r = await G.generate(state.settings, { json: true, parts: [{ text: `Ordená este temario en unidades y temas de estudio. Devolvé SOLO JSON: {"unidades":[{"nombre":"...","temas":["tema 1","tema 2"]}]}. Temas concretos, de 3 a 10 por unidad, en español.\n\n${txt}` }] });
      unidades = (r.unidades || []).map((u, i) => ({ nombre: u.nombre, temas: u.temas || [] }));
    } catch (e) { $('#nm-out').innerHTML = `<div class="card small" style="color:#9A1B1B">${esc(e.message)}</div>`; return; }
  } else {
    let cur = null;
    for (const l of txt.split('\n').map((x) => x.trim()).filter(Boolean)) {
      if (l.startsWith('#') || !cur) { cur = { nombre: l.replace(/^#+\s*/, '') || 'Unidad', temas: [] }; unidades.push(cur); if (l.startsWith('#')) continue; }
      cur.temas.push(l.replace(/^[-*•\d.)\s]+/, ''));
    }
  }
  const romanos = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', 'XI', 'XII'];
  const mat = {
    id, nombre, propia: true, examen: { tipo: 'oral', fecha },
    unidades: unidades.map((u, i) => ({ id: `${id}-u${i + 1}`, num: romanos[i] || String(i + 1), nombre: u.nombre, temas: u.temas.map((t, j) => ({ id: `${id}-u${i + 1}-t${j + 1}`, nombre: t, bloques: [], tarjetas: [], quiz: [], oral: [] })) })),
  };
  mat.t = Date.now();
  await guardarMateria(mat);
  toast('Materia creada. Cargá material para generar resúmenes y preguntas.');
  location.hash = '#/temario';
}

// ---------- IA sobre un tema ----------
async function iaTema(id, modo) {
  const out = $('#ia-out');
  const ref = TEMAS.get(id);
  const t = ref.tema;
  const base = bloquesTema(t).map((b) => b.md || (DIAGRAMS[b.id] ? DIAGRAMS[b.id].titulo + ': ' + DIAGRAMS[b.id].uso : '')).join('\n\n') + '\n\n' + (state.extra[id] || []).map((b) => b.md).join('\n\n');
  out.innerHTML = `<div class="row small muted"><span class="spinner"></span><span>Pensando...</span></div>`;
  const pedidos = {
    profundizar: 'Explicá este tema de forma más clara y profunda que el resumen: la idea central, cómo se conecta con otros temas de la materia y los errores típicos al explicarlo en un oral. Markdown simple, máximo 350 palabras.',
    ejemplo: 'Armá un ejemplo práctico y resuelto de este tema, como el que daría un docente para que se entienda cómo se aplica. Si el tema es una herramienta (tablero, matriz, FODA, cuadro de mando, matriz de atractividad, etc.), mostrála completa con una empresa ficticia argentina y una tabla en markdown (| col | col |) con datos inventados y aclarados como ilustrativos, y después explicá cómo se lee y qué decisión se toma. Si es un concepto, mostrá una situación concreta paso a paso. Máximo 350 palabras.',
    caso: 'Dá un caso real y concreto de una empresa (preferentemente argentina o latinoamericana con operaciones internacionales) que ilustre este tema. Contá el caso y después marcá cómo se aplica cada concepto. Si no estás seguro de un dato, no lo inventes. Markdown simple, máximo 300 palabras.',
    preguntas: null,
  };
  try {
    if (modo === 'grafico') {
      const r = await G.generate(state.settings, { json: true, temperature: 0.3, parts: [{ text: `Tema: ${t.nombre} (materia ${ref.materia.nombre}). Contenido:\n${base}\n\nDiseñá UN gráfico que ayude a entender y recordar este tema (matriz, diagrama de flujo, ciclo, pirámide, tabla visual, relaciones causa-efecto: lo que mejor lo explique).
Devolvé SOLO JSON: {"titulo": "título corto", "svg": "<svg ...>...</svg>", "explicacion": "2 o 3 oraciones: cómo se lee el gráfico y para qué sirve"}.
Reglas del SVG: viewBox="0 0 360 H" con H entre 200 y 420; sin width ni height fijos; solo rect, circle, ellipse, line, polyline, polygon, path, text, g, defs, marker; nada de script, imágenes, foreignObject ni enlaces; texto de 9 a 13 px con font-family="Inter, sans-serif"; que ningún texto se salga ni se superponga; colores suaves de fondo (#E3E7FF, #DDF0E8, #FCEBD5, #F8E1E1, #F2F3F6) y texto oscuro (#15171C, #1F2D9E, #0B6650, #9A5200). En español.` }] });
      const svgLimpio = limpiarSVG(r.svg || '');
      if (!svgLimpio) throw new Error('La IA no devolvió un gráfico válido. Probá de nuevo.');
      const bid = 'v' + Date.now().toString(36);
      (state.extra[id] = state.extra[id] || []).push({ id: bid, temaId: id, src: 'ia', titulo: r.titulo || 'Gráfico', svg: svgLimpio, md: r.explicacion || '', fecha: Date.now() });
      save('extra');
      route();
      return;
    }
    if (modo === 'preguntas') {
      const r = await G.generate(state.settings, { json: true, parts: [{ text: `Tema: ${t.nombre} (materia ${ref.materia.nombre}). Resumen:\n${base}\n\nGenerá preguntas nuevas, distintas de las obvias. Devolvé SOLO JSON: {"quiz":[{"q":"","ops":["","","",""],"ok":0,"exp":""}],"oral":[{"q":"","guia":["",""]}],"tarjetas":[{"f":"","b":""}]} con 3 de quiz, 2 de oral y 3 tarjetas, en español rioplatense.` }] });
      const x = state.extraItems[id] = state.extraItems[id] || { tarjetas: [], quiz: [], oral: [] };
      const stamp = Date.now().toString(36);
      (r.quiz || []).forEach((c, i) => x.quiz.push({ ...c, ok: +c.ok || 0, id: `${id}:g${stamp}q${i}` }));
      (r.oral || []).forEach((c, i) => x.oral.push({ ...c, id: `${id}:g${stamp}o${i}` }));
      (r.tarjetas || []).forEach((c, i) => x.tarjetas.push({ ...c, id: `${id}:g${stamp}t${i}` }));
      save('extraItems');
      toast('Preguntas nuevas agregadas al tema');
      route();
      return;
    }
    const txt = await G.generate(state.settings, { parts: [{ text: `Materia: ${ref.materia.nombre}. Tema: ${t.nombre}.\nResumen que ya tiene el alumno:\n${base}\n\n${pedidos[modo]} Escribí en español rioplatense, directo, sin frases de relleno.` }] });
    const bid = 'i' + Date.now().toString(36);
    (state.extra[id] = state.extra[id] || []).push({ id: bid, temaId: id, src: 'ia', titulo: modo === 'ejemplo' ? 'Ejemplo' : modo === 'caso' ? 'Caso real' : 'Explicación', md: txt, fecha: Date.now() });
    save('extra');
    route();
  } catch (e) { out.innerHTML = `<div class="small" style="color:#9A1B1B">${esc(e.message)}</div>`; }
}

// Deja solo elementos gráficos seguros del SVG que genera la IA.
function limpiarSVG(txt) {
  try {
    const m = String(txt).match(/<svg[\s\S]*<\/svg>/i);
    if (!m) return '';
    const doc = new DOMParser().parseFromString(m[0], 'image/svg+xml');
    const root = doc.documentElement;
    if (!root || root.nodeName.toLowerCase() !== 'svg' || doc.querySelector('parsererror')) return '';
    const OK = new Set(['svg', 'g', 'defs', 'marker', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'path', 'text', 'tspan', 'title', 'lineargradient', 'stop']);
    const walk = (el) => {
      for (const c of [...el.children]) {
        if (!OK.has(c.nodeName.toLowerCase())) { c.remove(); continue; }
        for (const a of [...c.attributes]) { const n = a.name.toLowerCase(); if (n.startsWith('on') || n === 'href' || n === 'xlink:href' || n === 'style' && /url\(/i.test(a.value)) c.removeAttribute(a.name); }
        walk(c);
      }
    };
    for (const a of [...root.attributes]) if (a.name.toLowerCase().startsWith('on')) root.removeAttribute(a.name);
    walk(root);
    root.removeAttribute('width'); root.removeAttribute('height');
    root.setAttribute('role', 'img');
    return new XMLSerializer().serializeToString(root);
  } catch (e) { return ''; }
}

async function iaOral(s) {
  const o = s.list[s.i];
  const out = $('#ia-out');
  out.innerHTML = `<div class="row small muted"><span class="spinner"></span><span>Evaluando como en la mesa...</span></div>`;
  try {
    const r = await G.generate(state.settings, { json: true, parts: [{ text: `Sos docente de "${materiaActual().nombre}" tomando un final oral. Pregunta: ${o.q}\nPuntos clave esperados: ${(o.guia || []).join(' | ')}\nRespuesta del alumno (dictada, puede tener errores de transcripción): ${s.answer}\n\nDevolvé SOLO JSON: {"nota": 1-10, "bien": ["lo que dijo bien"], "falto": ["lo que faltó o estuvo mal"], "repregunta": "una repregunta que haría el docente", "consejo": "una frase concreta para mejorar"}` }] });
    out.innerHTML = `<section class="card col" style="gap:8px"><div class="row"><span class="kicker grow">Evaluación de la IA</span><span class="timer" style="font-size:24px">${esc(r.nota)}/10</span></div>
      ${(r.bien || []).length ? `<div class="small"><b>Bien:</b> ${(r.bien || []).map(esc).join('; ')}</div>` : ''}
      ${(r.falto || []).length ? `<div class="small"><b>Faltó:</b> ${(r.falto || []).map(esc).join('; ')}</div>` : ''}
      ${r.repregunta ? `<div class="small"><b>Repregunta:</b> ${esc(r.repregunta)}</div>` : ''}
      ${r.consejo ? `<div class="small muted">${esc(r.consejo)}</div>` : ''}</section>`;
  } catch (e) { out.innerHTML = `<div class="small" style="color:#9A1B1B">${esc(e.message)}</div>`; }
}

async function iaFeynman(id) {
  const txt = $('#fey').value.trim();
  const out = $('#ia-out');
  if (!txt) { toast('Primero escribí o dictá tu explicación.'); return; }
  const t = TEMAS.get(id).tema;
  const base = bloquesTema(t).map((b) => b.md || (DIAGRAMS[b.id] ? DIAGRAMS[b.id].titulo + ': ' + DIAGRAMS[b.id].uso : '')).join('\n\n');
  out.innerHTML = `<div class="row small muted"><span class="spinner"></span><span>Leyendo tu explicación...</span></div>`;
  try {
    const r = await G.generate(state.settings, { parts: [{ text: `Un alumno explicó el tema "${t.nombre}" con sus palabras (método Feynman). Material de referencia:\n${base}\n\nExplicación del alumno:\n${txt}\n\nDecile en markdown breve: qué entendió bien, qué conceptos faltaron, si hay errores, y una pregunta para que piense lo que no terminó de entender. En español rioplatense, directo.` }] });
    out.innerHTML = `<section class="ia"><span class="ia-h">Devolución de la IA</span><div class="prose">${md(r)}</div></section>`;
    setEstado(id, 'visto', true);
    record('feynman', id, null, true);
  } catch (e) { out.innerHTML = `<div class="small" style="color:#9A1B1B">${esc(e.message)}</div>`; }
}


function appURL() { return location.origin + location.pathname.replace(/index\.html$/, ''); }

// ---------- Galería de matrices y modelos ----------
ROUTES.graficos = () => {
  top = { kicker: 'Para repasar mirando', title: 'Matrices y modelos', back: '#/practicar' };
  const donde = {};
  for (const [id, ref] of TEMAS) for (const b of bloquesTema(ref.tema)) if (b.src === 'grafico' && !donde[b.id]) donde[b.id] = id;
  view.innerHTML = Object.keys(DIAGRAMS).filter((k) => donde[k]).map((k) => `<section class="card col" style="gap:8px">${renderDiagram(k)}<a class="btn ghost sm" style="white-space:normal;height:auto;min-height:40px;padding:8px 14px;text-align:center" href="#/tema/${donde[k]}">Ver el tema: ${esc(TEMAS.get(donde[k]).tema.nombre)}</a></section>`).join('');
};

// ---------- Consumo de IA ----------
const diaPT = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date());
function uso() {
  const u = state.settings.uso;
  if (!u || u.dia !== diaPT()) state.settings.uso = { dia: diaPT(), pedidos: 0, tokens: 0, agotado: false };
  return state.settings.uso;
}
function horaRenovacion() {
  // El cupo diario gratuito de Gemini se renueva a la medianoche del Pacífico.
  const ahora = new Date();
  for (let h = 1; h <= 25; h++) {
    const t = new Date(ahora.getTime() + h * 3600000);
    const pt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', hourCycle: 'h23' }).format(t);
    if (+pt === 0) { t.setMinutes(0, 0, 0); return t.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' }); }
  }
  return '';
}
G.onUsage((e) => {
  const u = uso();
  if (e.agotado) u.agotado = true; else { u.pedidos++; u.tokens += e.tokens || 0; }
  save('settings');
  for (const el of document.querySelectorAll('[data-uso]')) el.outerHTML = barraIA();
});
function barraIA() {
  if (!state.settings.geminiKey) return '';
  const u = uso();
  const lim = +state.settings.limiteIA || 250;
  const pct = u.agotado ? 100 : Math.min(100, (u.pedidos / lim) * 100);
  const col = u.agotado || pct > 90 ? '#9A1B1B' : pct > 70 ? 'var(--warn-line)' : 'var(--ok)';
  return `<div data-uso class="col" style="gap:4px;width:100%"><div class="row small" style="gap:8px"><span class="grow muted">${u.agotado ? `Cupo gratis de IA agotado por hoy · se renueva a las ${horaRenovacion()}` : `IA hoy: ${u.pedidos} de ~${lim} pedidos gratis`}</span><span class="muted">${u.agotado ? '' : `queda ~${Math.max(0, lim - u.pedidos)}`}</span></div><span class="pbar"><i style="width:${pct}%;background:${col}"></i></span></div>`;
}

// ---------- Preguntas rápidas ----------
const STOP = new Set('que como para cual cuales donde cuando porque sobre entre esta este esto estos estas tiene tienen hace hacen desde hasta segun ser son una unos unas los las del con por mas pero sin'.split(' '));
const palabrasClave = (q) => (q.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').match(/[a-z0-9+]{2,}/g) || []).filter((w) => !STOP.has(w) && (w.length > 2 || /^[a-z]$|^r$|^i$/.test(w)));
function textoTema(t) {
  return [...bloquesTema(t), ...(state.extra[t.id] || [])].map((b) => b.md || (b.src === 'grafico' && DIAGRAMS[b.id] ? DIAGRAMS[b.id].titulo + '. ' + DIAGRAMS[b.id].uso : '')).join('\n\n');
}
function buscarLocal(q, temas) {
  const ks = palabrasClave(q);
  const res = [];
  for (const t of temas) {
    for (const o of plain(textoTema(t)).split(/(?<=[.!?])\s+/)) {
      const n = o.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      const score = ks.reduce((a, k) => a + (n.includes(k) ? (k.length > 3 ? 2 : 1) : 0), 0);
      if (score > 1) res.push({ t, o, score });
    }
  }
  return res.sort((a, b) => b.score - a.score).slice(0, 4);
}
function temasRelevantes(q, n = 3) {
  const ks = palabrasClave(q);
  return temasDe(materiaActual()).map((t) => { const n2 = (t.nombre + ' ' + textoTema(t)).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, ''); return { t, s: ks.reduce((a, k) => a + (n2.split(k).length - 1) * (t.nombre.toLowerCase().includes(k) ? 3 : 1), 0) }; }).filter((x) => x.s > 0).sort((a, b) => b.s - a.s).slice(0, n).map((x) => x.t);
}
function panelPregunta(temaId) {
  return `<section class="card col" style="gap:8px">
    <label class="lbl" for="pq">${temaId ? 'Preguntá algo de este tema' : 'Preguntá algo de la materia'}</label>
    <div class="row" style="gap:8px"><input id="pq" type="text" enterkeyhint="send" autocomplete="off" style="flex:1"><button class="btn sm" data-act="preguntar" data-id="${temaId || ''}">Preguntar</button></div>
    <div id="pq-out" class="col" style="gap:8px"></div>
  </section>`;
}
let ultimaRespuesta = null;
async function preguntar(temaId) {
  const q = ($('#pq').value || '').trim();
  const out = $('#pq-out');
  if (!q) { toast('Escribí tu pregunta.'); return; }
  const temas = temaId ? [TEMAS.get(temaId).tema] : temasRelevantes(q);
  const puedeIA = (state.settings.geminiKey || state.settings.groqKey || state.settings.openrouterKey) && navigator.onLine;
  if (!puedeIA) {
    const r = buscarLocal(q, temas.length ? temas : temasDe(materiaActual()));
    out.innerHTML = `<span class="small muted">Sin conexión: te muestro lo que encontré en el material.</span>${r.length ? r.map((x) => `<div class="small" style="line-height:1.5"><a href="#/tema/${x.t.id}" style="font-weight:600;color:var(--accent-ink)">${esc(x.t.nombre)}</a>: ${esc(x.o)}</div>`).join('') : '<span class="small">No encontré nada parecido. Probá con otras palabras.</span>'}`;
    return;
  }
  out.innerHTML = `<div class="row small muted"><span class="spinner"></span><span>Pensando...</span></div>`;
  try {
    const ctx = temas.map((t) => `### ${t.nombre}\n${textoTema(t)}`).join('\n\n').slice(0, 30000);
    const ans = await G.generate(state.settings, { temperature: 0.3, parts: [{ text: `Sos el tutor de un alumno que rinde hoy el final oral de "${materiaActual().nombre}". Respondé su pregunta de forma directa y breve (entre 2 y 8 oraciones, o una lista corta si ayuda), en español rioplatense, basándote primero en este material del alumno y su cátedra:\n\n${ctx}\n\nSi el material no alcanza, completá con conocimiento general y aclaralo. Si conviene, terminá con una frase de cómo decirlo en el oral.\n\nPregunta: ${q}` }] });
    const destino = temaId || (temas[0] && temas[0].id);
    if (destino) {
      const bid = 'p' + Date.now().toString(36);
      (state.extra[destino] = state.extra[destino] || []).push({ id: bid, temaId: destino, src: 'ia', titulo: 'Pregunta: ' + q.slice(0, 80), md: ans, fecha: Date.now() });
      save('extra');
    }
    $('#pq').value = '';
    out.innerHTML = `<div class="ia"><span class="ia-h">${esc(q)}</span><div class="prose">${md(ans)}</div></div>
      ${destino ? `<span class="small muted">Sumado al material de ${temaId ? 'este tema' : `<a href="#/tema/${destino}" style="color:var(--accent-ink);font-weight:600">${esc(TEMAS.get(destino).tema.nombre)}</a>`}.</span>` : ''}`;
  } catch (e) { out.innerHTML = `<span class="small" style="color:#9A1B1B">${esc(e.message)}</span>`; }
}

// ---------- Preguntas nuevas ----------
function vecesVista(itemId) { let n = 0; for (const h of state.history) if (h.itemId === itemId) n++; return n; }

let renovarEstado = '';
function temasPorModo(m, modo, id) {
  if (modo === 'tema') return [TEMAS.get(id)?.tema].filter(Boolean);
  if (modo === 'unidad') return (m.unidades.find((u) => u.id === id)?.temas) || [];
  if (modo === 'parcial') { const pa = parciales(m)[+id]; return m.unidades.filter((u) => pa && pa.unidades.includes(u.id)).flatMap((u) => u.temas); }
  return temasDe(m);
}

async function renovarPreguntas(temas) {
  const set = (t) => { renovarEstado = t; const o = $('#renovar-out'); if (o) o.textContent = t; };
  let hechas = 0;
  for (let i = 0; i < temas.length; i++) {
    const t = temas[i];
    const ref = TEMAS.get(t.id);
    set(`Escribiendo preguntas nuevas: ${i + 1} de ${temas.length} (${t.nombre})...`);
    const base = [...bloquesTema(t), ...(state.extra[t.id] || [])].map((b) => b.md || (DIAGRAMS[b.id] ? DIAGRAMS[b.id].titulo + ': ' + DIAGRAMS[b.id].uso : '')).join('\n\n');
    const viejas = items(t.id).quiz.map((q) => '- ' + q.q).join('\n');
    try {
      const r = await G.generate(state.settings, { json: true, temperature: 0.8, onWait: (sec, prov) => set(prov ? `Probando con ${prov}...` : `Límite gratuito: reintento en ${sec} s...`), parts: [{ text: `Materia: ${ref.materia.nombre}. Tema: ${t.nombre}.
Contenido del tema:
${base}

Preguntas que el alumno ya conoce (NO las repitas ni las reformules apenas):
${viejas}

Escribí entre 1 y 4 preguntas de opción múltiple NUEVAS, según cuánto contenido importante tenga el tema (un tema corto o simple: 1 o 2; uno con varios conceptos, modelos o clasificaciones: 3 o 4). Que obliguen a entender, no a recordar: un caso o situación concreta para aplicar el concepto, para qué se usa una herramienta, una comparación entre conceptos, o cuál afirmación es incorrecta. Las opciones incorrectas tienen que ser creíbles. Basate solo en el contenido.
Devolvé SOLO JSON: {"quiz":[{"q":"","ops":["","","",""],"ok":0,"exp":"por qué es correcta"}]}. Español rioplatense.` }] });
      const x = state.extraItems[t.id] = state.extraItems[t.id] || { tarjetas: [], quiz: [], oral: [] };
      const stamp = Date.now().toString(36);
      (r.quiz || []).forEach((c, k) => { if (Array.isArray(c.ops) && c.ops.length >= 2) { x.quiz.push({ q: c.q, ops: c.ops, ok: +c.ok || 0, exp: c.exp || '', id: `${t.id}:r${stamp}q${k}` }); hechas++; } });
      save('extraItems');
    } catch (e) { set(`Se cortó en "${t.nombre}": ${e.message}. Lo ya generado quedó guardado; tocá de nuevo para seguir.`); return; }
  }
  set('');
  toast(`${hechas} preguntas nuevas. Repetí el test.`);
  if (session && session.kind === 'quiz') { session = null; route(); }
}

// ---------- Repaso rápido: lo central de cada tema ----------
function centralDe(t) {
  if (t.central) return t.central;
  const o = items(t.id).oral[0];
  return o ? { q: o.q, a: (o.guia || []).join('. ') + '.' } : null;
}
ROUTES.rapido = (uid, soloIds) => {
  const m = materiaActual();
  const unidades = uid === 'todo' ? m.unidades : m.unidades.filter((u) => u.id === uid);
  if (!session || session.kind !== 'rapido' || session.key !== location.hash) {
    let temas = unidades.flatMap((u) => u.temas).filter((t) => centralDe(t));
    if (soloIds) { const set = new Set(soloIds.split(',')); temas = temas.filter((t) => set.has(t.id)); }
    session = { kind: 'rapido', key: location.hash, uid, list: temas.map((t) => t.id), i: 0, shown: false, res: {}, start: Date.now() };
  }
  const s = session;
  const u0 = unidades[0];
  top = { kicker: 'Repaso rápido · lo central de cada tema', title: uid === 'todo' ? 'Todas las unidades' : `Unidad ${u0?.num}: ${u0?.nombre}`, back: '#/temario', small: true };
  if (!s.list.length) { view.innerHTML = '<div class="empty">No hay temas para repasar acá.</div>'; return; }
  if (s.i >= s.list.length) {
    const no = s.list.filter((id) => s.res[id] === 0), medio = s.list.filter((id) => s.res[id] === 1);
    const si = s.list.length - no.length - medio.length;
    const ui = m.unidades.findIndex((x) => x.id === uid);
    const sig = uid !== 'todo' && ui >= 0 && ui < m.unidades.length - 1 ? m.unidades[ui + 1] : null;
    const lista = (ids, tit) => ids.length ? `<section class="col" style="gap:8px"><span class="kicker">${tit}</span><div class="card" style="padding:4px 0">${ids.map((id) => `<a class="topic" href="#/tema/${id}" style="border-top:none">${iconoTema(TEMAS.get(id).tema)}<span class="tn">${esc(TEMAS.get(id).tema.nombre)}</span></a>`).join('')}</div></section>` : '';
    view.innerHTML = `<div class="card col" style="gap:8px;text-align:center;padding:24px"><span class="kicker">Resultado</span><span class="timer">${si} de ${s.list.length}</span><span class="muted small">temas que sabías · ${Math.max(1, Math.round((Date.now() - s.start) / 60000))} min</span></div>
      ${lista(no, 'No los sabías: releelos')}${lista(medio, 'Más o menos')}
      <div class="col" style="gap:8px">
        ${no.length + medio.length ? `<a class="btn block" href="#/rapido/${uid}/${[...no, ...medio].join(',')}">Repetir solo los que fallé (${no.length + medio.length})</a>` : ''}
        ${sig ? `<a class="btn ${no.length + medio.length ? 'ghost' : ''} block" href="#/rapido/${sig.id}">Seguir con la Unidad ${esc(sig.num)}</a>` : ''}
        <button class="btn ghost block" data-act="again">Hacerlo de nuevo</button>
      </div>`;
    return;
  }
  const t = TEMAS.get(s.list[s.i]).tema;
  const c = centralDe(t);
  const uT = TEMAS.get(t.id).unidad;
  view.innerHTML = `
    <div class="row"><div class="bar grow">${s.list.map((id, k) => `<span style="background:${k < s.i ? (s.res[id] === 2 ? 'var(--ok)' : s.res[id] === 1 ? 'var(--warn-line)' : '#C0392B') : k === s.i ? 'var(--accent)' : 'var(--line2)'}"></span>`).join('')}</div><span class="small muted">${s.i + 1}/${s.list.length}</span></div>
    <span class="chip acc" style="align-self:flex-start;height:auto;padding:6px 10px;white-space:normal">Unidad ${esc(uT.num)} · ${esc(t.nombre)}</span>
    <h2 class="qtitle">${esc(c.q)}</h2>
    ${s.shown ? `<section class="card col" style="gap:8px"><span class="kicker">Lo central</span><div class="prose" style="font-size:15.5px">${md(c.a)}</div><a href="#/tema/${t.id}" class="small" style="color:var(--accent-ink);font-weight:600">Ver el tema completo</a></section>
      <span class="small muted" style="text-align:center">¿La sabías?</span>
      <div class="grid2" style="grid-template-columns:repeat(3,minmax(0,1fr));gap:8px">
        <button class="btn ghost" style="height:52px;color:#9A1B1B" data-act="rap" data-v="0">No</button>
        <button class="btn ghost" style="height:52px;color:var(--warn)" data-act="rap" data-v="1">Más o menos</button>
        <button class="btn" style="height:52px;background:var(--ok)" data-act="rap" data-v="2">Sí</button>
      </div>` : `<p class="small muted" style="line-height:1.5">Respondé en voz alta o mentalmente, como si te lo preguntara el profesor, y después mirá la respuesta.</p>
      <button class="btn block" data-act="rap-ver">Ver la respuesta</button>`}`;
};

// ---------- Buscar ----------
let busq = { q: '', todas: false };
function textoBuscable(t) {
  const c = centralDe(t);
  return [t.nombre, textoTema(t), c ? c.q + ' ' + c.a : '', ...items(t.id).tarjetas.map((x) => x.f + ' ' + x.b)].join('\n');
}
function buscar(q, materias) {
  const nq = normTxt(q).trim();
  if (nq.length < 2) return [];
  const terms = nq.split(' ').filter((w) => w.length > 1);
  const out = [];
  for (const m of materias) for (const u of m.unidades) for (const t of u.temas) {
    const plano = plain(textoBuscable(t));
    const n = normTxt(plano);
    const nn = normTxt(t.nombre);
    if (!terms.every((w) => n.includes(w))) continue;
    let score = terms.reduce((a, w) => a + (nn.includes(w) ? 10 : 0) + Math.min(5, n.split(w).length - 1), 0);
    if (n.includes(nq)) score += 8;
    // fragmento alrededor de la primera coincidencia
    const i = n.indexOf(n.includes(nq) ? nq : terms[0]);
    const ini = Math.max(0, i - 70);
    let frag = plano.replace(/\s+/g, ' ').slice(ini, ini + 190);
    out.push({ t, u, m, score, frag: (ini > 0 ? '…' : '') + frag + '…' });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, 40);
}
function resaltar(txt, q) {
  let h = esc(txt);
  const terms = normTxt(q).trim().split(' ').filter((w) => w.length > 1);
  const n = txt.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const marcas = [];
  for (const w of terms) { let i = n.indexOf(w); while (i >= 0) { marcas.push([i, i + w.length]); i = n.indexOf(w, i + w.length); } }
  if (!marcas.length) return h;
  marcas.sort((a, b) => a[0] - b[0]);
  let res = '', pos = 0;
  for (const [a, b] of marcas) { if (a < pos) continue; res += esc(txt.slice(pos, a)) + '<mark>' + esc(txt.slice(a, b)) + '</mark>'; pos = b; }
  return res + esc(txt.slice(pos));
}
ROUTES.buscar = () => {
  top = { kicker: 'Temas y palabras', title: 'Buscar' };
  view.innerHTML = `
    <div class="row" style="gap:8px"><input id="bq" type="search" value="${esc(busq.q)}" autocomplete="off" enterkeyhint="search" style="flex:1" aria-label="Buscar"></div>
    ${cerradas().length ? `<label class="check" style="border:none;padding:0"><input type="checkbox" data-act="bq-todas" ${busq.todas ? 'checked' : ''}><span>Incluir materias cerradas (aprobadas y archivadas)</span></label>` : ''}
    <div id="bq-res" class="col" style="gap:8px"></div>`;
  const inp = $('#bq');
  const pintar = () => {
    busq.q = inp.value;
    const cur = materiaActual();
    const orden = [...(cur ? [cur] : []), ...visibles().filter((x) => x !== cur), ...(busq.todas ? cerradas() : [])];
    const r = orden.flatMap((mm) => buscar(busq.q, [mm]));
    const varias = new Set(r.map((x) => x.m.id)).size > 1;
    $('#bq-res').innerHTML = busq.q.trim().length < 2 ? '<p class="small muted">Escribí un tema o una palabra: por ejemplo un autor, una matriz o un concepto. Busca en los títulos, los resúmenes, el material de la cátedra, tus agregados y las tarjetas.</p>'
      : r.length ? `<span class="small muted">${r.length} ${r.length === 1 ? 'tema' : 'temas'}</span>` + r.map((x) => `<a class="card col" href="#/tema/${x.t.id}" data-act="bq-ir" style="gap:4px;padding:12px 14px"><span class="small muted">${varias || x.m !== cur ? esc(x.m.nombre) + (['aprobada', 'archivada'].includes(estadoMat(x.m.id)) ? ' (cerrada)' : '') + ' · ' : ''}Unidad ${esc(x.u.num)}</span><b style="font-size:15px">${resaltar(x.t.nombre, busq.q)}</b><span class="small" style="color:var(--ink2);line-height:1.45">${resaltar(x.frag, busq.q)}</span></a>`).join('')
      : `<p class="small muted">No encontré nada. Probá con otra palabra o sin acentos${!busq.todas && cerradas().length ? ', o marcá "Incluir materias cerradas"' : ''}.</p>`;
  };
  inp.addEventListener('input', pintar);
  pintar();
  setTimeout(() => inp.focus(), 50);
};

// Al abrir un tema desde la búsqueda, se resaltan las palabras buscadas
function resaltarEnVista(q) {
  const terms = normTxt(q).trim().split(' ').filter((w) => w.length > 1);
  if (!terms.length) return;
  const walker = document.createTreeWalker($('#view'), NodeFilter.SHOW_TEXT, { acceptNode: (n) => n.parentElement.closest('input,textarea,button,svg,mark') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT });
  const nodos = [];
  while (walker.nextNode()) nodos.push(walker.currentNode);
  let primero = null;
  for (const nodo of nodos) {
    const html = resaltar(nodo.nodeValue, q);
    if (html.includes('<mark>')) { const span = document.createElement('span'); span.innerHTML = html; nodo.replaceWith(span); primero = primero || span.querySelector('mark'); }
  }
  if (primero) setTimeout(() => primero.scrollIntoView({ block: 'center', behavior: 'smooth' }), 150);
}

// ---------- Repaso escrito: se chequean las palabras clave ----------
const normTxt = (x) => ' ' + String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ') + ' ';
function chequearClaves(txt, claves) {
  const n = normTxt(txt);
  return claves.map((c) => ({ k: c.k, ok: c.r.some((r) => { const rr = normTxt(r).trim(); const i = n.indexOf(rr); if (i < 0) return false; return n.split(rr).some((_, j, arr) => j > 0 && !/[a-z0-9]/.test(arr[j - 1].slice(-1))); }) }));
}
ROUTES.escrito = (uid, soloIds) => {
  const m = materiaActual();
  const unidades = uid === 'todo' ? m.unidades : m.unidades.filter((u) => u.id === uid);
  if (!session || session.kind !== 'escrito' || session.key !== location.hash) {
    let temas = unidades.flatMap((u) => u.temas).filter((t) => centralDe(t) && (t.claves || []).length);
    if (soloIds) { const set = new Set(soloIds.split(',')); temas = temas.filter((t) => set.has(t.id)); }
    session = { kind: 'escrito', key: location.hash, uid, list: temas.map((t) => t.id), i: 0, txt: '', check: null, res: {}, start: Date.now() };
  }
  const s = session;
  const u0 = unidades[0];
  top = { kicker: 'Repaso escrito · se chequean las palabras clave', title: uid === 'todo' ? 'Todas las unidades' : `Unidad ${u0?.num}: ${u0?.nombre}`, back: '#/temario', small: true };
  if (!s.list.length) { view.innerHTML = '<div class="empty">No hay temas para repasar acá.</div>'; return; }
  if (s.i >= s.list.length) {
    const no = s.list.filter((id) => s.res[id] === 0), medio = s.list.filter((id) => s.res[id] === 1);
    const prom = Math.round(s.list.reduce((a, id) => a + (s.pct?.[id] || 0), 0) / s.list.length * 100);
    const ui = m.unidades.findIndex((x) => x.id === uid);
    const sig = uid !== 'todo' && ui >= 0 && ui < m.unidades.length - 1 ? m.unidades[ui + 1] : null;
    const lista = (ids, tit) => ids.length ? `<section class="col" style="gap:8px"><span class="kicker">${tit}</span><div class="card" style="padding:4px 0">${ids.map((id) => `<a class="topic" href="#/tema/${id}" style="border-top:none">${iconoTema(TEMAS.get(id).tema)}<span class="tn">${esc(TEMAS.get(id).tema.nombre)}</span><span class="tag warn">${Math.round((s.pct?.[id] || 0) * 100)}%</span></a>`).join('')}</div></section>` : '';
    view.innerHTML = `<div class="card col" style="gap:8px;text-align:center;padding:24px"><span class="kicker">Resultado</span><span class="timer">${prom}%</span><span class="muted small">de las palabras clave, en promedio · ${Math.max(1, Math.round((Date.now() - s.start) / 60000))} min</span></div>
      ${lista(no, 'Te faltaron muchas claves: releelos')}${lista(medio, 'Te faltaron algunas')}
      <div class="col" style="gap:8px">
        ${no.length + medio.length ? `<a class="btn block" href="#/escrito/${uid}/${[...no, ...medio].join(',')}">Repetir los que flojearon (${no.length + medio.length})</a>` : ''}
        ${sig ? `<a class="btn ${no.length + medio.length ? 'ghost' : ''} block" href="#/escrito/${sig.id}">Seguir con la Unidad ${esc(sig.num)}</a>` : ''}
        <button class="btn ghost block" data-act="again">Hacerlo de nuevo</button>
      </div>`;
    return;
  }
  const t = TEMAS.get(s.list[s.i]).tema;
  const c = centralDe(t);
  const uT = TEMAS.get(t.id).unidad;
  const ch = s.check;
  const pct = ch ? ch.filter((x) => x.ok).length / ch.length : 0;
  view.innerHTML = `
    <div class="row"><div class="bar grow">${s.list.map((id, k) => `<span style="background:${k < s.i ? (s.res[id] === 2 ? 'var(--ok)' : s.res[id] === 1 ? 'var(--warn-line)' : '#C0392B') : k === s.i ? 'var(--accent)' : 'var(--line2)'}"></span>`).join('')}</div><span class="small muted">${s.i + 1}/${s.list.length}</span></div>
    <span class="chip acc" style="align-self:flex-start;height:auto;padding:6px 10px;white-space:normal">Unidad ${esc(uT.num)} · ${esc(t.nombre)}</span>
    <h2 class="qtitle">${esc(c.q)}</h2>
    ${!ch ? `<label class="lbl" for="esc-txt">Tu respuesta</label>
      <textarea id="esc-txt" style="min-height:150px" autocomplete="off" autocapitalize="sentences">${esc(s.txt)}</textarea>
      <button class="btn block" data-act="esc-corregir">Corregir</button>
      <p class="small muted" style="line-height:1.5">Podés escribir o dictar con el micrófono del teclado. La app busca ${(t.claves || []).length} ideas clave en tu respuesta.</p>` : `
      <section class="card col" style="gap:10px">
        <div class="row"><span class="kicker grow">Palabras clave</span><b style="font-family:var(--head);font-size:22px;color:${pct >= 0.75 ? 'var(--ok)' : pct >= 0.4 ? 'var(--warn)' : '#9A1B1B'}">${ch.filter((x) => x.ok).length} de ${ch.length}</b></div>
        <div style="display:flex;flex-wrap:wrap;gap:6px">${ch.map((x) => `<span class="tag" style="font-size:12px;padding:5px 9px;${x.ok ? 'background:var(--ok-soft);color:var(--ok)' : 'background:#F8E1E1;color:#9A1B1B'}">${x.ok ? '✓' : '✗'} ${esc(x.k)}</span>`).join('')}</div>
      </section>
      <section class="card col" style="gap:6px"><span class="kicker">Tu respuesta</span><p class="small" style="line-height:1.5;white-space:pre-wrap">${esc(s.txt)}</p></section>
      <section class="card col" style="gap:6px"><span class="kicker">Respuesta modelo</span><div class="prose" style="font-size:15px">${md(c.a)}</div></section>
      ${state.settings.geminiKey && navigator.onLine ? `<button class="btn ghost block" data-act="esc-ia">${I.sparkle} Que la IA corrija mi respuesta</button>` : ''}
      <div id="ia-out"></div>
      <button class="btn block" data-act="esc-sig">${s.i + 1 < s.list.length ? 'Siguiente tema' : 'Ver resultado'}</button>`}`;
};

async function iaEscrito() {
  const s = session; const t = TEMAS.get(s.list[s.i]).tema; const c = centralDe(t);
  const out = $('#ia-out');
  out.innerHTML = `<div class="row small muted"><span class="spinner"></span><span>Corrigiendo...</span></div>`;
  try {
    const r = await G.generate(state.settings, { temperature: 0.2, parts: [{ text: `Sos docente de "${materiaActual().nombre}" corrigiendo una respuesta escrita breve para un final oral. Pregunta: ${c.q}\nRespuesta modelo: ${c.a}\nRespuesta del alumno: ${s.txt}\n\nEn 3 a 6 líneas, en español rioplatense: qué está bien, qué concepto falta o está mal, y una nota del 1 al 10. Directo, sin relleno.` }] });
    out.innerHTML = `<section class="ia"><span class="ia-h">Corrección de la IA</span><div class="prose">${md(r)}</div></section>`;
  } catch (e) { out.innerHTML = `<span class="small" style="color:#9A1B1B">${esc(e.message)}</span>`; }
}

// ---------- Recorrido de lectura por unidad ----------
function ultimaLectura(m) {
  const l = (state.settings.lectura || {})[m.id];
  return l && m.unidades.find((u) => u.id === l.u) ? l : null;
}

function parciales(m) {
  if (m.parciales) return m.parciales;
  return [];
}

function siguientePaso(m, modo, id) {
  const us = m.unidades;
  const pas = parciales(m);
  const btn = (href, txt, sub) => `<a class="card row" href="${href}" style="padding:14px"><span class="playbtn">${I.play}</span><span class="col grow" style="gap:2px"><b>${txt}</b>${sub ? `<span class="small muted">${sub}</span>` : ''}</span></a>`;
  if (modo === 'unidad') {
    const i = us.findIndex((u) => u.id === id);
    const out = [];
    const pi = pas.findIndex((p) => p.unidades[p.unidades.length - 1] === id);
    if (pi >= 0) out.push(btn(`#/quiz/parcial/${pi}`, `Test del ${pas[pi].nombre.toLowerCase()}`, `Unidades ${pas[pi].unidades.map((x) => us.find((u) => u.id === x)?.num).join(', ')}`));
    if (i < us.length - 1) out.push(btn(`#/leer/${us[i + 1].id}/0`, `Seguir con la Unidad ${us[i + 1].num}`, esc(us[i + 1].nombre)));
    else out.push(btn('#/quiz/total', 'Test final: todo el programa', `${us.length} unidades`));
    return `<section class="col" style="gap:8px"><span class="kicker">Siguiente</span>${out.join('')}</section>`;
  }
  if (modo === 'parcial') {
    const p = pas[+id];
    const last = us.findIndex((u) => u.id === p.unidades[p.unidades.length - 1]);
    const out = [];
    if (last < us.length - 1) out.push(btn(`#/leer/${us[last + 1].id}/0`, `Seguir con la Unidad ${us[last + 1].num}`, esc(us[last + 1].nombre)));
    else out.push(btn('#/quiz/total', 'Test final: todo el programa', ''));
    return `<section class="col" style="gap:8px"><span class="kicker">Siguiente</span>${out.join('')}</section>`;
  }
  if (modo === 'total') return `<section class="col" style="gap:8px"><span class="kicker">Para cerrar</span>${btn('#/oral/final', 'Simulacro de final oral', '6 preguntas para responder en voz alta')}</section>`;
  return '';
}

ROUTES.leer = (uid, idx) => {
  const m = materiaActual();
  const u = m.unidades.find((x) => x.id === uid) || m.unidades[0];
  const t = u.temas[Math.max(0, Math.min(u.temas.length - 1, +idx || 0))];
  location.replace('#/tema/' + t.id);
};

// ---------- Resumen completo (apuntes completados) ----------
function resumenHTML(m, marcar) {
  const blq = (b) => {
    if (b.src === 'grafico') return renderDiagram(b.id);
    if (b.src === 'catedra') return `${marcar ? '<span class="res-tag" style="color:var(--muted)">Material de la cátedra</span>' : ''}<div class="prose">${md(b.md)}</div>`;
    if (b.svg) return `<div class="ia-svg">${b.svg}</div>${b.md ? `<div class="prose">${md(b.md)}</div>` : ''}`;
    const ia = b.src === 'ia';
    const etiqueta = ia ? 'Completado por IA' : b.src === 'material' ? `De tu material${b.origen ? ': ' + esc(b.origen) : ''}` : '';
    return marcar && (ia || b.src === 'material') ? `<div class="${ia ? 'res-ia' : 'res-mat'}"><span class="res-tag">${etiqueta}</span><div class="prose">${md(b.md)}</div></div>` : `<div class="prose">${md(b.md)}</div>`;
  };
  return m.unidades.map((u) => `<section class="res-u">
    <h2 class="res-uh">Unidad ${esc(u.num)} · ${esc(u.nombre)}</h2>
    ${u.temas.map((t) => {
      const bs = [...bloquesTema(t), ...(state.extra[t.id] || [])];
      const orales = items(t.id).oral;
      return `<article class="res-t" id="res-${t.id}"><h3 class="res-th">${esc(t.nombre)}</h3>
        ${bs.length ? bs.map(blq).join('') : '<p class="muted small">Tema sin contenido todavía.</p>'}
        ${orales.length ? `<div class="res-q"><b>Preguntas de examen</b><ul>${orales.map((o) => `<li>${esc(o.q)}</li>`).join('')}</ul></div>` : ''}
      </article>`;
    }).join('')}
  </section>`).join('');
}

ROUTES.resumen = () => {
  const m = materiaActual();
  top = { kicker: 'Apuntes completos', title: m.nombre, back: '#/temario', small: m.nombre.length > 22 };
  const marcar = sessionStorage.getItem('res-marcar') !== 'no';
  const n = temasDe(m).length;
  view.innerHTML = `
    <section class="card col no-print" style="gap:10px">
      <span class="small muted" style="line-height:1.5">Tus apuntes con todo lo que se completó: lo que faltaba del programa, los gráficos y lo que cargaste. ${n} temas en ${m.unidades.length} unidades.</span>
      <label class="check" style="border:none;padding:0"><input type="checkbox" data-act="res-marcar" ${marcar ? 'checked' : ''}><span>Marcar lo que agregó la IA</span></label>
      <div class="btnrow"><button class="btn sm" data-act="res-pdf">${I.download} Guardar como PDF</button><button class="btn ghost sm" data-act="res-file">Descargar archivo</button></div>
      <span class="small muted" style="line-height:1.5">En iPhone, "Guardar como PDF" abre la ventana de impresión: tocá Compartir y elegí "Guardar en Archivos". El archivo descargado se abre con Word o Google Docs.</span>
    </section>
    <nav class="card no-print" style="padding:12px 16px"><b class="small">Índice</b>${m.unidades.map((u) => `<div class="small" style="margin-top:8px;font-weight:700">Unidad ${esc(u.num)} · ${esc(u.nombre)}</div>${u.temas.map((t) => `<a class="small" href="#/resumen" data-act="res-ir" data-id="${t.id}" style="display:block;padding:4px 0 4px 12px;color:var(--accent-ink)">${esc(t.nombre)}</a>`).join('')}`).join('')}</nav>
    <div class="res-doc"><h1 class="res-title">${esc(m.nombre)}</h1>${m.oficial ? `<p class="muted small">${esc(m.oficial)}</p>` : ''}${resumenHTML(m, marcar)}</div>`;
};

function resumenArchivo(m) {
  const marcar = sessionStorage.getItem('res-marcar') !== 'no';
  const css = `body{font-family:Calibri,Arial,sans-serif;font-size:11.5pt;line-height:1.5;color:#15171C;max-width:780px;margin:24px auto;padding:0 20px}h1{font-size:22pt}h2{font-size:16pt;margin-top:28px;border-bottom:2px solid #15171C;padding-bottom:4px}h3{font-size:13pt;margin:20px 0 6px}.res-ia{border-left:3px solid #E08A1E;background:#FFFAF3;padding:6px 12px;margin:8px 0}.res-mat{border-left:3px solid #3346D3;background:#F8F9FF;padding:6px 12px;margin:8px 0}.res-tag{font-size:8.5pt;font-weight:bold;color:#9A5200;text-transform:uppercase}.uso{background:#F2F3F6;padding:8px 10px}.src{font-size:9pt;font-weight:bold;text-transform:uppercase;color:#5A606B}figure{margin:12px 0}.res-q{margin-top:8px}svg{max-width:420px}`;
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>${esc(m.nombre)} · apuntes completos</title><style>${css}</style></head><body><h1>${esc(m.nombre)}</h1>${m.oficial ? `<p>${esc(m.oficial)}</p>` : ''}${resumenHTML(m, marcar)}</body></html>`;
}

// ---------- Gestión de materias ----------
ROUTES.materias = () => {
  top = { kicker: 'Más', title: 'Materias', back: '#/mas' };
  const aprobando = sessionStorage.getItem('aprobar');
  const fila = (m) => {
    const c = counts(m); const e = estadoMat(m.id); const info = (state.settings.matEstado || {})[m.id] || {};
    const tipo = m.tipo === 'autodidacta' ? 'Autodidacta' : m.tipo === 'tesis' ? 'Defensa de tesis' : 'Materia';
    const cerrada = e === 'aprobada' || e === 'archivada';
    const cd = cursada(m.id);
    return `<section class="card col" style="gap:10px">
    <div class="row"><div class="col grow" style="gap:2px"><b>${esc(m.nombre)}</b><span class="small muted">${tipo} · ${c.aprendido}/${c.total} temas aprendidos</span></div>${e === 'aprobada' ? `<span class="chip ok">Aprobada${info.nota ? ' · ' + esc(info.nota) : ''}</span>` : e === 'archivada' ? '<span class="chip off">Archivada</span>' : e === 'pendiente' ? '<span class="chip warn">Pendiente</span>' : m.id === materiaActual()?.id ? '<span class="chip acc">Actual</span>' : ''}</div>
    ${e === 'aprobada' && info.fecha ? `<span class="small muted">Aprobada el ${esc(info.fecha.split('-').reverse().join('/'))}</span>` : ''}
    <span class="pbar"><i style="width:${c.total ? (c.aprendido / c.total) * 100 : 0}%;background:var(--ok)"></i><i style="width:${c.total ? (c.visto / c.total) * 100 : 0}%;background:var(--accent)"></i></span>
    ${cerrada ? '' : `<span class="small muted" style="font-weight:500">Días que cursás</span>
    <div class="row" style="gap:6px;flex-wrap:wrap">${[1, 2, 3, 4, 5, 6, 0].map((d) => `<button class="fbtn ${cd.includes(d) ? 'on' : ''}" style="height:32px;padding:0 10px" data-act="cursa" data-id="${m.id}" data-d="${d}">${DIAS[d]}</button>`).join('')}</div>
    <label class="small muted" style="font-weight:500" for="ex-${m.id}">Próximo examen (parcial, final o recuperatorio)</label>
    <input id="ex-${m.id}" type="date" data-act="exam-date-m" data-id="${m.id}" value="${esc(m.examen?.fecha || '')}">`}
    ${aprobando === m.id ? `<div class="col" style="gap:8px;border-top:1px solid var(--line);padding-top:10px"><b style="font-size:14px">Marcar como aprobada</b>
      <label class="small muted" for="ap-nota">Nota (opcional)</label><input id="ap-nota" type="text" inputmode="decimal" placeholder="" autocomplete="off">
      <label class="small muted" for="ap-fecha">Fecha</label><input id="ap-fecha" type="date" value="${new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10)}">
      <div class="btnrow"><button class="btn sm" data-act="aprobar-ok" data-id="${m.id}">Guardar</button><button class="btn ghost sm" data-act="aprobar-form" data-id="">Cancelar</button></div></div>` : `<div class="btnrow">
      ${cerrada ? `<button class="btn ghost sm" data-act="mat-estado" data-e="activa" data-id="${m.id}">Reactivar</button>${e === 'archivada' ? `<button class="btn ghost sm" data-act="aprobar-form" data-id="${m.id}">Aprobada</button>` : ''}` : `${m.id === materiaActual()?.id ? '' : `<button class="btn sm" data-act="materia-go" data-id="${m.id}">Estudiar esta</button>`}
      <button class="btn ghost sm" data-act="aprobar-form" data-id="${m.id}">Aprobada</button>
      ${e === 'pendiente' ? `<button class="btn ghost sm" data-act="mat-estado" data-e="activa" data-id="${m.id}">Cursando</button>` : `<button class="btn ghost sm" data-act="mat-estado" data-e="pendiente" data-id="${m.id}">Pendiente</button>`}
      <button class="btn ghost sm" data-act="mat-estado" data-e="archivada" data-id="${m.id}">Archivar</button>`}
      ${m.propia ? `<button class="btn ghost sm" data-act="del-materia" data-id="${m.id}" style="color:#9A1B1B">Borrar</button>` : ''}
    </div>`}</section>`; };
  const pe = pendientesMat(), ce = cerradas();
  view.innerHTML = `
    <span class="kicker">Cursando</span>
    ${activas().map(fila).join('') || '<div class="empty">No hay materias activas.</div>'}
    <a class="btn block" href="#/materia">${I.plus} Nueva materia, tema propio o tesis</a>
    <a class="btn ghost block" href="#/proponer" data-act="prop-nuevo">${I.sparkle} Proponeme temas para aprender</a>
    <div class="row" style="gap:8px"><input id="imp-link" type="text" placeholder="Pegá un enlace de materia" autocomplete="off" style="flex:1;min-width:0"><button class="btn sm" data-act="imp-link">Cargar</button></div>
    <label class="btn ghost block" style="cursor:pointer">${I.upload} Importar materia desde un archivo<input type="file" id="imp-mat" hidden accept=".json,application/json"></label>
    ${pe.length ? `<span class="kicker" style="margin-top:8px">Pendientes de retomar</span><p class="small muted" style="line-height:1.5;margin:0">Desaprobadas o sin rendir. Entran al plan de Hoy cuando tienen fecha de examen.</p>${pe.map(fila).join('')}` : ''}
    ${ce.length ? `<span class="kicker" style="margin-top:8px">Cerradas</span><p class="small muted" style="line-height:1.5;margin:0">Aprobadas y archivadas. No aparecen en Hoy, Temario ni en los repasos. Tu avance queda guardado.</p>${ce.map(fila).join('')}` : ''}
    <p class="small muted" style="line-height:1.5">El plan de Hoy reparte los temas entre las materias según la fecha de examen y los días que cursás: la del examen más cercano va primero, y el día antes de cursar suma temas de esa materia.</p>`;
};

function temasVacios(m) {
  return temasDe(m).filter((t) => !bloquesTema(t).length && !(state.extra[t.id] || []).length);
}

let genTodoEstado = '';
// Si el mismo tema se generó en la app y en la nube a la vez, queda un solo resumen.
function dedupeIA() {
  let cambio = false;
  for (const [id, l] of Object.entries(state.extra || {})) {
    const prs = l.filter((b) => b.src === 'ia' && b.titulo === 'Primer resumen').sort((a, b) => (a.fecha || 0) - (b.fecha || 0));
    if (prs.length < 2) continue;
    const fuera = new Set(prs.slice(1).map((b) => b.id));
    state.extra[id] = l.filter((b) => !fuera.has(b.id));
    for (const b of fuera) state.tomb[b] = Date.now();
    const x = state.extraItems[id];
    if (x) for (const k of ['tarjetas', 'quiz', 'oral']) x[k] = (x[k] || []).filter((it) => ![...fuera].some((b) => String(it.id).startsWith(`${id}:${b}`)));
    cambio = true;
  }
  if (cambio) { save('extra'); save('extraItems'); save('tomb'); }
}
function ctxMateria(m) {
  const auto = m.tipo === 'autodidacta';
  return `${auto ? `Estoy aprendiendo por mi cuenta: "${m.nombre}". ${m.objetivo ? 'Mi objetivo: ' + m.objetivo + '. ' : ''}${m.nivel ? 'Mi nivel: ' + m.nivel + '.' : ''}` : `Materia universitaria: "${m.nombre}".`}
Temario completo, para contexto:
${m.unidades.map((u) => `${u.num}. ${u.nombre}: ${u.temas.map((x) => x.nombre).join('; ')}`).join('\n')}`;
}
const FORMATO_TEMA = `{"md": "resumen en markdown simple: primero la idea central en dos o tres oraciones, después los conceptos clave con definiciones, para qué sirve en la práctica y un ejemplo concreto. Entre 250 y 450 palabras.", "tarjetas": [{"f": "pregunta corta", "b": "respuesta"}], "quiz": [{"q": "pregunta", "ops": ["A","B","C","D"], "ok": 0, "exp": "por qué"}], "oral": [{"q": "pregunta para explicar en voz alta", "guia": ["punto clave"]}]}`;
function aplicarContenido(id, r) {
  if (!r || !r.md) throw new Error('La respuesta vino vacía.');
  if ((state.extra[id] || []).some((b) => b.src === 'ia' && b.titulo === 'Primer resumen')) return; // ya llegó, por ejemplo desde el generador en la nube
  const bid = 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 4);
  (state.extra[id] = state.extra[id] || []).push({ id: bid, temaId: id, src: 'ia', titulo: 'Primer resumen', md: r.md || '', fecha: Date.now() });
  const x = state.extraItems[id] = state.extraItems[id] || { tarjetas: [], quiz: [], oral: [] };
  (r.tarjetas || []).forEach((c, i) => x.tarjetas.push({ f: c.f, b: c.b, id: `${id}:${bid}t${i}` }));
  (r.quiz || []).forEach((c, i) => { if (Array.isArray(c.ops) && c.ops.length >= 2) x.quiz.push({ q: c.q, ops: c.ops, ok: +c.ok || 0, exp: c.exp || '', id: `${id}:${bid}q${i}` }); });
  (r.oral || []).forEach((c, i) => x.oral.push({ q: c.q, guia: c.guia || [], id: `${id}:${bid}o${i}` }));
  save('extra'); save('extraItems');
}
async function generarContenidoTema(id, onWait) {
  const ref = TEMAS.get(id);
  const r = await G.generate(state.settings, { json: true, temperature: 0.4, onWait, parts: [{ text: `${ctxMateria(ref.materia)}

Prepará el tema "${ref.tema.nombre}" (unidad ${ref.unidad.num}: ${ref.unidad.nombre}).
Devolvé SOLO JSON: ${FORMATO_TEMA}
Entre 3 y 5 tarjetas, 2 o 3 de quiz y 1 o 2 de oral. Español rioplatense, sin relleno. Si no estás seguro de un dato, no lo pongas.` }] });
  aplicarContenido(id, r);
}
// Varios temas en un solo pedido: mucho más rápido con el límite gratuito.
async function generarVarios(ts, onWait) {
  const m = TEMAS.get(ts[0].id).materia;
  const r = await G.generate(state.settings, { json: true, temperature: 0.4, onWait, parts: [{ text: `${ctxMateria(m)}

Prepará estos ${ts.length} temas, cada uno por separado:
${ts.map((t, k) => `${k + 1}. id "${t.id}": "${t.nombre}" (unidad ${TEMAS.get(t.id).unidad.num}: ${TEMAS.get(t.id).unidad.nombre})`).join('\n')}
Devolvé SOLO JSON: {"temas": [{"id": "el id del tema", ...el resto con este formato: ${FORMATO_TEMA}}]}
Uno por tema, en el mismo orden. Para cada tema: entre 3 y 5 tarjetas, 2 o 3 de quiz y 1 o 2 de oral. No repitas entre temas lo que ya explicaste en otro. Español rioplatense, sin relleno. Si no estás seguro de un dato, no lo pongas.` }] });
  const lista = Array.isArray(r) ? r : r.temas || [];
  let ok = 0;
  ts.forEach((t, k) => { const x = lista.find((y) => y && y.id === t.id) || lista[k]; if (x && x.md) { aplicarContenido(t.id, x); ok++; } });
  if (!ok) throw new Error('La respuesta no trajo los temas.');
  return ok;
}

const generando = new Set(); // temas que se están generando ahora
const genActivo = {}; // materias con generación en segundo plano corriendo
async function generarUno(id, onWait) {
  if (generando.has(id)) return false;
  generando.add(id);
  try { await generarContenidoTema(id, onWait); return true; } finally { generando.delete(id); }
}
// Genera en segundo plano el contenido de todos los temas vacíos de una materia, en orden del temario.
async function generarTodo(m = materiaActual()) {
  if (!m || genActivo[m.id]) return;
  if (!hayIA()) { genTodoEstado = 'Para generar el contenido hace falta la clave de Gemini (Más, Ajustes).'; refrescarGen(); return; }
  genActivo[m.id] = true;
  let wl = null; try { wl = await navigator.wakeLock?.request('screen'); } catch {}
  const ag = state.settings.autogen || {}; ag[m.id] = true; state.settings.autogen = ag; save('settings');
  const total = temasDe(m).length;
  try {
    for (;;) {
      const lista = temasVacios(m).filter((t) => !generando.has(t.id));
      if (!lista.length) break;
      const u0 = TEMAS.get(lista[0].id).unidad;
      const lote = lista.filter((t) => TEMAS.get(t.id).unidad === u0).slice(0, 4);
      const t = lote[0];
      const hechos = total - temasVacios(m).length;
      genTodoEstado = `Generando contenido de ${m.nombre}: ${hechos} de ${total} listos. Ahora: ${lote.map((x) => x.nombre).join(', ')}.`; refrescarGen();
      const onWait = (sec, prov) => { genTodoEstado = prov ? `Probando con ${prov}...` : `Límite gratuito de la IA: sigo en ${sec} s...`; refrescarGen(); };
      lote.forEach((x) => generando.add(x.id));
      try { await generarVarios(lote, onWait); }
      catch (e) {
        // si el lote falla, se intenta de a un tema
        lote.forEach((x) => generando.delete(x.id));
        try { await generarUno(t.id, onWait); }
        catch (e2) { genTodoEstado = 'Se cortó la generación: ' + e2.message + ' Tocá Generar para seguir.'; refrescarGen(); return; }
      } finally { lote.forEach((x) => generando.delete(x.id)); }
      if (location.hash.startsWith('#/temario') || lote.some((x) => location.hash === `#/tema/${x.id}`)) route();
    }
    delete ag[m.id]; state.settings.autogen = ag; save('settings');
    genTodoEstado = ''; toast('Contenido generado: ' + m.nombre); refrescarGen();
    if (/^(#\/?(hoy|temario)?)?$/.test(location.hash)) route();
  } finally { genActivo[m.id] = false; try { await wl?.release(); } catch {} }
}
function refrescarGen() { document.querySelectorAll('.gen-estado').forEach((o) => { o.textContent = genTodoEstado; }); }

const PROMPT_AUTO = (tema, objetivo, nivel, horas) => `Quiero aprender por mi cuenta: "${tema}".
${objetivo ? `Para qué: ${objetivo}.` : ''} Nivel actual: ${nivel}. Tiempo disponible: ${horas || 'unas 4'} horas por semana.
Armá un temario de aprendizaje progresivo, de lo básico a lo aplicado. Primero una unidad de panorama general (el "producto mínimo" del tema: lo esencial para entender de qué se trata), después unidades que profundizan, y al final una unidad de práctica o proyecto.
Devolvé SOLO JSON: {"nombre": "nombre corto del tema", "unidades": [{"nombre": "...", "temas": ["tema concreto 1", "tema concreto 2"]}]}
Entre 3 y 7 unidades, de 3 a 7 temas cada una. Español rioplatense.`;

// ---------- Sprints (estudio ágil) ----------
function sprintActivo(m) {
  return (state.sprints || []).find((x) => !x.cerrado && x.materia === m?.id) || null;
}

function sprintStats(sp) {
  const ts = sp.temas.map((id) => TEMAS.get(id)?.tema).filter(Boolean);
  const col = { porVer: [], vistos: [], aprendidos: [] };
  for (const t of ts) {
    const e = estado(t.id);
    if (e === 'aprendido' && !aRepasar(t.id)) col.aprendidos.push(t); else if (e === 'pendiente') col.porVer.push(t); else col.vistos.push(t);
  }
  const total = (new Date(sp.fin) - new Date(sp.inicio)) / 86400000 + 1;
  const hoy = Math.min(total, Math.max(1, Math.floor((Date.now() - new Date(sp.inicio + 'T00:00:00')) / 86400000) + 1));
  return { col, total: Math.round(total), hoy, ts };
}

function sprintCard(m, sp) {
  const s = sprintStats(sp);
  const vencido = new Date(sp.fin + 'T23:59:59') < new Date();
  return `<a class="card col" href="#/sprint" style="gap:10px">
    <div class="row"><span class="kicker grow">Sprint · ${vencido ? 'terminó: hacé la retro' : `día ${s.hoy} de ${s.total}`}</span><span class="small muted">${s.col.aprendidos.length}/${s.ts.length}</span></div>
    <b style="font-size:16px;line-height:1.3">${esc(sp.objetivo)}</b>
    <div class="grid2" style="grid-template-columns:repeat(3,minmax(0,1fr));gap:6px">
      <span class="col" style="background:var(--soft);border-radius:12px;padding:8px 10px;gap:0"><b style="font-family:var(--head);font-size:20px">${s.col.porVer.length}</b><span class="small muted">Por ver</span></span>
      <span class="col" style="background:var(--accent-soft);border-radius:12px;padding:8px 10px;gap:0"><b style="font-family:var(--head);font-size:20px;color:var(--accent-ink)">${s.col.vistos.length}</b><span class="small" style="color:var(--accent-ink)">Vistos</span></span>
      <span class="col" style="background:var(--ok-soft);border-radius:12px;padding:8px 10px;gap:0"><b style="font-family:var(--head);font-size:20px;color:var(--ok)">${s.col.aprendidos.length}</b><span class="small" style="color:var(--ok)">Aprendidos</span></span>
    </div></a>`;
}

const hoyISO = (d = 0) => { const x = new Date(Date.now() + d * 86400000); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`; };

ROUTES.sprint = () => {
  const m = materiaActual();
  const sp = sprintActivo(m);
  top = { kicker: m?.nombre || '', title: 'Sprint', back: '#/hoy' };
  if (!sp) {
    const dias = diasHasta(m.examen?.fecha);
    const dur = dias && dias > 0 && dias < 7 ? dias : 7;
    const sug = [...temasDe(m)].filter((t) => estado(t.id) !== 'aprendido' || aRepasar(t.id)).sort((a, b) => prioridad(b) - prioridad(a));
    const n = Math.min(sug.length, dias && dias > 0 && dias < 7 ? sug.length : Math.max(4, Math.round(dur * 1.5)));
    const pick = new Set(sug.slice(0, n).map((t) => t.id));
    view.innerHTML = `
      <p class="muted" style="line-height:1.5">Un sprint es un tramo corto con un objetivo concreto. La app arma el tablero con tus temas y al cierre te muestra qué salió y qué falló, para planear el siguiente.</p>
      <label class="lbl" for="sp-fin">Termina el</label>
      <input type="date" id="sp-fin" value="${hoyISO(dur - 1)}">
      <label class="lbl" for="sp-obj">Objetivo</label>
      <input type="text" id="sp-obj" value="${esc(dias && dias > 0 && dias < 7 ? `Llegar al final con ${n} temas aprendidos` : `Aprender ${n} temas`)}">
      <span class="kicker">Temas del sprint (sugeridos por prioridad)</span>
      <div class="card" style="padding:4px 16px">${m.unidades.map((u) => u.temas.map((t) => `<label class="check"><input type="checkbox" data-sp="${t.id}" ${pick.has(t.id) ? 'checked' : ''}><span>${esc(u.num)} · ${esc(t.nombre)}</span></label>`).join('')).join('')}</div>
      <button class="btn block" data-act="sp-crear">Empezar sprint</button>`;
    return;
  }
  const st = sprintStats(sp);
  const vencido = new Date(sp.fin + 'T23:59:59') < new Date();
  const columna = (nombre, lista, color) => `<section class="col" style="gap:6px"><span class="kicker" style="color:${color}">${nombre} · ${lista.length}</span><div class="card" style="padding:4px 0">${lista.length ? lista.map((t) => `<a class="topic" href="#/tema/${t.id}" style="border-top:none">${iconoTema(t)}<span class="tn">${esc(t.nombre)}</span></a>`).join('') : '<div class="empty" style="padding:12px">Nada acá</div>'}</div></section>`;
  // Retro: errores del período
  const desde = new Date(sp.inicio + 'T00:00:00').getTime();
  const errores = {};
  for (const h of state.history) if (h.t >= desde && h.temaId && sp.temas.includes(h.temaId) && h.ok === false) errores[h.temaId] = (errores[h.temaId] || 0) + 1;
  const peores = Object.entries(errores).sort((a, b) => b[1] - a[1]).slice(0, 5);
  const practicas = state.history.filter((h) => h.t >= desde).length;
  view.innerHTML = `
    <section class="card dark col" style="gap:8px"><span class="kicker">${vencido ? 'Terminó' : `Día ${st.hoy} de ${st.total}`} · hasta ${esc(sp.fin.split('-').reverse().join('/'))}</span><h2>${esc(sp.objetivo)}</h2>
      <div class="pbar" style="background:#3A3E47;height:8px"><i style="width:${(st.col.aprendidos.length / Math.max(1, st.ts.length)) * 100}%;background:#4ED1A7"></i><i style="width:${(st.col.vistos.length / Math.max(1, st.ts.length)) * 100}%;background:#8E9BFF"></i></div></section>
    ${columna('Por ver', st.col.porVer, 'var(--muted)')}
    ${columna('Vistos, falta afianzar', st.col.vistos, 'var(--accent)')}
    ${columna('Aprendidos', st.col.aprendidos, 'var(--ok)')}
    <section class="card col" style="gap:8px">
      <b>Retro${vencido ? '' : ' (parcial)'}</b>
      <span class="small muted">${practicas} prácticas en este sprint · ${st.col.aprendidos.length} de ${st.ts.length} temas aprendidos</span>
      ${peores.length ? `<span class="small"><b>Donde más fallaste:</b> ${peores.map(([id, n]) => `${esc(TEMAS.get(id).tema.nombre)} (${n})`).join(', ')}</span>` : '<span class="small muted">Sin errores registrados todavía.</span>'}
      <label class="lbl" for="sp-retro">¿Qué funcionó y qué cambiarías?</label>
      <textarea id="sp-retro" style="min-height:80px">${esc(sp.retro || '')}</textarea>
      <div class="btnrow"><button class="btn ghost sm" data-act="sp-retro">Guardar nota</button><button class="btn sm" data-act="sp-cerrar">Cerrar sprint</button></div>
      <span class="small muted">Al cerrar, lo que no llegó a aprendido pasa como sugerencia al próximo sprint.</span>
    </section>
    ${(state.sprints || []).filter((x) => x.cerrado && x.materia === m.id).slice(-3).reverse().map((x) => `<div class="card small col" style="gap:4px"><b>${esc(x.objetivo)}</b><span class="muted">${esc(x.inicio)} a ${esc(x.fin)} · ${x.logrados || 0} de ${x.temas.length} aprendidos</span>${x.retro ? `<span>${esc(x.retro)}</span>` : ''}</div>`).join('')}`;
};

// ---------- Ensayo de exposición (tesis) ----------
ROUTES.ensayo = (id) => {
  const ref = TEMAS.get(id);
  if (!ref) { view.innerHTML = '<div class="empty">No encontré el guion.</div>'; return; }
  const t = ref.tema;
  const min = t.minutos || ref.materia.exposicionMin || 20;
  top = { kicker: t.minutos ? 'Ensayo de tu parte' : 'Ensayo de la exposición', title: `${min} minutos`, back: `#/tema/${id}` };
  const secciones = bloquesTema(t).map((b) => b.md).join('\n').split('\n').filter((l) => /^#{1,4}\s/.test(l)).map((l) => l.replace(/^#+\s*/, ''));
  if (!session || session.kind !== 'ensayo' || session.id !== id) session = { kind: 'ensayo', id, start: null, acc: 0, marks: [] };
  const s = session;
  view.innerHTML = `
    <section class="card dark col" style="gap:10px;align-items:center;text-align:center;padding:28px">
      <span class="timer" id="en-clock" style="font-size:56px">0:00</span>
      <span class="small" style="color:#B8BDC7" id="en-rest"></span>
      <div class="btnrow" style="width:100%"><button class="btn" data-act="en-toggle">${s.start ? 'Pausar' : s.acc ? 'Seguir' : 'Empezar'}</button><button class="btn ghost" data-act="en-mark" ${s.start ? '' : 'disabled'}>Siguiente parte</button></div>
    </section>
    ${secciones.length ? `<div class="card" style="padding:4px 16px">${secciones.map((sec, k) => `<div class="check" style="cursor:default"><span style="width:24px;font-weight:700;color:${k < s.marks.length ? 'var(--ok)' : k === s.marks.length ? 'var(--accent)' : 'var(--muted)'}">${k + 1}</span><span class="grow">${esc(sec)}</span><span class="small muted">${s.marks[k] ? Math.floor(s.marks[k] / 60) + ':' + String(Math.floor(s.marks[k] % 60)).padStart(2, '0') : ''}</span></div>`).join('')}</div>` : ''}
    <button class="btn ghost sm" data-act="en-reset">Reiniciar</button>
    <article class="prose">${md(bloquesTema(t).map((b) => b.md || (DIAGRAMS[b.id] ? DIAGRAMS[b.id].titulo + ': ' + DIAGRAMS[b.id].uso : '')).join('\n\n'))}</article>`;
  const clock = $('#en-clock'), rest = $('#en-rest');
  const tick = () => {
    if (!clock.isConnected) return;
    const sec = (s.acc + (s.start ? Date.now() - s.start : 0)) / 1000;
    clock.textContent = `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;
    const left = min * 60 - sec;
    rest.textContent = left >= 0 ? `Quedan ${Math.ceil(left / 60)} min` : `Te pasaste ${Math.ceil(-left / 60)} min`;
    clock.style.color = left < 0 ? '#FFB27D' : '';
  };
  tick();
  const iv = setInterval(tick, 500);
  cleanup = () => clearInterval(iv);
};


// ---------- Tesis grupal: tu parte de la exposición ----------
function cardMiParte(m) {
  const u = m.unidades.find((x) => x.parte);
  if (u) {
    const total = u.temas.find((t) => t.tipo === 'guion');
    return `<section class="card col" style="gap:8px"><b>Tu parte: ${esc(u.parte)}</b><span class="small muted" style="line-height:1.5">${u.temas.filter((t) => t.memo).length} intervenciones${total?.minutos ? `, unos ${total.minutos} min hablando` : ''}. Memorizalas con el pie de quien habla antes y ensayá con cronómetro.</span>
      <div class="btnrow">${total ? `<a class="btn sm" href="#/tema/${total.id}">Ver mi parte</a><a class="btn ghost sm" href="#/memo/${u.temas.find((t) => t.memo)?.id || total.id}">Memorizar</a><a class="btn ghost sm" href="#/grabar/${u.temas.find((t) => t.memo && !/dimensi/i.test(t.nombre))?.id || total.id}">Grabar de memoria</a>` : ''}<a class="btn ghost sm" href="#/miparte">Cambiar</a></div></section>`;
  }
  return `<a class="card row" href="#/miparte"><span class="playbtn">${I.mic}</span><span class="col grow" style="gap:2px"><b>¿La exponen en grupo? Cargá tu parte</b><span class="small muted">Subí el PDF con lo que dice cada uno y elegí quién sos</span></span></a>`;
}

let parteJob = null; // { estado, r: {personas, bloques}, error }
const PROMPT_PARTE = `Este documento es el guion de la exposición grupal de una defensa de tesis: dice qué dice cada integrante y en qué orden.
Devolvé SOLO JSON: {"personas": ["nombre de cada integrante tal como figura, por ejemplo Persona A"], "bloques": [{"persona": "quién habla", "titulo": "tema de esa intervención en pocas palabras", "texto": "lo que dice, COPIADO TEXTUAL del documento"}]}
Reglas: respetá el orden del documento. Un bloque por cada intervención seguida de una misma persona. Copiá el texto exacto, sin resumir, corregir ni agregar nada. Si hay indicaciones de tiempo o de diapositiva, dejalas dentro del texto entre corchetes.`;

function parsearParteLocal(txt) {
  const bloques = []; let cur = null;
  for (const raw of txt.split(/\r?\n/)) {
    const l = raw.trim(); if (!l) continue;
    const mm = l.match(/^(persona\s+[a-z0-9]+|integrante\s+[a-z0-9]+|[A-ZÁÉÍÓÚÑ][a-záéíóúñ]+(?:\s[A-ZÁÉÍÓÚÑ][a-záéíóúñ]+)?)\s*[:\-–]\s*(.*)$/i);
    if (mm && (/^(persona|integrante)/i.test(mm[1]) || mm[2])) { cur = { persona: mm[1].replace(/\s+/g, ' ').replace(/^\w/, (c) => c.toUpperCase()), titulo: '', texto: mm[2] || '' }; bloques.push(cur); }
    else if (cur) cur.texto += (cur.texto ? '\n' : '') + l;
  }
  const personas = [...new Set(bloques.map((b) => b.persona))];
  return { personas, bloques: bloques.filter((b) => b.texto.trim()) };
}

async function importarMateria(j) {
  const mat = j && j.studio === 'materia' ? j.materia : j;
  if (!mat || !mat.id || !mat.nombre || !Array.isArray(mat.unidades) || !mat.unidades.every((u) => Array.isArray(u.temas))) throw new Error('El archivo no es una materia de Studio.');
  mat.propia = true; mat.t = Date.now();
  setEstadoMat(mat.id, 'activa');
  await guardarMateria(mat);
  toast(`Materia cargada: ${mat.nombre}`);
  location.replace('#/temario');
  autoSync();
}
// Importar desde un enlace: el archivo está cifrado en el sitio y la clave va solo en el enlace (después del #, no viaja al servidor).
ROUTES.importar = async (nombre, clave) => {
  top = { kicker: 'Materias', title: 'Cargando materia' };
  view.innerHTML = '<div class="card row small"><span class="spinner"></span><span>Descargando y abriendo la materia...</span></div>';
  try {
    if (!/^[\w-]+$/.test(nombre || '') || !clave) throw new Error('El enlace está incompleto.');
    const r = await fetch(`./imports/${nombre}.enc?t=${Date.now()}`, { cache: 'no-store' });
    if (!r.ok) throw new Error('No encontré el archivo. Revisá la conexión.');
    const datos = Uint8Array.from(atob((await r.text()).trim()), (c) => c.charCodeAt(0));
    const raw = Uint8Array.from(atob(clave.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
    const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
    const plano = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: datos.slice(0, 12) }, key, datos.slice(12));
    await importarMateria(JSON.parse(new TextDecoder().decode(plano)));
  } catch (e) {
    view.innerHTML = `<div class="card small" style="color:#9A1B1B;line-height:1.5">${esc(e.name === 'OperationError' ? 'La clave del enlace no coincide con el archivo.' : e.message || String(e))}</div><a class="btn ghost block" href="#/materias">Ir a Materias</a>`;
  }
};

ROUTES.miparte = () => {
  const m = materiaActual();
  top = { kicker: 'Defensa de tesis', title: 'Tu parte', back: '#/temario' };
  if (!m || m.tipo !== 'tesis') { view.innerHTML = '<div class="empty">Elegí primero la materia de la defensa.</div>'; return; }
  const j = parteJob;
  if (j && j.estado) { view.innerHTML = `<div class="card row small"><span class="spinner"></span><span>${esc(j.estado)}</span></div>`; return; }
  if (j && j.r) {
    const cuenta = (p) => j.r.bloques.filter((b) => b.persona === p).length;
    const sug = j.r.personas.find((p) => /\bB\b/.test(p));
    view.innerHTML = `<section class="card col" style="gap:8px"><b>¿Quién sos?</b><span class="small muted" style="line-height:1.5">Encontré ${j.r.personas.length} integrantes y ${j.r.bloques.length} intervenciones.</span>
      <div class="col" style="gap:8px">${j.r.personas.map((p) => `<button class="btn ${p === sug ? '' : 'ghost'} block" data-act="parte-yo" data-p="${esc(p)}">${esc(p)} · ${cuenta(p)} intervenciones</button>`).join('')}</div></section>
      <details class="card" style="padding:4px 16px"><summary style="cursor:pointer;padding:10px 0;font-weight:500">Ver cómo quedó repartido</summary><div class="col" style="gap:10px;padding-bottom:12px">${j.r.bloques.map((b) => `<div class="small" style="line-height:1.5"><b>${esc(b.persona)}${b.titulo ? ' · ' + esc(b.titulo) : ''}</b><br>${esc(b.texto.slice(0, 220))}${b.texto.length > 220 ? '...' : ''}</div>`).join('')}</div></details>
      <button class="btn ghost sm" data-act="parte-reset">Subir otro archivo</button>`;
    return;
  }
  view.innerHTML = `<p class="small muted" style="line-height:1.5;margin:0">Subí el documento con lo que dice cada integrante. La app separa las intervenciones, vos elegís quién sos y se arma una unidad "Mi parte" con tu texto, el pie de quien habla antes, tarjetas para memorizar y el ensayo con cronómetro.</p>
    <label class="drop" style="cursor:pointer">${I.upload}<b id="pa-fname">Elegí el archivo</b><span class="small muted">PDF, Word o texto</span><input type="file" id="pa-file" hidden accept=".pdf,.docx,.txt,.md,application/pdf"></label>
    <button class="btn block" data-act="parte-leer">Separar las partes</button>
    ${!hayIA() ? '<p class="small muted" style="line-height:1.5">Sin clave de Gemini solo puedo leer Word o texto, y cada intervención tiene que empezar con el nombre y dos puntos, por ejemplo "Persona B: ...".</p>' : ''}
    ${j && j.error ? `<div class="card small" style="color:#9A1B1B">${esc(j.error)}</div>` : ''}`;
};

async function leerParte() {
  const file = $('#pa-file')?.files[0];
  if (!file) { toast('Elegí el archivo.'); return; }
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  parteJob = { estado: 'Leyendo el archivo...' }; ROUTES.miparte();
  try {
    let texto = null, part;
    if (ext === 'docx') { await loadScript('./vendor/mammoth.browser.min.js'); texto = (await window.mammoth.extractRawText({ arrayBuffer: await file.arrayBuffer() })).value; }
    else if (ext === 'txt' || ext === 'md') texto = await file.text();
    let r = null;
    if (hayIA()) {
      part = texto != null ? { text: texto } : file.size < 15 * 1024 * 1024 ? { inline_data: { mime_type: file.type || 'application/pdf', data: await G.fileToBase64(file) } } : await G.uploadFile(state.settings, file).then((f) => ({ file_data: { mime_type: f.mimeType, file_uri: f.uri } }));
      parteJob = { estado: 'Separando lo que dice cada integrante...' }; ROUTES.miparte();
      r = await G.generate(state.settings, { json: true, temperature: 0.1, onWait: (sec) => { parteJob.estado = `Límite gratuito: reintento en ${sec} s...`; ROUTES.miparte(); }, parts: [part, { text: PROMPT_PARTE }] });
      r = { personas: r.personas || [], bloques: (r.bloques || []).filter((b) => b && b.persona && b.texto) };
      for (const b of r.bloques) if (!r.personas.includes(b.persona)) r.personas.push(b.persona);
    } else if (texto != null) r = parsearParteLocal(texto);
    else throw new Error('Para leer un PDF hace falta la clave de Gemini (Más, Ajustes). Con un Word o un texto funciona sin clave.');
    if (!r.bloques.length) throw new Error('No encontré intervenciones separadas por integrante en el archivo.');
    parteJob = { r };
  } catch (e) { parteJob = { error: e.message || String(e) }; }
  if (location.hash === '#/miparte') route();
}

const nPal = (x) => (String(x).match(/\S+/g) || []).length;
const ultimas = (x, n) => { const w = String(x).replace(/\[[^\]]*\]/g, '').match(/\S+/g) || []; return (w.length > n ? '...' : '') + w.slice(-n).join(' '); };
const oraciones = (x) => String(x).replace(/\s+/g, ' ').split(/(?<=[.!?])\s+(?=[A-ZÁÉÍÓÚÑ¿¡"“])/).map((o) => o.trim()).filter(Boolean);

async function armarMiParte(persona) {
  const m = materiaActual();
  const { bloques } = parteJob.r;
  const uid = `${m.id}-uP`;
  const mios = bloques.map((b, i) => ({ ...b, i })).filter((b) => b.persona === persona);
  const temas = [];
  const totalPal = mios.reduce((a, b) => a + nPal(b.texto), 0);
  // Los minutos de la exposición son del grupo: tu tiempo es la proporción de palabras que te tocan.
  const palTodos = bloques.reduce((a, b) => a + nPal(b.texto), 0) || 1;
  const min = Math.max(1, Math.round(m.exposicionMin ? m.exposicionMin * totalPal / palTodos : totalPal / 130));
  temas.push({ id: `${uid}-t0`, nombre: 'Mi parte completa', tipo: 'guion', minutos: min,
    bloques: [{ src: 'apuntes', titulo: `Lo que decís vos (${persona})`, md: mios.map((b, k) => `### ${k + 1}. ${b.titulo || 'Intervención ' + (k + 1)} (${Math.max(0.5, Math.round(min * nPal(b.texto) / totalPal * 2) / 2)} min)\n${b.i > 0 ? `*Antes: ${bloques[b.i - 1].persona}, "${ultimas(bloques[b.i - 1].texto, 18)}"*\n\n` : '*Arrancás vos.*\n\n'}${b.texto}`).join('\n\n') }],
    tarjetas: [], quiz: [], oral: [] });
  mios.forEach((b, k) => {
    const prev = b.i > 0 ? bloques[b.i - 1] : null, next = bloques[b.i + 1];
    const os = oraciones(b.texto);
    const tarjetas = [{ f: prev ? `Pie: ${prev.persona} termina con "${ultimas(prev.texto, 14)}" ¿Cómo seguís?` : '¿Cómo arrancás la exposición?', b: os.slice(0, 2).join(' ') }];
    for (let q = 1; q < os.length && tarjetas.length < 10; q++) tarjetas.push({ f: `Intervención ${k + 1}. Después de "${ultimas(os[q - 1], 12)}", ¿qué decís?`, b: os[q] });
    if (next) tarjetas.push({ f: `¿Con qué terminás la intervención ${k + 1} y quién sigue?`, b: `"${ultimas(b.texto, 16)}" y sigue ${next.persona}.` });
    temas.push({ id: `${uid}-t${k + 1}`, nombre: `${k + 1}. ${b.titulo || 'Intervención ' + (k + 1)}`, memo: true,
      pie: prev ? { persona: prev.persona, texto: ultimas(prev.texto, 30) } : null, sigue: next ? next.persona : '',
      bloques: [{ src: 'apuntes', titulo: 'Lo que decís', md: b.texto }, ...(prev ? [{ src: 'apuntes', titulo: `Antes habla ${prev.persona}`, md: `> ${ultimas(prev.texto, 30)}` }] : [])],
      tarjetas, quiz: [], oral: [] });
  });
  temas.push({ id: `${uid}-t${mios.length + 1}`, nombre: 'La exposición completa, con todos', bloques: [{ src: 'apuntes', titulo: 'Orden de la exposición', md: bloques.map((b) => `**${b.persona}${b.persona === persona ? ' (vos)' : ''}${b.titulo ? ' · ' + b.titulo : ''}**\n\n${b.texto}`).join('\n\n') }], tarjetas: [], quiz: [], oral: [] });
  const unidad = { id: uid, num: 'P', nombre: `Mi parte (${persona})`, parte: persona, temas };
  const propias = (await kv.get('materias')) || [];
  const mat = propias.find((x) => x.id === m.id);
  if (!mat) throw new Error('No encontré la materia de la defensa.');
  mat.unidades = mat.unidades.filter((u) => !u.parte);
  const iD = mat.unidades.findIndex((u) => u.num === 'D');
  mat.unidades.splice(iD + 1, 0, unidad);
  mat.t = Date.now();
  await guardarMateria(mat);
  parteJob = null;
  toast('Listo: tu parte quedó como unidad P');
  location.hash = `#/tema/${uid}-t0`;
  // Preguntas del tribunal sobre tu parte, en segundo plano
  if (hayIA()) G.generate(state.settings, { json: true, temperature: 0.4, parts: [{ text: `En una defensa de tesis grupal, a esta persona le toca exponer esto:\n${mios.map((b) => b.texto).join('\n\n')}\nDevolvé SOLO JSON: {"oral": [{"q": "pregunta que el tribunal le haría sobre lo que expuso", "guia": ["punto para responder, sacado de su texto"]}]} con 4 a 6 preguntas. Español rioplatense.` }] })
    .then((r) => { const x = state.extraItems[`${uid}-t0`] = state.extraItems[`${uid}-t0`] || { tarjetas: [], quiz: [], oral: [] }; (r.oral || []).forEach((o, i) => x.oral.push({ q: o.q, guia: o.guia || [], id: `${uid}-t0:trib${i}` })); save('extraItems'); if (location.hash === `#/tema/${uid}-t0`) route(); }).catch(() => {});
}


// ---------- Grabar tu parte de memoria y evaluarla ----------
// Graba (audio o video), mide el tiempo, compara palabra por palabra con el guion y pide a Gemini
// transcripción, pronunciación y expresión.
const grabs = {}; // por intervención: { id, rec, chunks, stream, t0, seg, blob, url, mime, video, estado, res, error, timer }
let grab = null; // la grabación en curso (solo una a la vez)
const audioSesion = (x) => { try { if (navigator.audioSession) navigator.audioSession.type = x; } catch (e) {} };
const normPal = (w) => w.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9ñ%]/g, '');
const palabrasDe = (x) => String(x).replace(/\[[^\]]*\]/g, ' ').replace(/\//g, ' ').match(/\S+/g) || [];
function compararGuion(guion, dicho) {
  const g = palabrasDe(guion), d = palabrasDe(dicho);
  const gn = g.map(normPal), dn = d.map(normPal);
  const n = g.length, m = d.length;
  const L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = gn[i] && gn[i] === dn[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const marcas = []; const extra = []; let i = 0, j = 0;
  while (i < n && j < m) {
    if (gn[i] && gn[i] === dn[j]) { marcas.push([g[i], 'ok']); i++; j++; }
    else if (L[i + 1][j] >= L[i][j + 1]) { marcas.push([g[i], 'falta']); i++; }
    else { if (dn[j]) extra.push(d[j]); marcas.push([d[j], 'extra']); j++; }
  }
  while (i < n) marcas.push([g[i++], 'falta']);
  while (j < m) { if (dn[j]) extra.push(d[j]); marcas.push([d[j++], 'extra']); }
  const total = gn.filter(Boolean).length || 1;
  return { pct: Math.round((L[0][0] / total) * 100), marcas, extra, faltan: marcas.filter((x) => x[1] === 'falta').length };
}
// Agrupa las diferencias seguidas (palabras del guion que faltaron + palabras dichas en su lugar).
function gruposCambio(marcas, previos) {
  const out = []; let cur = null; let k = 0;
  marcas.forEach(([w, tipo], idx) => {
    if (tipo === 'ok') { cur = null; return; }
    if (!cur) { cur = { guion: [], dicho: [], desde: idx }; out.push(cur); }
    (tipo === 'falta' ? cur.guion : cur.dicho).push(w);
  });
  if (previos) { let j = 0; out.forEach((x) => { if (x.guion.length) { const p = previos[j++]; if (p) x.eq = p.eq; } }); }
  return out;
}
function difHTML(c) {
  if (!c.grupos) return c.marcas.map(([w, k]) => k === 'ok' ? esc(w) : k === 'falta' ? `<s class="gr-falta">${esc(w)}</s>` : `<mark class="gr-extra">${esc(w)}</mark>`).join(' ');
  const porInicio = new Map(c.grupos.map((x) => [x.desde, x]));
  const out = []; let saltar = -1;
  c.marcas.forEach(([w, k], idx) => {
    if (idx <= saltar) return;
    if (k === 'ok') { out.push(esc(w)); return; }
    const gr = porInicio.get(idx);
    if (!gr) { out.push(k === 'falta' ? `<s class="gr-falta">${esc(w)}</s>` : `<mark class="gr-extra">${esc(w)}</mark>`); return; }
    saltar = idx + gr.guion.length + gr.dicho.length - 1;
    if (gr.eq) out.push(`<span class="gr-eq">${esc(gr.dicho.join(' '))}</span> <small class="gr-guion">(${esc(gr.guion.join(' '))})</small>`);
    else out.push(`${gr.guion.length ? `<s class="gr-falta">${esc(gr.guion.join(' '))}</s>` : ''}${gr.dicho.length ? ` <mark class="gr-extra">${esc(gr.dicho.join(' '))}</mark>` : ''}`);
  });
  return out.join(' ');
}
const PPM_GRUPO = 145; // ritmo del guion completo: unas 2.900 palabras en 20 minutos
function objetivoSeg(t) { return Math.round((palabrasDe(guionDe(t)).length / PPM_GRUPO) * 60); }
function guionDe(t) { return (t.bloques[0] || {}).md || ''; }
const fmtSeg = (x) => `${Math.floor(x / 60)}:${String(Math.round(x % 60)).padStart(2, '0')}`;

async function aWav16k(blob) {
  const ac = new (window.AudioContext || window.webkitAudioContext)();
  const ab = await blob.arrayBuffer();
  const buf = await new Promise((ok, mal) => { const p = ac.decodeAudioData(ab, ok, mal); if (p && p.then) p.then(ok, mal); });
  const off = new OfflineAudioContext(1, Math.ceil(buf.duration * 16000), 16000);
  const src = off.createBufferSource(); src.buffer = buf; src.connect(off.destination); src.start();
  const r = await off.startRendering(); try { ac.close(); } catch (e) {}
  const f = r.getChannelData(0); const pcm = new Int16Array(f.length);
  for (let k = 0; k < f.length; k++) pcm[k] = Math.max(-1, Math.min(1, f[k])) * 0x7fff;
  return G.makeWav([new Uint8Array(pcm.buffer)], 16000);
}

async function grabarInicio(id, video, sinPie = false, reinicios = 0) {
  if (grab && ['grabando', 'pie', 'preparando'].includes(grab.estado)) grabarFin();
  const t = TEMAS.get(id)?.tema;
  if (grabs[id]?.url) URL.revokeObjectURL(grabs[id].url);
  const g = grab = grabs[id] = { id, chunks: [], seg: 0, video, estado: 'preparando', t0: Date.now(), reinicios, examen: sessionStorage.getItem('gr-examen') === '1' };
  // El pie se lee primero, dentro del toque, porque iOS solo deja hablar si sale directo de un toque.
  if (!sinPie && t?.pie && sessionStorage.getItem('gr-pie') !== '0' && window.speechSynthesis) {
    audioSesion('playback');
    const u = new SpeechSynthesisUtterance(t.pie.texto.replace(/^\.\.\./, ''));
    u.lang = 'es-AR'; u.rate = 1; u.volume = 1;
    const vs = speechSynthesis.getVoices();
    const v = vs.find((x) => /^es[-_]AR/i.test(x.lang)) || vs.find((x) => /^es/i.test(x.lang));
    if (v) u.voice = v;
    if (speechSynthesis.speaking || speechSynthesis.pending) speechSynthesis.cancel();
    speechSynthesis.speak(u);
    g.estado = 'pie'; route();
    await new Promise((ok) => { u.onend = ok; u.onerror = ok; setTimeout(ok, (t.pie.texto.split(' ').length / 2.3 + 3) * 1000); });
    if (grab !== g) return; // canceló mientras sonaba el pie
    await new Promise((ok) => setTimeout(ok, 250));
  }
  try {
    audioSesion('play-and-record');
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true }, video: video ? { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } } : false });
    if (grab !== g) { stream.getTracks().forEach((x) => x.stop()); audioSesion('auto'); return; }
    const tipos = video ? ['video/mp4', 'video/webm;codecs=vp8,opus', 'video/webm'] : ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm'];
    const mime = tipos.find((x) => window.MediaRecorder && MediaRecorder.isTypeSupported(x)) || '';
    const rec = new MediaRecorder(stream, { ...(mime ? { mimeType: mime } : {}), ...(video ? { videoBitsPerSecond: 600000 } : {}), audioBitsPerSecond: 64000 });
    Object.assign(g, { rec, stream, mime: rec.mimeType || mime });
    rec.ondataavailable = (e) => e.data.size && g.chunks.push(e.data);
    rec.onstop = () => {
      g.stream.getTracks().forEach((x) => x.stop());
      if (g.descartar) { clearInterval(g.timer); try { g.sr?.stop(); } catch (e) {} return; }
      audioSesion('auto');
      g.blob = new Blob(g.chunks, { type: g.mime || (video ? 'video/mp4' : 'audio/mp4') });
      g.url = URL.createObjectURL(g.blob);
      g.estado = 'listo'; clearInterval(g.timer);
      // Se guarda enseguida: si el iPhone cierra la app en segundo plano, la grabación no se pierde.
      g.f = Date.now();
      kv.set(`ens:${id}:${g.f}`, { f: g.f, id, seg: g.seg, video: g.video, mime: g.mime, blob: g.blob, res: null, pendiente: true, reinicios: g.reinicios || 0, examen: !!g.examen }).catch(() => {});
      { const h = state.settings.ensayosVoz || {}; (h[id] = h[id] || []).push({ f: g.f, seg: Math.round(g.seg), pct: null, guardado: true, pendiente: true }); h[id] = h[id].slice(-10); state.settings.ensayosVoz = h; save('settings'); }
      if (grab === g) grab = null;
      const cerrar = () => {
        if (g.vivo && g.vivo.trim().split(/\s+/).length >= 3) g.rapida = compararGuion(guionDe(t), g.vivo);
        if (hayIA() && sessionStorage.getItem('gr-auto') === '1') evaluarGrabacion(t, g); else if (location.hash === `#/grabar/${id}`) route();
      };
      if (g.sr) { try { g.sr.onend = null; g.sr.stop(); } catch (e) {} setTimeout(cerrar, 600); } else cerrar();
    };
    g.estado = 'grabando'; g.t0 = Date.now(); rec.start(1000);
    // Reconocimiento de voz del teléfono en vivo, para una comparación instantánea (si el navegador lo permite)
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    // En iPhone y iPad el reconocimiento compite con la grabación por el micrófono: ahí no se usa.
    const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    if (SR && !ios) {
      try {
        g.vivo = ''; const sr = new SR(); g.sr = sr;
        sr.lang = 'es-AR'; sr.continuous = true; sr.interimResults = false;
        sr.onresult = (e) => { for (let k = e.resultIndex; k < e.results.length; k++) if (e.results[k].isFinal) g.vivo += ' ' + e.results[k][0].transcript; };
        sr.onend = () => { if (g.estado === 'grabando') { try { sr.start(); } catch (e) {} } };
        sr.onerror = () => {};
        sr.start();
      } catch (e) { g.sr = null; }
    }
    g.timer = setInterval(() => { if (g.estado2 === 'pausa') return; g.seg = (Date.now() - g.t0) / 1000; const o = $('#gr-reloj'); if (o) o.textContent = fmtSeg(g.seg); }, 250);
    route();
    if (video) { const vv = $('#gr-vivo'); if (vv) { vv.srcObject = stream; vv.play().catch(() => {}); } }
  } catch (e) {
    audioSesion('auto'); if (grab === g) grab = null; delete grabs[id];
    if (location.hash === `#/grabar/${id}`) route();
    toast(e.name === 'NotAllowedError' ? 'Permití el micrófono (y la cámara) para grabar.' : 'No pude empezar a grabar: ' + e.message);
  }
}
// Reiniciar en la práctica: descarta lo grabado y vuelve a empezar sin repetir el pie.
function grabarReiniciar() {
  const g = grab; if (!g || g.estado !== 'grabando') return;
  g.descartar = true; clearInterval(g.timer);
  try { g.rec.stop(); } catch (e) {}
  grab = null; delete grabs[g.id];
  audioSesion('auto');
  sessionStorage.setItem('gr-reinicios-' + g.id, String((g.reinicios || 0) + 1));
  route(); toast('Descartado. Cuando quieras, empezá de nuevo.');
}
function grabarFin() {
  if (!grab) return;
  if (grab.rec && grab.rec.state !== 'inactive') { if (grab.rec.state === 'paused') grab.t0 += Date.now() - grab.pausaDesde; grab.seg = (Date.now() - grab.t0) / 1000; grab.rec.stop(); return; }
  if (grab.estado === 'pie' || grab.estado === 'preparando') {
    try { speechSynthesis.cancel(); } catch (e) {}
    if (grab.stream) grab.stream.getTracks().forEach((x) => x.stop());
    audioSesion('auto'); delete grabs[grab.id]; grab = null;
    if (location.hash.startsWith('#/grabar/')) route();
  }
}

// Modelos livianos para transcribir rápido (si no existen, se usa el modelo normal).
function modelosLivianos() {
  const m = state.settings.geminiModel || '';
  return [/-flash$/.test(m) ? m + '-lite' : '', 'gemini-2.5-flash-lite'].filter(Boolean);
}
// Dos pedidos en paralelo: uno corto que solo transcribe (para el porcentaje, llega primero)
// y otro con la devolución de pronunciación, expresión y ejercicios.
async function evaluarGrabacion(t, g) {
  if (!hayIA()) { g.error = 'Para evaluar hace falta la clave de Gemini (Más, Ajustes). El tiempo ya lo tenés.'; if (location.hash === `#/grabar/${t.id}`) route(); return; }
  g.estado = 'evaluando'; g.error = ''; g.res = null; g.f = g.f || Date.now(); if (location.hash === `#/grabar/${t.id}`) route();
  const aca = () => location.hash === `#/grabar/${t.id}` && grabs[t.id] === g;
  const nom = t.nombre.replace(/^\d+\.\s*/, '');
  const onWait = (sec) => { const o = $('#gr-est'); if (o) o.textContent = `Límite gratuito: sigo en ${sec} s...`; };
  try {
    let part;
    if (g.video) {
      const mime = (g.mime || 'video/mp4').split(';')[0];
      part = g.blob.size < 15 * 1024 * 1024 ? { inline_data: { mime_type: mime, data: await G.fileToBase64(g.blob) } }
        : await G.uploadFile(state.settings, new File([g.blob], 'ensayo.' + (mime.includes('webm') ? 'webm' : 'mp4'), { type: mime })).then((f) => ({ file_data: { mime_type: f.mimeType, file_uri: f.uri } }));
    } else {
      const wav = await aWav16k(g.blob);
      part = { inline_data: { mime_type: 'audio/wav', data: await G.fileToBase64(wav) } };
    }
    const guion = guionDe(t);
    const pTrans = G.generate(state.settings, { json: true, rapido: true, temperature: 0, onWait, modelos: modelosLivianos(), parts: [part, { text: `Transcribí EXACTAMENTE lo que se dice en esta grabación en español rioplatense, palabra por palabra, incluidas muletillas, repeticiones y errores. Es un ensayo de este guion, que sirve solo para escribir igual los números y normas (por ejemplo 1330/2004); no corrijas hacia el guion:
"""${guion}"""
Devolvé SOLO JSON: {"transcripcion": "..."}` }] })
      .then(async (r) => {
        const cmp = compararGuion(guion, r.transcripcion || '');
        g.res = { ...(g.res || {}), transcripcion: r.transcripcion || '', cmp };
        if (g.estado === 'evaluando') g.estado = 'parcial';
        if (aca()) route();
        // ¿Los cambios de palabras mantienen el sentido? Pedido corto, solo texto.
        const grupos = gruposCambio(cmp.marcas).filter((x) => x.guion.length);
        if (grupos.length) {
          try {
            const q = await G.generate(state.settings, { json: true, rapido: true, temperature: 0, modelos: modelosLivianos(), parts: [{ text: `En un ensayo de defensa oral de tesis, la persona dijo algunas frases con otras palabras que las del guion. Para cada cambio, decidí si mantiene el sentido (equivalente: true) o si cambia, omite o altera algo importante: un dato, un número, una norma, un concepto técnico o la idea (equivalente: false). Cambios de orden, sinónimos y conectores distintos son equivalentes.
${grupos.map((x, k) => `${k}. Guion: "${x.guion.join(' ')}" | Dijo: "${x.dicho.join(' ') || '(nada)'}"`).join('\n')}
Devolvé SOLO JSON: {"cambios": [{"i": número, "equivalente": true o false}]}` }] });
            (q.cambios || []).forEach((c) => { if (grupos[c.i]) grupos[c.i].eq = !!c.equivalente; });
            cmp.grupos = gruposCambio(cmp.marcas, grupos);
            const okSentido = cmp.marcas.filter((m) => m[1] === 'ok').length + grupos.filter((x) => x.eq).reduce((a, x) => a + x.guion.length, 0);
            cmp.pctSentido = Math.min(100, Math.round((okSentido / Math.max(1, palabrasDe(guion).length)) * 100));
          } catch (e) {}
        }
        const h = state.settings.ensayosVoz || {}; h[t.id] = h[t.id] || [];
        let e = h[t.id].find((x) => x.f === g.f);
        if (!e) { e = { f: g.f, seg: Math.round(g.seg), guardado: true }; h[t.id].push(e); h[t.id] = h[t.id].slice(-10); }
        e.pct = cmp.pct; e.pendiente = false; if (cmp.pctSentido != null) e.sentido = cmp.pctSentido;
        state.settings.ensayosVoz = h; save('settings');
        if (aca()) route();
      });
    const pDev = G.generate(state.settings, { json: true, rapido: true, temperature: 0.3, onWait, parts: [part, { text: `Es un ensayo de una defensa oral de tesis en español rioplatense. La persona dice de memoria este fragmento de su guion:
"""${guion}"""
${g.examen ? 'Fue un ensayo en modo examen, sin poder reiniciar: evaluá también si cuando se trabó u olvidó algo pudo retomar con naturalidad, sin cortar ni volver a empezar. ' : ''}Evaluá la pronunciación y la claridad (palabras o siglas que se entienden mal, como CTIT o números de normas; si se come finales; si habla muy rápido o muy bajo) y la expresión oral (entonación, pausas, seguridad, muletillas, ritmo).${g.video ? ' Como hay video, evaluá también mirada, gestos, postura y expresión de la cara.' : ''}
Sé concreto y breve, sin exagerar elogios. Devolvé SOLO JSON:
{"claridad": "buena|aceptable|mejorable", "pronunciacion": "dos oraciones", "palabras_dificiles": ["..."], "muletillas": ["..."], "expresion": "dos oraciones"${g.video ? ', "cuerpo": "dos oraciones"' : ''}, "consejo": "el cambio más importante, en una oración"${g.examen ? ', "recuperacion": "una o dos oraciones sobre cómo manejó los errores sin reiniciar"' : ''}, "ejercicios": [{"titulo": "nombre corto", "como": "cómo hacerlo, en dos oraciones, apuntado a lo que falló en esta grabación"}]}
De 2 a 3 ejercicios.` }] })
      .then((r) => { g.res = { ...(g.res || {}), ...r, transcripcion: g.res?.transcripcion ?? r.transcripcion, cmp: g.res?.cmp }; });
    const [a, b] = await Promise.allSettled([pTrans, pDev]);
    if (a.status === 'rejected' && b.status === 'rejected') throw a.reason;
    if (a.status === 'rejected') g.error = 'No se pudo transcribir para el porcentaje: ' + (a.reason?.message || '');
    if (b.status === 'rejected') g.error = 'No llegó la devolución de pronunciación y expresión: ' + (b.reason?.message || '');
    g.estado = 'evaluado';
    await guardarIntento(t, g);
  } catch (e) { g.estado = 'listo'; g.error = e.message || String(e); }
  if (aca()) route();
  else { toast(g.estado === 'evaluado' ? `Lista la evaluación de "${nom}": está en Tus últimos intentos` : `No se pudo evaluar "${nom}"`); if (location.hash === `#/grabar/${t.id}` && !grab) route(); }
}

// Ejercicios: los de la IA según la grabación, más los fijos según los números.
function ejerciciosHTML(t, g, r) {
  const c = r.cmp, obj = objetivoSeg(t), out = [];
  if (c.pct < 85) {
    const faltas = []; let cur = [];
    c.marcas.forEach(([w, k]) => { if (k === 'falta') cur.push(w); else if (cur.length) { faltas.push(cur.join(' ')); cur = []; } });
    if (cur.length) faltas.push(cur.join(' '));
    const top3 = faltas.sort((a, b) => b.length - a.length).slice(0, 3);
    out.push({ titulo: 'Memorizar por niveles lo que se te escapó', como: `Abrí Memorizar, leé dos veces en voz alta y subí de nivel hasta "todo tapado". Prestá atención a: ${top3.map((x) => { const w = x.split(' '); return `"${w.slice(0, 8).join(' ')}${w.length > 8 ? '...' : ''}"`; }).join(', ')}.`, link: `#/memo/${t.id}`, btn: 'Ir a Memorizar' });
  }
  if (g.seg > obj * 1.15) out.push({ titulo: 'Ajustar el tiempo', como: `Te llevó ${fmtSeg(g.seg)} y el objetivo es ${fmtSeg(obj)}. Leé el texto en voz alta con el cronómetro hasta que te salga en ${fmtSeg(obj)} sin apurar las cifras ni las normas, y volvé a grabar.` });
  else if (g.seg < obj * 0.85) out.push({ titulo: 'Bajar la velocidad', como: `Terminaste en ${fmtSeg(g.seg)} y el objetivo es ${fmtSeg(obj)}. Repetilo haciendo una pausa de un segundo al final de cada oración y después de cada número o norma.` });
  if ((t.tarjetas || []).length) out.push({ titulo: 'Tarjetas oración por oración', como: 'Con cada tarjeta, decí en voz alta la oración que sigue antes de darla vuelta. Sirve para encadenar las frases sin trabarte.', link: `#/repaso/tema/${t.id}`, btn: 'Ir a las tarjetas' });
  const ia = (r.ejercicios || []).filter((x) => x && x.titulo);
  if (!ia.length && !out.length) return '';
  return `<section class="card col" style="gap:10px"><b>Ejercicios para mejorar</b>
    ${[...ia, ...out].map((x) => `<div class="col" style="gap:4px"><span style="font-weight:600">${esc(x.titulo)}</span><span class="small" style="line-height:1.5">${esc(x.como || '')}</span>${x.link ? `<a class="btn ghost sm" href="${x.link}" style="align-self:flex-start">${x.btn}</a>` : ''}</div>`).join('')}</section>`;
}

function resultadoHTML(t, g, obj) {
  let html = '';
    const dif = g.seg - obj; const ppm = g.res ? Math.round(palabrasDe(g.res.transcripcion || '').length / Math.max(1, g.seg) * 60) : 0;
    const tiempo = Math.abs(dif) <= Math.max(5, obj * 0.15) ? ['ok', 'Bien de tiempo'] : dif > 0 ? ['warn', `Te pasaste ${Math.round(dif)} s`] : ['warn', `Te sobraron ${Math.round(-dif)} s`];
    html += `<section class="card col" style="gap:8px"><div class="row" style="gap:8px;flex-wrap:wrap"><b style="font-size:20px">${fmtSeg(g.seg)}</b><span class="chip ${tiempo[0]}">${tiempo[1]}</span></div>
      <span class="small muted">Objetivo ${fmtSeg(obj)}.${ppm ? ` Tu ritmo: ${ppm} palabras por minuto (el guion del grupo va a ${PPM_GRUPO}).` : ''}</span>
      ${!g.url ? (g.rapida ? '<span class="small muted">Práctica rápida: sin audio guardado.</span>' : '') : g.video ? `<video src="${g.url}" controls playsinline style="width:100%;border-radius:12px;background:#000"></video>` : `<audio src="${g.url}" controls style="width:100%"></audio>`}</section>
    ${g.rapida && g.res ? pausasHTML(g.res, g.seg) : ''}`;
    if (!g.res?.cmp && g.rapida) {
      const c = g.rapida;
      html += `<section class="card col" style="gap:8px"><div class="row" style="gap:8px"><b style="font-size:20px">${c.pct}%</b><span class="small muted">comparación rápida con el reconocimiento de voz del teléfono</span></div>
        <div class="gr-dif" style="line-height:1.75;font-size:15px">${c.marcas.map(([w, k]) => k === 'ok' ? esc(w) : k === 'falta' ? `<s class="gr-falta">${esc(w)}</s>` : `<mark class="gr-extra">${esc(w)}</mark>`).join(' ')}</div></section>`;
    }
    if (g.estado === 'evaluando' || g.estado === 'parcial') html += `<div class="card row small"><span class="spinner"></span><span id="gr-est">${g.estado === 'evaluando' ? 'Transcribiendo tu grabación...' : 'Ya está el porcentaje. Falta la devolución de pronunciación y expresión...'}</span></div>`;
    if (g.res?.cmp || (g.estado === 'evaluado' && g.res)) {
      const r = g.res, c = r.cmp || compararGuion(guionDe(t), '');
      html += `${r.cmp ? `<section class="card col" style="gap:8px"><div class="row" style="gap:8px"><b style="font-size:20px">${c.pct}%</b><span class="small muted">del guion dicho tal cual · ${c.faltan} palabras faltaron o cambiaron${c.extra.length ? ` · ${c.extra.length} agregadas` : ''}</span></div>
        ${c.pctSentido != null ? `<span class="small" style="color:var(--ok);font-weight:600">${c.pctSentido}% contando los cambios de palabras que mantienen el sentido</span>` : g.estado !== 'evaluado' ? '<span class="small muted">Revisando si tus cambios de palabras mantienen el sentido...</span>' : ''}
        <div class="small muted">Verde: lo dijiste con otras palabras y el sentido se mantiene (entre paréntesis, el guion). Tachado: faltó o cambió algo importante. Amarillo: lo que agregaste.</div>
        <div class="gr-dif" style="line-height:1.75;font-size:15px">${difHTML(c)}</div></section>` : ''}
        ${g.reinicios ? `<section class="card col" style="gap:6px"><b>Reiniciaste ${g.reinicios} ${g.reinicios === 1 ? 'vez' : 'veces'}</b><span class="small" style="line-height:1.5">En la defensa no vas a poder cortar. Probá el modo examen: si te trabás, seguís.</span></section>` : ''}
        ${r.recuperacion ? `<section class="card col" style="gap:6px"><b>Cómo te recuperaste de los errores</b><span style="line-height:1.5">${esc(r.recuperacion)}</span></section>` : ''}
        ${r.pronunciacion ? `<section class="card col" style="gap:6px"><b>Pronunciación y claridad: ${esc(r.claridad || '')}</b><span style="line-height:1.5">${esc(r.pronunciacion || '')}</span>${(r.palabras_dificiles || []).length ? `<span class="small muted">Se entienden menos: ${r.palabras_dificiles.map(esc).join(', ')}</span>` : ''}</section>
` : ''}
        ${r.expresion ? `<section class="card col" style="gap:6px"><b>Expresión</b><span style="line-height:1.5">${esc(r.expresion || '')}</span>${(r.muletillas || []).length ? `<span class="small muted">Muletillas: ${r.muletillas.map(esc).join(', ')}</span>` : ''}</section>` : ''}
        ${r.cuerpo ? `<section class="card col" style="gap:6px"><b>Postura y gestos</b><span style="line-height:1.5">${esc(r.cuerpo)}</span></section>` : ''}
        ${r.consejo ? `<section class="card col" style="gap:6px;border-color:var(--accent)"><b>Para el próximo intento</b><span style="line-height:1.5">${esc(r.consejo)}</span></section>` : ''}
        ${g.estado === 'evaluado' && r.cmp ? ejerciciosHTML(t, g, r) : ''}
        ${g.rapida && g.estado === 'evaluado' ? `<span class="small muted" style="line-height:1.5">El porcentaje compara lo que entendió el teléfono con tu guion: si el reconocimiento entendió mal una palabra, cuenta como error, y eso también te avisa dónde pronunciar más claro.</span>` : ''}
        <details class="card" style="padding:4px 16px"><summary style="cursor:pointer;padding:10px 0;font-weight:500">Lo que entendió que dijiste</summary><p class="small" style="line-height:1.6">${esc(r.transcripcion || '')}</p></details>`;
    } else if (g.estado === 'listo') html += `<button class="btn block" data-act="gr-eval">${I.sparkle} Evaluar esta grabación</button><span class="small muted">Si no te convenció, tocá "Grabar de nuevo" y no se manda nada.</span>`;
    if (g.error) html += `<div class="card small" style="color:#9A1B1B">${esc(g.error)}</div>`;
  return html;
}

// Ver un intento guardado: la grabación y toda la corrección.
ROUTES.intento = async (id, f) => {
  const ref = TEMAS.get(id);
  top = { kicker: 'Intento guardado', title: ref ? ref.tema.nombre.replace(/^\d+\.\s*/, '') : 'Intento', back: `#/grabar/${id}` };
  const x = await kv.get(`ens:${id}:${f}`);
  if (!ref || !x) { view.innerHTML = '<div class="empty">No encontré ese intento. Solo se guardan los evaluados desde la versión 0.8.8, en este dispositivo.</div>'; return; }
  if (!x.res) {
    const url = x.blob ? URL.createObjectURL(x.blob) : '';
    view.innerHTML = `<section class="card col" style="gap:8px"><b>${fmtSeg(x.seg)} · sin evaluar</b>${url ? (x.video ? `<video src="${url}" controls playsinline style="width:100%;border-radius:12px;background:#000"></video>` : `<audio src="${url}" controls style="width:100%"></audio>`) : ''}</section>
      <button class="btn block" data-act="int-eval" data-id="${id}" data-f="${f}">${I.sparkle} Evaluar esta grabación</button>
      <button class="btn ghost sm" data-act="int-borrar" data-k="ens:${id}:${f}" data-id="${id}" data-f="${f}">Borrar</button>`;
    cleanup = () => { if (url) URL.revokeObjectURL(url); };
    return;
  }
  const g = { ...x, estado: 'evaluado', url: x.blob ? URL.createObjectURL(x.blob) : '', rapida: !!x.rapida };
  view.innerHTML = `<span class="small muted">${new Date(x.f).toLocaleString('es-AR', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>${resultadoHTML(ref.tema, g, objetivoSeg(ref.tema))}
    <div class="btnrow"><a class="btn sm" href="#/grabar/${id}">Grabar de nuevo</a><button class="btn ghost sm" data-act="int-borrar" data-k="ens:${id}:${f}" data-id="${id}" data-f="${f}">Borrar este intento</button></div>`;
  cleanup = () => { if (g.url) URL.revokeObjectURL(g.url); };
};
async function guardarIntento(t, g) {
  try {
    await kv.set(`ens:${t.id}:${g.f}`, { f: g.f, id: t.id, seg: g.seg, video: g.video, mime: g.mime, blob: g.blob, res: g.res, pendiente: false, reinicios: g.reinicios || 0, examen: !!g.examen });
    const h = state.settings.ensayosVoz || {}; const e = (h[t.id] || []).find((x) => x.f === g.f); if (e) { e.guardado = true; save('settings'); }
    // Se guardan los últimos 10 intentos de cada intervención
    const ks = (await kv.keys()).filter((k) => String(k).startsWith(`ens:${t.id}:`)).sort();
    for (const k of ks.slice(0, Math.max(0, ks.length - 10))) await kv.del(k);
  } catch (e) { console.warn('guardar intento', e); }
}

ROUTES.grabar = (id) => {
  const ref = TEMAS.get(id);
  if (!ref) { view.innerHTML = '<div class="empty">No encontré esa parte.</div>'; return; }
  const t = ref.tema;
  const lista = ref.unidad.temas.filter((x) => x.memo && !/dimensi/i.test(x.nombre));
  const k = lista.indexOf(t);
  top = { kicker: `Grabar de memoria · ${k + 1} de ${lista.length}`, title: t.nombre.replace(/^\d+\.\s*/, ''), back: `#/tema/${id}` };
  const obj = objetivoSeg(t);
  const g = grabs[id] || null;
  const otra = grab && grab.id !== id ? grab : null;
  const evaluando = Object.values(grabs).filter((x) => x.estado === 'evaluando' && x.id !== id).length;
  const hist = ((state.settings.ensayosVoz || {})[id] || []).slice(-5);
  const camOn = sessionStorage.getItem('gr-cam') === '1';
  let html = `${t.pie ? `<section class="card col" style="gap:4px;background:var(--bg)"><span class="small muted">Antes habla ${esc(t.pie.persona)}</span><span style="line-height:1.5;font-style:italic">"${esc(t.pie.texto)}"</span></section>` : ''}
    ${evaluando ? `<span class="small" style="color:var(--accent)">Evaluando ${evaluando === 1 ? 'otra intervención' : evaluando + ' intervenciones'} en segundo plano. Podés seguir grabando.</span>` : ''}
    <span class="small muted">Objetivo: unos ${fmtSeg(obj)}, al ritmo del guion del grupo (${PPM_GRUPO} palabras por minuto). Decilo de memoria, sin mirar el texto.</span>`;
  if (rapida && rapida.id === id) {
    const r = rapida;
    html += r.estado === 'cuenta' ? `<div class="col" style="align-items:center;gap:10px;padding:18px 0"><span class="small muted">Leé el pie y arrancá cuando llegue a cero</span><span id="rp-cuenta" style="font:600 56px/1 'Space Grotesk',sans-serif">${r.cuenta}</span><button class="btn ghost sm" data-act="rp-cancel">Cancelar</button></div>`
      : `<div class="col" style="align-items:center;gap:12px;padding:18px 0"><span class="small" style="color:var(--accent);font-weight:600">Práctica rápida: te escucha el teléfono</span><span id="gr-reloj" style="font:600 44px/1 'Space Grotesk',sans-serif">0:00</span>
        <span id="rp-vivo" class="small muted" style="min-height:2.6em;text-align:center;line-height:1.3"></span>
        <button class="btn block" data-act="rp-stop" style="background:#9A1B1B">Terminar</button><button class="btn ghost sm" data-act="rp-cancel">Descartar</button></div>`;
  } else if (g && (g.estado === 'pie' || g.estado === 'preparando')) {
    html += `<div class="col" style="align-items:center;gap:12px;padding:18px 0"><span class="spinner"></span><b>${g.estado === 'pie' ? `Escuchá el pie de ${esc(t.pie.persona)}...` : 'Preparando el micrófono...'}</b><span class="small muted">Cuando termina, empieza a grabar solo.</span><button class="btn ghost sm" data-act="gr-stop">Cancelar</button></div>`;
  } else if (!g || g.estado === 'grabando') {
    const rec = g && g.estado === 'grabando';
    html += `${rec && g.video ? '<video id="gr-vivo" muted playsinline style="width:100%;border-radius:12px;background:#000;transform:scaleX(-1)"></video>' : ''}
      <div class="col" style="align-items:center;gap:12px;padding:18px 0"><span id="gr-reloj" style="font:600 44px/1 'Space Grotesk',sans-serif">${fmtSeg(rec ? g.seg : 0)}</span>
      ${!rec && !otra && (window.SpeechRecognition || window.webkitSpeechRecognition) ? `<button class="btn block" data-act="rp-start" style="background:var(--ok)">Práctica rápida: resultado al instante</button><span class="small muted" style="text-align:center;line-height:1.4">Te escucha el reconocimiento de voz del teléfono: tiempo, pausas y palabras sin esperar a Gemini. No guarda el audio.</span>` : ''}
      ${rec ? `${g.estado2 === 'pausa' ? '<b style="color:var(--warn)">En pausa</b>' : ''}<button class="btn block" data-act="gr-stop" style="background:#9A1B1B">Terminar</button>${g.examen ? '' : `<button class="btn ghost sm" data-act="gr-pausa">${g.estado2 === 'pausa' ? 'Seguir grabando' : 'Pausar'}</button>`}${g.examen ? '<span class="small muted" style="text-align:center;line-height:1.5">Modo examen: si te trabás, seguí. Respirá, retomá desde la última idea que recuerdes o decilo con tus palabras.</span>' : `<button class="btn ghost sm" data-act="gr-reini">Me equivoqué: reiniciar</button>${g.reinicios ? `<span class="small muted">Reinicios en este intento: ${g.reinicios}</span>` : ''}`}` : otra ? `<span class="small muted">Hay otra grabación en curso.</span><a class="btn block" href="#/grabar/${otra.id}">Volver a esa grabación</a>` : `<button class="btn block" data-act="gr-start">${I.mic} Empezar a grabar</button>
      ${t.pie ? `<label class="check" style="border:none;padding:0"><input type="checkbox" data-act="gr-pie" ${sessionStorage.getItem('gr-pie') !== '0' ? 'checked' : ''}><span>Escuchar el pie de ${esc(t.pie.persona)} antes de empezar</span></label>` : ''}
      <label class="check" style="border:none;padding:0"><input type="checkbox" data-act="gr-auto" ${sessionStorage.getItem('gr-auto') === '1' ? 'checked' : ''}><span>Evaluar automáticamente al terminar</span></label>
      <label class="check" style="border:none;padding:0"><input type="checkbox" data-act="gr-examen" ${sessionStorage.getItem('gr-examen') === '1' ? 'checked' : ''}><span>Modo examen: sin reiniciar, como en la defensa</span></label>
      <label class="check" style="border:none;padding:0"><input type="checkbox" data-act="gr-cam" ${camOn ? 'checked' : ''}><span>Con cámara, para evaluar postura y gestos</span></label>`}</div>`;
  } else {
    html += resultadoHTML(t, g, obj);
    html += `<div class="btnrow"><button class="btn ghost sm" data-act="gr-otra">Grabar de nuevo</button>${k < lista.length - 1 ? `<a class="btn sm" href="#/grabar/${lista[k + 1].id}">Siguiente intervención</a>` : ''}</div>`;
  }
  if (hist.length) html += `<section class="card col" style="gap:4px"><span class="small muted">Tus últimos intentos</span>${hist.slice().reverse().map((h) => { const txt = `${new Date(h.f).toLocaleString('es-AR', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' })} · ${fmtSeg(h.seg)} · ${h.pct == null ? 'sin evaluar' : h.pct + '% exacto'}${h.sentido != null ? ` · ${h.sentido}% con el sentido` : ''}${h.rapida ? ' · rápida' : ''}`; return h.guardado ? `<a class="small" href="#/intento/${id}/${h.f}" style="color:var(--accent);font-weight:500;padding:4px 0">${txt} · ${h.pct == null ? 'Escuchar y evaluar' : 'Ver corrección'}</a>` : `<span class="small" style="padding:4px 0">${txt}</span>`; }).join('')}</section>`;
  html += `<div class="btnrow">${k > 0 ? `<a class="btn ghost sm" href="#/grabar/${lista[k - 1].id}">Anterior</a>` : ''}<a class="btn ghost sm" href="#/memo/${id}">Repasar el texto</a></div>
    <p class="small muted" style="line-height:1.5">El porcentaje sale de comparar lo que transcribe Gemini con tu guion, así que si entiende mal una palabra cuenta como error. La pronunciación y la expresión son una opinión de la IA: tomalas como guía.</p>`;
  view.innerHTML = html;
  if (g && g.estado === 'grabando' && g.video) { const v = $('#gr-vivo'); if (v) { v.srcObject = g.stream; v.play().catch(() => {}); } }
};


// ---------- Práctica rápida: reconocimiento de voz del teléfono, sin Gemini ----------
// Mide tiempo, pausas, ritmo y palabras al instante. No graba audio.
let rapida = null; // { id, sr, t0, finales, interino, eventos[], estado, fin, cuenta, cortes }
const MULETILLAS = ['eh', 'em', 'este', 'bueno', 'osea', 'digamos', 'nada', 'tipo'];
function rapidaIniciar(id) {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) { toast('Este navegador no tiene reconocimiento de voz. Usá "Grabar de memoria".'); return; }
  const t = TEMAS.get(id)?.tema;
  const r = rapida = { id, finales: [], interino: '', eventos: [], estado: 'cuenta', cuenta: t?.pie ? 3 : 0, cortes: 0 };
  const nuevo = () => {
    const sr = new SR(); r.sr = sr;
    sr.lang = 'es-AR'; sr.continuous = true; sr.interimResults = true;
    sr.onresult = (e) => {
      if (r.estado !== 'hablando' && r.estado !== 'cerrando') return;
      if (r.estado === 'hablando') r.eventos.push(Date.now());
      let inter = '';
      for (let k = e.resultIndex; k < e.results.length; k++) {
        if (e.results[k].isFinal) r.finales.push(e.results[k][0].transcript);
        else inter += e.results[k][0].transcript;
      }
      r.interino = inter;
      const o = $('#rp-vivo'); if (o) o.textContent = (r.finales.join(' ') + ' ' + inter).split(/\s+/).slice(-14).join(' ');
    };
    sr.onerror = (e) => { if (e.error === 'not-allowed') { toast('Permití el micrófono y el reconocimiento de voz (en iPhone: Siri y Dictado activados).'); rapidaCancelar(); } };
    sr.onend = () => {
      if (rapida !== r || r.estado !== 'hablando') return;
      if (r.interino) { r.finales.push(r.interino); r.interino = ''; }
      r.cortes++;
      try { nuevo(); r.sr.start(); } catch (e) { r.cortadoA = (Date.now() - (r.t0 || Date.now())) / 1000; }
    };
  };
  nuevo();
  try { r.sr.start(); } catch (e) { toast('No pude usar el reconocimiento de voz: ' + e.message); rapida = null; return; }
  const arrancar = () => { if (rapida !== r) return; r.finales = []; r.interino = ''; r.eventos = []; r.estado = 'hablando'; r.t0 = Date.now(); route();
    r.timer = setInterval(() => { const o = $('#gr-reloj'); if (o) o.textContent = fmtSeg((Date.now() - r.t0) / 1000); }, 250); };
  if (r.cuenta) {
    route();
    const tick = setInterval(() => { if (rapida !== r) return clearInterval(tick); r.cuenta--; if (r.cuenta <= 0) { clearInterval(tick); arrancar(); } else { const o = $('#rp-cuenta'); if (o) o.textContent = r.cuenta; } }, 1000);
  } else arrancar();
}
function rapidaCancelar() { if (!rapida) return; const r = rapida; r.estado = 'fin'; clearInterval(r.timer); try { r.sr.abort(); } catch (e) {} rapida = null; route(); }
function rapidaTerminar() {
  const r = rapida; if (!r || r.estado !== 'hablando') return;
  r.estado = 'cerrando'; clearInterval(r.timer);
  const seg = (Date.now() - r.t0) / 1000;
  try { r.sr.stop(); } catch (e) {}
  setTimeout(() => {
    r.estado = 'fin';
    const ref = TEMAS.get(r.id); if (!ref) return;
    const t = ref.tema;
    const texto = [...r.finales, r.interino].join(' ').replace(/\s+/g, ' ').trim();
    const cmp = compararGuion(guionDe(t), texto);
    // Pausas: huecos de más de 1,5 s sin novedades del reconocimiento
    const ev = [r.t0, ...r.eventos];
    const pausas = [];
    for (let k = 1; k < ev.length; k++) { const gap = (ev[k] - ev[k - 1]) / 1000; if (gap >= 1.5) pausas.push({ en: (ev[k - 1] - r.t0) / 1000, dur: gap }); }
    const finalGap = (r.t0 + seg * 1000 - (r.eventos[r.eventos.length - 1] || r.t0)) / 1000;
    const mul = {}; palabrasDe(texto).map(normPal).forEach((w) => { if (MULETILLAS.includes(w)) mul[w] = (mul[w] || 0) + 1; });
    const f = Date.now();
    const g = grabs[r.id] = { id: r.id, f, seg, estado: 'evaluado', rapida: true, url: '', res: { transcripcion: texto, cmp, pausas, muletillasLocal: mul, cortadoA: r.cortadoA, silencioFinal: finalGap } };
    const h = state.settings.ensayosVoz || {}; (h[r.id] = h[r.id] || []).push({ f, seg: Math.round(seg), pct: cmp.pct, rapida: true, guardado: true }); h[r.id] = h[r.id].slice(-10);
    state.settings.ensayosVoz = h; save('settings');
    kv.set(`ens:${r.id}:${f}`, { f, id: r.id, seg, rapida: true, res: g.res }).catch(() => {});
    rapida = null;
    if (location.hash === `#/grabar/${r.id}`) route();
  }, 700);
}
function pausasHTML(res, seg) {
  const p = res.pausas || [];
  const largas = p.filter((x) => x.dur >= 3);
  const mul = Object.entries(res.muletillasLocal || {});
  return `<section class="card col" style="gap:6px"><b>Pausas y ritmo</b>
    <span class="small" style="line-height:1.5">${p.length ? `${p.length} pausa${p.length > 1 ? 's' : ''} de más de 1,5 s${largas.length ? `, ${largas.length} de más de 3 s (ahí probablemente buscabas la frase)` : ''}: ${p.slice(0, 8).map((x) => `en ${fmtSeg(x.en)} (${x.dur.toFixed(1)} s)`).join(', ')}.` : 'Sin pausas largas: hablaste de corrido.'}</span>
    ${mul.length ? `<span class="small muted">Muletillas que reconoció: ${mul.map(([w, n]) => `${w} (${n})`).join(', ')}. El reconocimiento del teléfono suele omitir los "eh", así que puede haber más.</span>` : ''}
    ${res.cortadoA ? `<span class="small" style="color:#9A1B1B">El reconocimiento se cortó a los ${fmtSeg(res.cortadoA)}: lo que dijiste después no se contó.</span>` : ''}
    <span class="small muted">Las pausas se miden por los momentos en que el teléfono no reconocía voz: son aproximadas.</span></section>`;
}


// ---------- Escuchar en bucle tu texto (voz del teléfono, pantalla encendida) ----------
let bucle = null; // { ids, frases, k, vuelta, wl }
function bucleFrases(ids) {
  return ids.flatMap((id) => { const t = TEMAS.get(id)?.tema; return t ? oraciones(guionDe(t).replace(/\(Maximiliano:[^)]*\)/g, '')) : []; });
}
function bucleIniciar(ids) {
  bucleDetener(false);
  if (!window.speechSynthesis) { toast('Este navegador no puede leer en voz alta.'); return; }
  const b = bucle = { ids, frases: bucleFrases(ids), k: 0, vuelta: 1 };
  audioSesion('playback');
  const vs = speechSynthesis.getVoices();
  const voz = vs.find((x) => /^es[-_]AR/i.test(x.lang)) || vs.find((x) => /^es[-_](US|MX|419)/i.test(x.lang)) || vs.find((x) => /^es/i.test(x.lang));
  const decir = () => {
    if (bucle !== b) return;
    if (b.k >= b.frases.length) { b.k = 0; b.vuelta++; setTimeout(decir, 2500); refrescarBucle(); return; }
    const u = new SpeechSynthesisUtterance(b.frases[b.k]);
    u.lang = 'es-AR'; u.rate = +(sessionStorage.getItem('bucle-vel') || 0.95); if (voz) u.voice = voz;
    u.onend = () => { b.k++; setTimeout(decir, 250); };
    u.onerror = () => { b.k++; setTimeout(decir, 250); };
    speechSynthesis.speak(u);
  };
  if (speechSynthesis.speaking) speechSynthesis.cancel();
  // iOS solo deja hablar si la voz arranca dentro del toque: primero hablar, después pedir la pantalla encendida.
  decir(); refrescarBucle();
  try { navigator.wakeLock?.request('screen').then((w) => { if (bucle === b) b.wl = w; else w.release(); }).catch(() => {}); } catch (e) {}
}
function bucleDetener(re = true) {
  if (!bucle) return;
  const b = bucle; bucle = null;
  try { speechSynthesis.cancel(); } catch (e) {}
  try { b.wl?.release(); } catch (e) {}
  audioSesion('auto');
  if (re) refrescarBucle();
}
function refrescarBucle() {
  let bar = document.getElementById('bucle-bar');
  if (!bucle) { bar?.remove(); return; }
  if (!bar) { bar = document.createElement('div'); bar.id = 'bucle-bar'; bar.style.cssText = 'position:fixed;left:12px;right:12px;bottom:calc(76px + env(safe-area-inset-bottom));z-index:60;background:#14161C;color:#fff;border-radius:14px;padding:12px 14px;display:flex;gap:10px;align-items:center;box-shadow:0 6px 24px rgba(0,0,0,.25)'; document.body.appendChild(bar); }
  bar.innerHTML = `<span style="flex:1;font-size:14px;line-height:1.3">Leyendo en bucle · vuelta ${bucle.vuelta}<br><span style="opacity:.7;font-size:12px">No bloquees la pantalla</span></span><button class="btn sm" data-act="bucle-stop" style="background:#fff;color:#14161C">Detener</button>`;
}
function botonBucle(t, u) {
  // El escenario 6 se escucha entero (E6A, E6B y E6C), sin la parte de Lautaro.
  const memos = u.temas.filter((x) => x.memo && !/dimensi/i.test(x.nombre));
  const e6 = memos.filter((x) => /E6|Escenario 6/i.test(x.nombre));
  const ids = e6.includes(t) ? e6.map((x) => x.id) : [t.id];
  return `<button class="btn ghost block" data-act="bucle" data-ids="${ids.join(',')}">${I.headphones || ''} Escuchar ${ids.length > 1 ? 'el escenario 6 completo (E6A, E6B y E6C)' : 'esta parte'} en bucle</button>`;
}

// Memorizar: el texto se va ocultando por niveles; tocás una palabra tapada para verla.
const NIVELES_MEMO = ['Texto completo', 'Una de cada tres palabras tapada', 'Dos de cada tres tapadas', 'Solo la primera letra', 'Todo tapado'];
ROUTES.memo = (id) => {
  const ref = TEMAS.get(id);
  if (!ref) { view.innerHTML = '<div class="empty">No encontré esa parte.</div>'; return; }
  const u = ref.unidad, t = ref.tema;
  const lista = u.temas.filter((x) => x.memo);
  const k = lista.indexOf(t);
  const nivel = +(sessionStorage.getItem('memo-nivel') || 0);
  top = { kicker: `Memorizar · ${k + 1} de ${lista.length}`, title: t.nombre.replace(/^\d+\.\s*/, ''), back: `#/tema/${id}` };
  const texto = (t.bloques[0] || {}).md || '';
  let n = 0;
  const html = esc(texto).split(/\n+/).map((par) => `<p>${par.split(/(\s+)/).map((w) => {
    if (!w.trim()) return w;
    n++;
    const tapar = nivel === 4 || (nivel === 3) || (nivel === 2 && n % 3 !== 1) || (nivel === 1 && n % 3 === 0);
    if (!tapar) return w;
    const vis = nivel === 3 ? w.slice(0, 1) : '';
    return `<span class="tapada" data-act="memo-w" data-w="${w}">${vis}${'_'.repeat(Math.max(1, Math.min(10, w.length - vis.length)))}</span>`;
  }).join('')}</p>`).join('');
  view.innerHTML = `
    ${t.pie ? `<section class="card col" style="gap:4px;background:var(--bg)"><span class="small muted">Antes habla ${esc(t.pie.persona)}</span><span style="line-height:1.5;font-style:italic">"${esc(t.pie.texto)}"</span></section>` : '<section class="card small muted">Arrancás vos la exposición.</section>'}
    <div class="seg" style="grid-template-columns:repeat(5,minmax(0,1fr))">${NIVELES_MEMO.map((_, i) => `<button class="${i === nivel ? 'on' : ''}" data-act="memo-nivel" data-v="${i}">${i}</button>`).join('')}</div>
    <span class="small muted">${NIVELES_MEMO[nivel]}. ${nivel ? 'Decilo en voz alta y tocá una palabra tapada si te trabás.' : 'Leelo en voz alta dos o tres veces y subí de nivel.'}</span>
    <article class="card prose memo" style="font-size:17px;line-height:1.7">${html}</article>
    ${t.sigue ? `<span class="small muted">Después sigue ${esc(t.sigue)}.</span>` : ''}
    <div class="btnrow">${k > 0 ? `<a class="btn ghost sm" href="#/memo/${lista[k - 1].id}">Anterior</a>` : ''}${nivel < 4 ? `<button class="btn sm" data-act="memo-nivel" data-v="${nivel + 1}">Tapar más</button>` : ''}${k < lista.length - 1 ? `<a class="btn ${nivel === 4 ? '' : 'ghost'} sm" href="#/memo/${lista[k + 1].id}">Siguiente intervención</a>` : ''}</div>
    ${(t.tarjetas || []).length ? `<a class="btn ghost block" href="#/repaso/tema/${id}">Tarjetas de esta intervención</a>` : ''}
    ${/dimensi/i.test(t.nombre) ? '' : `<a class="btn ghost block" href="#/grabar/${id}">${I.mic} Grabar de memoria y evaluar</a>${botonBucle(t, u)}`}`;
};

// ---------- Defensa de tesis ----------
const PROMPT_TESIS = (titulo, min) => `Sos director de tesis y preparás a un alumno para la defensa oral de su tesis${titulo ? ` "${titulo}"` : ''} (carrera de comercio internacional). Usá SOLO el contenido de la tesis.
Devolvé SOLO un JSON con esta forma:
{"titulo": "...",
 "resumen_md": "resumen de la tesis en markdown: problema, objetivos, hipótesis, metodología, resultados y conclusiones",
 "capitulos": [{"nombre": "Capítulo ...", "temas": [{"nombre": "sección o idea central", "md": "resumen claro en markdown, con los datos y argumentos clave de la tesis", "tarjetas": [{"f": "pregunta corta", "b": "respuesta"}], "oral": [{"q": "pregunta que podría hacer el tribunal", "guia": ["punto clave de la respuesta"]}]}]}],
 "tribunal": [{"q": "pregunta probable del tribunal", "guia": ["cómo responderla, punto por punto"], "tipo": "metodología | marco teórico | resultados | limitaciones | aportes | actualidad"}],
 "debilidades": [{"punto": "posible crítica o debilidad", "respuesta": "cómo defenderla con argumentos de la propia tesis"}],
 "guion_md": "guion de exposición de ${min} minutos. Cada parte con un título ### que incluya el tiempo, por ejemplo ### Introducción (2 min), y debajo qué decir"}
Reglas: español rioplatense, claro. Entre 2 y 5 temas por capítulo, 2 o 3 tarjetas y 1 o 2 preguntas por tema, entre 12 y 20 preguntas de tribunal, entre 4 y 8 debilidades. Datos exactos de la tesis (cifras, autores, fechas): no inventes ninguno.`;

function materiaDesdeTesis(r, fecha, min) {
  const id = 'm' + Date.now().toString(36);
  const romanos = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', 'XI', 'XII', 'XIII', 'XIV'];
  const unidades = [];
  const mkTema = (uid, j, x) => ({ id: `${uid}-t${j + 1}`, nombre: x.nombre, bloques: x.md ? [{ src: 'apuntes', titulo: 'De tu tesis (resumido por IA)', md: x.md }] : [], tarjetas: x.tarjetas || [], quiz: x.quiz || [], oral: x.oral || [], tipo: x.tipo });
  const uDef = `${id}-u0`;
  unidades.push({ id: uDef, num: 'D', nombre: 'La defensa', temas: [
    mkTema(uDef, 0, { nombre: 'Resumen de la tesis', md: r.resumen_md || '' }),
    mkTema(uDef, 1, { nombre: 'Guion de la exposición', md: r.guion_md || '', tipo: 'guion' }),
    mkTema(uDef, 2, { nombre: 'Preguntas del tribunal', md: (r.tribunal || []).map((q) => `- **${q.tipo || 'pregunta'}:** ${q.q}`).join('\n'), oral: (r.tribunal || []).map((q) => ({ q: q.q, guia: q.guia || [] })) }),
    mkTema(uDef, 3, { nombre: 'Puntos débiles y cómo defenderlos', md: (r.debilidades || []).map((d) => `### ${d.punto}\n${d.respuesta}`).join('\n\n'), oral: (r.debilidades || []).map((d) => ({ q: `El tribunal objeta: ${d.punto} ¿Qué responde?`, guia: [d.respuesta] })) }),
  ] });
  (r.capitulos || []).forEach((c, i) => {
    const uid = `${id}-u${i + 1}`;
    unidades.push({ id: uid, num: romanos[i] || String(i + 1), nombre: c.nombre, temas: (c.temas || []).map((x, j) => mkTema(uid, j, x)) });
  });
  return { id, nombre: `Defensa: ${r.titulo || 'tesis'}`.slice(0, 80), propia: true, tipo: 'tesis', exposicionMin: min, examen: { tipo: 'oral', fecha }, unidades, t: Date.now() };
}

async function guardarMateria(mat) {
  const propias = (await kv.get('materias')) || [];
  const i = propias.findIndex((x) => x.id === mat.id);
  if (i >= 0) propias[i] = mat; else propias.push(mat);
  await kv.set('materias', propias);
  state.settings.materia = mat.id; save('settings');
  await loadContent();
}

async function crearTesis(manualJSON) {
  const out = $('#nm-out');
  const fecha = $('#te-f').value;
  const min = +($('#te-min').value || 20);
  const titulo = $('#te-n').value.trim();
  let r;
  try {
    if (manualJSON) r = G.parseJSON(manualJSON);
    else {
      const file = $('#te-file').files[0];
      if (!file) { toast('Elegí el archivo de la tesis.'); return; }
      const onWait = (sec, prov) => { out.innerHTML = `<div class="card row small"><span class="spinner"></span><span>${prov ? 'Probando con ' + prov + '...' : `Límite gratuito: reintento en ${sec} s...`}</span></div>`; };
      out.innerHTML = `<div class="card row small"><span class="spinner"></span><span>Leyendo la tesis...</span></div>`;
      let part;
      const ext = (file.name.split('.').pop() || '').toLowerCase();
      if (ext === 'docx') { await loadScript('./vendor/mammoth.browser.min.js'); part = { text: (await window.mammoth.extractRawText({ arrayBuffer: await file.arrayBuffer() })).value }; }
      else if (ext === 'txt' || ext === 'md') part = { text: await file.text() };
      else if (file.size < 15 * 1024 * 1024) part = { inline_data: { mime_type: file.type || 'application/pdf', data: await G.fileToBase64(file) } };
      else { const f = await G.uploadFile(state.settings, file, (p) => { out.innerHTML = `<div class="card row small"><span class="spinner"></span><span>Subiendo: ${Math.round(p * 100)}%</span></div>`; }); part = { file_data: { mime_type: f.mimeType, file_uri: f.uri } }; }
      out.innerHTML = `<div class="card row small"><span class="spinner"></span><span>Armando capítulos, preguntas del tribunal y guion. Puede tardar un par de minutos...</span></div>`;
      r = await G.generate(state.settings, { json: true, temperature: 0.3, onWait, parts: [part, { text: PROMPT_TESIS(titulo, min) }] });
    }
    if (titulo) r.titulo = titulo;
    const mat = materiaDesdeTesis(r, fecha, min);
    await guardarMateria(mat);
    toast('Defensa armada: revisá los capítulos y el guion');
    location.hash = '#/temario';
  } catch (e) { out.innerHTML = `<div class="card small" style="color:#9A1B1B">${esc(e.message || String(e))}</div>`; }
}

async function copiar(texto) {
  try { await navigator.clipboard.writeText(texto); toast('Copiado. Pegalo en ChatGPT, Gemini, NotebookLM o Claude.'); }
  catch (e) { const ta = document.createElement('textarea'); ta.value = texto; document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove(); toast('Copiado'); }
}

function promptMaterial(m, nota) {
  const temario = m.unidades.map((u) => `Unidad ${u.num}: ${u.nombre}\n` + u.temas.map((t) => `  [${t.id}] ${t.nombre}`).join('\n')).join('\n');
  return `Sos un tutor universitario. Te adjunto material de estudio (archivo o texto). Este es el temario de la materia "${m.nombre}":
${temario}
${nota ? `Indicaciones: ${nota}\n` : ''}
Devolvé SOLO un JSON con esta forma:
{"resumen_general": "markdown breve de qué trata el material",
 "asignaciones": [{"temaId": "id exacto del temario, entre corchetes arriba", "titulo": "título corto", "md": "resumen del material para ese tema, en markdown simple, con definiciones y ejemplos del propio material", "tarjetas": [{"f": "pregunta corta", "b": "respuesta"}], "quiz": [{"q": "pregunta", "ops": ["A","B","C","D"], "ok": 0, "exp": "por qué"}], "oral": [{"q": "pregunta de examen oral", "guia": ["punto clave 1", "punto clave 2"]}]}],
 "temas_nuevos": [{"unidad": "número romano", "nombre": "tema del material que no está en el temario"}]}
Reglas: español rioplatense, sin relleno, basado en el material. Entre 2 y 4 tarjetas, 1 a 3 preguntas de quiz y 1 a 2 de oral por tema.`;
}

// ---------- Eventos ----------
document.addEventListener('click', async (ev) => {
  const el = ev.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act;
  const s = session;
  if (['listen-tema', 'listen-review', 'listen-unidad', 'tts-toggle', 'pnext', 'speak', 'seek'].includes(act)) player.unlock();
  switch (act) {
    case 'update': ev.preventDefault(); checkUpdate(); break;
    case 'materia': state.settings.materia = el.dataset.id; save('settings'); break;
    case 'filtro': sessionStorage.setItem('filtro', el.dataset.v); route(); break;
    case 'toggle-unit': { const o = JSON.parse(sessionStorage.getItem('open') || '{}'); o[el.dataset.id] = !o[el.dataset.id]; sessionStorage.setItem('open', JSON.stringify(o)); route(); break; }
    case 'estado': setEstado(el.dataset.id, el.dataset.v); if (el.dataset.v === 'aprendido') toast('Marcado como aprendido'); route(); break;
    case 'listen-tema': escucharTema(el.dataset.id); if (location.hash.startsWith('#/escuchar')) ROUTES.escuchar(); else renderPlayer(); break;
    case 'listen-review': escucharRepaso(20); location.hash = '#/escuchar'; break;
    case 'tts-toggle': player.toggle(); break;
    case 'tts-stop': player.stop(); break;
    case 'seek': player.seek(+el.dataset.n); break;
    case 'pnext': player.next(1); break;
    case 'gen-audio': generarAudio(el.dataset.id); break;
    case 'gen-unidad': generarAudiosUnidad(el.dataset.id); break;
    case 'del-audio': borrarAudio(el.dataset.id); break;
    case 'share-audio': compartirAudio(el.dataset.id); break;
    case 'rate': { const r = [0.9, 1, 1.15, 1.3, 1.5]; const i = r.indexOf(state.settings.rate); state.settings.rate = r[(i + 1) % r.length]; save('settings'); player.setRate(state.settings.rate); ROUTES.escuchar(); break; }
    case 'pausas': state.settings.pausas = !state.settings.pausas; save('settings'); ROUTES.escuchar(); toast(state.settings.pausas ? 'Pausas para responder activadas' : 'Pausas desactivadas'); break;
    case 'speak': tts.setOptions({ voice: state.settings.voice, rate: state.settings.rate }); tts.play('Lectura', [{ text: el.dataset.text }]); break;
    case 'listen-unidad': escucharUnidad(el.dataset.id); if (location.hash.startsWith('#/escuchar')) ROUTES.escuchar(); else renderPlayer(); break;
    case 'dl-unidad': descargarUnidad(el.dataset.id, el); break;
    case 'flip': if (s && s.kind === 'repaso' && !s.shown) { s.shown = true; route(); } break;
    case 'grade': if (s && s.kind === 'repaso') {
      const c = s.list[s.i]; const g = +el.dataset.g;
      state.srs[c.id] = review(state.srs[c.id], g); save('srs');
      record('tarjeta', c.temaId, c.id, g >= 3, g); setEstado(c.temaId, 'visto', true);
      if (g === 1) s.list.push(c);
      s.i++; s.done++; s.shown = false; route();
    } break;
    case 'pick': if (s && s.kind === 'quiz' && s.picked === null) {
      const q = s.list[s.i]; s.picked = +el.dataset.k; const ok = s.picked === q.ok; if (ok) s.ok++;
      if (!ok) s.fallos.push(q.temaId);
      record('quiz', q.temaId, q.id, ok); setEstado(q.temaId, 'visto', true); s.i++; guardarTest(s); s.i--; route();
    } break;
    case 'next': if (s) { s.i++; s.picked = null; guardarTest(s); route(); } break;
    case 'again': if (s && s.kind === 'quiz') { state.tests = state.tests || {}; state.tests[s.key] = { key: s.key, hecho: true, t: Date.now() }; save('tests'); } session = null; route(); break;
    case 'descartar-test': state.tests = state.tests || {}; state.tests[el.dataset.key] = { key: el.dataset.key, hecho: true, t: Date.now() }; save('tests'); route(); break;
    case 'oral-reveal': if (s) { const a = $('#ans'); s.answer = a ? a.value : ''; s.phase = 'a'; route(); } break;
    case 'oral-ia': if (s) iaOral(s); break;
    case 'oral-grade': if (s && s.kind === 'oral') {
      const o = s.list[s.i]; const g = +el.dataset.g;
      state.srs[o.id] = review(state.srs[o.id], g); save('srs');
      record('oral', o.temaId, o.id, g >= 3, g); setEstado(o.temaId, 'visto', true);
      s.results.push({ temaId: o.temaId, g });
      s.i++; s.phase = 'q'; s.checked = {}; s.answer = ''; s.qStart = Date.now(); route();
    } break;
    case 'feynman-ia': iaFeynman(el.dataset.id); break;
    case 'feynman-self': $('#fey-self').hidden = false; record('feynman', el.dataset.id, null, true); setEstado(el.dataset.id, 'visto', true); break;
    case 'ia-tema': iaTema(el.dataset.id, el.dataset.modo); break;
    case 'del-extra': { const l = state.extra[el.dataset.tema] || []; state.extra[el.dataset.tema] = l.filter((b) => b.id !== el.dataset.id); state.tomb[el.dataset.id] = Date.now(); save('extra'); save('tomb'); route(); break; }
    case 'export': {
      const bk = exportBackup(); bk.data.materias = (await kv.get('materias')) || [];
      const blob = new Blob([JSON.stringify(bk, null, 1)], { type: 'application/json' });
      const name = `studio-respaldo-${new Date().toISOString().slice(0, 10)}.json`;
      const file = new File([blob], name, { type: 'application/json' });
      if (navigator.canShare && navigator.canShare({ files: [file] })) { try { await navigator.share({ files: [file], title: 'Respaldo de Studio' }); break; } catch (e) { if (e.name === 'AbortError') break; } }
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      break;
    }
    case 'save-key': {
      const k = $('#gk').value.trim();
      state.settings.geminiKey = k; save('settings');
      const out = $('#gk-out');
      if (!k) { out.textContent = 'Clave borrada.'; break; }
      out.innerHTML = '<span class="spinner" style="display:inline-block;vertical-align:middle"></span> Probando...';
      try { const r = await G.pickModel(k); state.settings.geminiModel = r.model; save('settings'); out.textContent = `Funciona. Modelo: ${r.model}`; }
      catch (e) { out.textContent = e.message; }
      break;
    }
    case 'reset': if (confirm('¿Borrar todo tu progreso de este dispositivo?')) { state.progress = {}; state.srs = {}; state.history = []; ['progress', 'srs', 'history'].forEach(save); toast('Progreso borrado'); route(); } break;
    case 'procesar': procesarMaterial(); break;
    case 'aceptar-material': aceptarMaterial(); break;
    case 'nm-ia': crearMateria(true); break;
    case 'go': location.hash = el.dataset.href; break;
    case 'bq-ir': sessionStorage.setItem('resaltar', busq.q); break;
    case 'esc-corregir': if (session && session.kind === 'escrito') { const tx = ($('#esc-txt').value || '').trim(); if (!tx) { toast('Escribí tu respuesta primero.'); break; } session.txt = tx; const t = TEMAS.get(session.list[session.i]).tema; session.check = chequearClaves(tx, t.claves || []); route(); } break;
    case 'esc-ia': iaEscrito(); break;
    case 'esc-sig': if (session && session.kind === 'escrito') { const id = session.list[session.i]; const ch = session.check || []; const p = ch.length ? ch.filter((x) => x.ok).length / ch.length : 0; const v = p >= 0.75 ? 2 : p >= 0.4 ? 1 : 0; session.res[id] = v; session.pct = session.pct || {}; session.pct[id] = p; record('rapido', id, id + ':escrito', v === 2, v); setEstado(id, 'visto', true); session.i++; session.txt = ''; session.check = null; route(); } break;
    case 'rap-ver': if (session && session.kind === 'rapido') { session.shown = true; route(); } break;
    case 'rap': if (session && session.kind === 'rapido') { const id = session.list[session.i]; const v = +el.dataset.v; session.res[id] = v; record('rapido', id, id + ':central', v === 2, v); setEstado(id, 'visto', true); session.i++; session.shown = false; route(); } break;
    case 'preguntar': preguntar(el.dataset.id); break;
    case 'guardar-respuesta': if (ultimaRespuesta) { const r = ultimaRespuesta; const bid = 'p' + Date.now().toString(36); (state.extra[r.temaId] = state.extra[r.temaId] || []).push({ id: bid, temaId: r.temaId, src: 'ia', titulo: 'Pregunta: ' + r.q.slice(0, 80), md: r.ans, fecha: Date.now() }); save('extra'); toast('Guardado en el tema'); ultimaRespuesta = null; el.disabled = true; } break;
    case 'renovar': {
      if (!state.settings.geminiKey && !state.settings.groqKey && !state.settings.openrouterKey) { toast('Hace falta la clave de Gemini (Más › Ajustes).'); break; }
      if (!navigator.onLine) { toast('Necesitás internet para generar preguntas nuevas.'); break; }
      renovarPreguntas(temasPorModo(materiaActual(), el.dataset.modo, el.dataset.id));
      break;
    }
    case 'res-pdf': window.print(); break;
    case 'res-file': {
      const m2 = materiaActual();
      const name = `${m2.nombre.replace(/[^\p{L}\p{N} ._-]/gu, '').trim()} - apuntes completos.html`;
      const file = new File([resumenArchivo(m2)], name, { type: 'text/html' });
      if (navigator.canShare && navigator.canShare({ files: [file] })) { try { await navigator.share({ files: [file], title: name }); break; } catch (e) { if (e.name === 'AbortError') break; } }
      const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      break;
    }
    case 'res-ir': ev.preventDefault(); { const t = document.getElementById('res-' + el.dataset.id); if (t) t.scrollIntoView({ behavior: 'smooth', block: 'start' }); } break;
    case 'leer-sig': {
      setEstado(el.dataset.id, 'visto', true);
      const href = el.getAttribute('href') || '';
      const mm = /#\/leer\/([^/]+)\/(\d+)/.exec(href);
      const mt = /#\/tema\/(.+)$/.exec(href);
      const lec = state.settings.lectura || {}; const mat = materiaActual();
      if (mt && TEMAS.get(mt[1])) { const r = TEMAS.get(mt[1]); lec[mat.id] = { u: r.unidad.id, i: r.unidad.temas.indexOf(r.tema) }; }
      else if (mm) lec[mat.id] = { u: mm[1], i: +mm[2] }; else { const ui = mat.unidades.findIndex((u) => u.id === (/quiz\/unidad\/(.+)$/.exec(el.getAttribute('href')) || [])[1]); if (ui >= 0 && ui < mat.unidades.length - 1) lec[mat.id] = { u: mat.unidades[ui + 1].id, i: 0 }; }
      state.settings.lectura = lec; save('settings');
      break;
    }
    case 'materia-go': state.settings.materia = el.dataset.id; save('settings'); session = null; if (location.hash.startsWith('#/materias')) location.hash = '#/hoy'; else route(); break;
    case 'mat-estado': { const e = el.dataset.e; setEstadoMat(el.dataset.id, e); if (e === 'activa' && !state.settings.materia) state.settings.materia = el.dataset.id; toast(e === 'activa' ? 'Materia activa' : e === 'pendiente' ? 'Marcada como pendiente' : 'Materia archivada'); route(); break; }
    case 'aprobar-form': if (el.dataset.id) sessionStorage.setItem('aprobar', el.dataset.id); else sessionStorage.removeItem('aprobar'); route(); break;
    case 'aprobar-ok': { setEstadoMat(el.dataset.id, 'aprobada', { nota: ($('#ap-nota')?.value || '').trim(), fecha: $('#ap-fecha')?.value || '' }); sessionStorage.removeItem('aprobar'); toast('Materia aprobada'); route(); break; }
    case 'cursa': { const id = el.dataset.id, d = +el.dataset.d; const cu = state.settings.cursada || {}; const ds = new Set(cursada(id)); ds.has(d) ? ds.delete(d) : ds.add(d); cu[id] = { dias: [...ds].sort(), t: Date.now() }; state.settings.cursada = cu; save('settings'); route(); break; }
    case 'prop-propio': case 'prop-aop': case 'prop-reaclarar': case 'prop-directo': case 'prop-nuevo': case 'prop-op': case 'prop-ver': case 'prop-otros': case 'prop-todos': case 'prop-crear': await propAccion(act, el); break;
    case 'parte-leer': await leerParte(); break;
    case 'parte-reset': parteJob = null; route(); break;
    case 'parte-yo': try { await armarMiParte(el.dataset.p); } catch (e) { toast(e.message); } break;
    case 'gr-start': { const gid = location.hash.split('/')[2]; const re = +(sessionStorage.getItem('gr-reinicios-' + gid) || 0); sessionStorage.removeItem('gr-reinicios-' + gid); await grabarInicio(gid, sessionStorage.getItem('gr-cam') === '1', false, re); break; }
    case 'gr-stop': grabarFin(); break;
    case 'gr-reini': grabarReiniciar(); break;
    case 'int-eval': { const x = await kv.get(`ens:${el.dataset.id}:${el.dataset.f}`); const ref = TEMAS.get(el.dataset.id); if (!x || !ref) break;
      const g = grabs[el.dataset.id] = { ...x, estado: 'listo', url: x.blob ? URL.createObjectURL(x.blob) : '' };
      location.hash = `#/grabar/${el.dataset.id}`; evaluarGrabacion(ref.tema, g); break; }
    case 'bucle': bucleIniciar(el.dataset.ids.split(',')); break;
    case 'bucle-stop': bucleDetener(); break;
    case 'rp-start': { const gid = location.hash.split('/')[2]; if (grabs[gid] && !['evaluando', 'parcial'].includes(grabs[gid].estado)) delete grabs[gid]; else if (grabs[gid]) delete grabs[gid]; rapidaIniciar(gid); break; }
    case 'rp-stop': rapidaTerminar(); break;
    case 'rp-cancel': rapidaCancelar(); break;
    case 'int-borrar': { await kv.del(el.dataset.k); const h = state.settings.ensayosVoz || {}; h[el.dataset.id] = (h[el.dataset.id] || []).filter((x) => String(x.f) !== el.dataset.f); save('settings'); toast('Intento borrado'); location.hash = `#/grabar/${el.dataset.id}`; break; }
    case 'gr-otra': { const gid = location.hash.split('/')[2]; const og = grabs[gid];
      if (og) {
        if (!['evaluando', 'parcial'].includes(og.estado)) {
          if (og.url) URL.revokeObjectURL(og.url);
          if (og.estado === 'listo' && og.f && !og.res) { kv.del(`ens:${gid}:${og.f}`).catch(() => {}); const h = state.settings.ensayosVoz || {}; h[gid] = (h[gid] || []).filter((x) => x.f !== og.f); save('settings'); }
        }
        delete grabs[gid];
      } // si se está evaluando, sigue en segundo plano y se guarda en Tus últimos intentos
      route(); break; }
    case 'gr-pausa': { const g = grab; if (!g?.rec) break; if (g.rec.state === 'recording') { g.rec.pause(); g.pausaDesde = Date.now(); g.estado2 = 'pausa'; } else if (g.rec.state === 'paused') { g.t0 += Date.now() - g.pausaDesde; g.rec.resume(); g.estado2 = ''; } route(); break; }
    case 'gr-eval': { const gid = location.hash.split('/')[2]; const ref = TEMAS.get(gid); if (ref && grabs[gid]) evaluarGrabacion(ref.tema, grabs[gid]); break; }
    case 'memo-nivel': sessionStorage.setItem('memo-nivel', el.dataset.v); { const y = window.scrollY; route(); window.scrollTo(0, y); } break;
    case 'memo-w': el.textContent = el.dataset.w; el.classList.remove('tapada'); el.classList.add('vista'); break;
    case 'imp-link': { const mm = ($('#imp-link')?.value || '').match(/importar\/([\w-]+)\/([\w-]+)/); if (!mm) { toast('Pegá el enlace completo.'); break; } location.hash = `#/importar/${mm[1]}/${mm[2]}`; break; }
    case 'plan-filtro': sessionStorage.setItem('plan-filtro', el.dataset.v); route(); break;
    case 'del-materia': if (confirm('¿Borrar esta materia y su contenido? Tu avance en ella se pierde.')) { const l = ((await kv.get('materias')) || []).filter((x) => x.id !== el.dataset.id); await kv.set('materias', l); state.tomb[el.dataset.id] = Date.now(); save('tomb'); if (state.settings.materia === el.dataset.id) state.settings.materia = ''; save('settings'); await loadContent(); route(); } break;
    case 'gen-tema': { const out = $('#gen-out'); out.textContent = 'Generando...'; try { await generarUno(el.dataset.id, (sec, prov) => { out.textContent = prov ? `Probando con ${prov}...` : `Límite gratuito: reintento en ${sec} s...`; }); route(); } catch (e) { out.textContent = e.message; } break; }
    case 'gen-todo': generarTodo(); break;
    case 'au-copy': copiar(PROMPT_AUTO($('#au-t').value.trim(), $('#au-o').value.trim(), $('#au-n').value, $('#au-h').value)); break;
    case 'au-ia': case 'au-manual': {
      const tema = $('#au-t').value.trim(); if (!tema) { toast('Escribí qué querés aprender.'); break; }
      const out = $('#nm-out');
      try {
        let r;
        if (act === 'au-manual') r = G.parseJSON($('#au-json').value);
        else { out.innerHTML = `<div class="card row small"><span class="spinner"></span><span>Armando el temario...</span></div>`; r = await G.generate(state.settings, { json: true, parts: [{ text: PROMPT_AUTO(tema, $('#au-o').value.trim(), $('#au-n').value, $('#au-h').value) }] }); }
        const id = 'm' + Date.now().toString(36);
        const romanos = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X'];
        const mat = { id, nombre: r.nombre || tema, propia: true, tipo: 'autodidacta', objetivo: $('#au-o').value.trim(), nivel: $('#au-n').value, examen: { tipo: 'meta', fecha: $('#au-f').value }, t: Date.now(),
          unidades: (r.unidades || []).map((u, i) => ({ id: `${id}-u${i + 1}`, num: romanos[i] || String(i + 1), nombre: u.nombre, temas: (u.temas || []).map((x, j) => ({ id: `${id}-u${i + 1}-t${j + 1}`, nombre: typeof x === 'string' ? x : x.nombre, bloques: [], tarjetas: [], quiz: [], oral: [] })) })) };
        if (!mat.unidades.length) throw new Error('La respuesta no trajo unidades.');
        await guardarMateria(mat);
        state.settings.materia = mat.id; save('settings');
        toast('Temario armado. Ya empiezo a generar el contenido.');
        location.hash = '#/temario';
        if (act !== 'au-manual' || hayIA()) generarTodo(MATERIAS.find((x) => x.id === mat.id));
      } catch (e) { out.innerHTML = `<div class="card small" style="color:#9A1B1B">${esc(e.message)}</div>`; }
      break;
    }
    case 'te-ia': crearTesis(); break;
    case 'te-copy': copiar(PROMPT_TESIS($('#te-n').value.trim(), +($('#te-min').value || 20))); break;
    case 'te-manual': { const v = $('#te-json').value.trim(); if (!v) { toast('Pegá la respuesta primero.'); break; } crearTesis(v); break; }
    case 'mat-copy': copiar(promptMaterial(MATERIAS.find((x) => x.id === $('#mat-materia').value), $('#mat-nota').value.trim())); break;
    case 'mat-manual': { const v = $('#mat-json').value.trim(); if (!v) { toast('Pegá la respuesta primero.'); break; } try { const m2 = MATERIAS.find((x) => x.id === $('#mat-materia').value); mostrarResultado(m2, G.parseJSON(v), 'otra IA', ''); } catch (e) { toast('No pude leer esa respuesta. Copiala completa.'); } break; }
    case 'copy-sql': copiar(sync.SQL); break;
    case 'copy-link': try { await navigator.clipboard.writeText(appURL()); toast('Link copiado'); } catch (e) { const i = $('[data-act="sel"]'); i.select(); document.execCommand('copy'); toast('Link copiado'); } break;
    case 'share-link': if (navigator.share) { try { await navigator.share({ title: 'Studio', url: appURL() }); } catch (e) {} } else { navigator.clipboard.writeText(appURL()).then(() => toast('Link copiado')); } break;
    case 'sel': el.select(); break;
    case 'sb-login': {
      const out = $('#sb-out'); out.textContent = 'Entrando...';
      try {
        state.settings.sbUrl = $('#sbu').value.trim(); state.settings.sbAnon = $('#sbk').value.trim(); state.settings.sbEmail = $('#sbe').value.trim(); save('settings');
        const r = await sync.signIn(state.settings.sbEmail, $('#sbp').value);
        if (r.needsConfirm) { out.textContent = 'Te mandamos un email de confirmación. Abrilo y volvé a tocar Entrar.'; break; }
        out.textContent = 'Sesión iniciada. Sincronizando...';
        await sync.syncNow(); dedupeIA(); await loadContent(); out.textContent = 'Listo: sincronizado.';
      } catch (e) { out.textContent = e.message; }
      break;
    }
    case 'sb-sync-hoy': {
      const out = $('#sync-hoy'); el.disabled = true; el.classList.add('spin'); if (out) out.textContent = 'Sincronizando...';
      try { await sync.syncNow(); dedupeIA(); await loadContent(); toast('Listo: sincronizado'); route(); }
      catch (e) { if (out) out.textContent = e.message; el.disabled = false; }
      break;
    }
    case 'sb-sync': { const out = $('#sb-out'); out.textContent = 'Sincronizando...'; try { await sync.syncNow(); dedupeIA(); await loadContent(); out.textContent = 'Listo: sincronizado.'; } catch (e) { out.textContent = e.message; } break; }
    case 'sp-crear': {
      const m2 = materiaActual();
      const temas = [...document.querySelectorAll('[data-sp]')].filter((c) => c.checked).map((c) => c.dataset.sp);
      if (!temas.length) { toast('Elegí al menos un tema.'); break; }
      state.sprints.push({ id: 's' + Date.now().toString(36), materia: m2.id, inicio: hoyISO(), fin: $('#sp-fin').value || hoyISO(6), objetivo: $('#sp-obj').value.trim() || 'Sprint', temas, t: Date.now() });
      save('sprints'); toast('Sprint creado'); location.hash = '#/hoy'; break;
    }
    case 'sp-retro': { const sp = sprintActivo(materiaActual()); if (sp) { sp.retro = $('#sp-retro').value; sp.t = Date.now(); save('sprints'); toast('Nota guardada'); } break; }
    case 'sp-cerrar': {
      const sp = sprintActivo(materiaActual()); if (!sp) break;
      sp.retro = $('#sp-retro').value; sp.cerrado = Date.now(); sp.logrados = sprintStats(sp).col.aprendidos.length; sp.t = Date.now();
      save('sprints'); toast('Sprint cerrado. Armá el próximo.'); route(); break;
    }
    case 'en-toggle': if (session && session.kind === 'ensayo') { if (session.start) { session.acc += Date.now() - session.start; session.start = null; } else session.start = Date.now(); route(); } break;
    case 'en-mark': if (session && session.kind === 'ensayo' && session.start) { const tot = (session.acc + Date.now() - session.start) / 1000; const prev = session.marks.reduce((a, b) => a + b, 0); session.marks.push(tot - prev); route(); } break;
    case 'en-reset': session = null; route(); break;
    case 'nm-manual': crearMateria(false); break;
  }
});

document.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && ev.target.id === 'pq') { ev.preventDefault(); const b = document.querySelector('[data-act="preguntar"]'); if (b) b.click(); } });

document.addEventListener('change', async (ev) => {
  const el = ev.target;
  if (el.dataset.act === 'oral-check' && session) { session.checked[el.dataset.k] = el.checked; return; }
  if (el.id === 'imp-mat' && el.files[0]) {
    try {
      await importarMateria(JSON.parse(await el.files[0].text()));
    } catch (e) { toast(e.message || 'No pude leer el archivo.'); }
    return;
  }
  if (el.dataset.act === 'gr-auto') { sessionStorage.setItem('gr-auto', el.checked ? '1' : '0'); return; }
  if (el.dataset.act === 'gr-examen') { sessionStorage.setItem('gr-examen', el.checked ? '1' : '0'); return; }
  if (el.dataset.act === 'gr-pie') { sessionStorage.setItem('gr-pie', el.checked ? '1' : '0'); return; }
  if (el.dataset.act === 'gr-cam') { sessionStorage.setItem('gr-cam', el.checked ? '1' : '0'); return; }
  if (el.id === 'pa-file') { const f = el.files[0]; const o = $('#pa-fname'); if (o && f) o.textContent = f.name; return; }
  if (el.dataset.act === 'bq-todas') { busq.todas = el.checked; ROUTES.buscar(); return; }
  if (el.dataset.act === 'prop-otro' && prop?.propio) { prop.propio.otro[+el.dataset.i] = el.value.trim(); return; }
  if (el.dataset.act === 'prop-sel') { const k = +el.dataset.k; el.checked ? prop.sel.add(k) : prop.sel.delete(k); const y = window.scrollY; ROUTES.proponer(); window.scrollTo(0, y); return; }
  if (el.dataset.act === 'res-marcar') { sessionStorage.setItem('res-marcar', el.checked ? 'si' : 'no'); route(); return; }
  if (el.dataset.act === 'set') { state.settings[el.dataset.k] = el.value.trim(); if (el.dataset.k === 'groqKey') state.settings.groqModel = ''; if (el.dataset.k === 'openrouterKey') state.settings.openrouterModel = ''; save('settings'); toast('Guardado'); return; }
  if (el.id === 'te-file' && el.files[0]) { $('#te-fname').textContent = `${el.files[0].name} · ${(el.files[0].size / 1048576).toFixed(1)} MB`; return; }
  if (el.dataset.act === 'voice') { state.settings.voice = el.value; save('settings'); tts.setOptions({ voice: el.value }); return; }
  if (el.dataset.act === 'pick-materia') { state.settings.materia = el.value; save('settings'); route(); return; }
  if (el.dataset.act === 'exam-date-m') {
    const m = MATERIAS.find((x) => x.id === el.dataset.id); if (!m) return;
    m.examen = { ...(m.examen || {}), fecha: el.value };
    const fechas = state.settings.fechas || {}; fechas[m.id] = el.value; state.settings.fechas = fechas; save('settings');
    toast('Fecha guardada'); return;
  }
  if (el.dataset.act === 'exam-date') {
    const m = materiaActual(); m.examen = { ...(m.examen || {}), fecha: el.value };
    const fechas = state.settings.fechas || {}; fechas[m.id] = el.value; state.settings.fechas = fechas; save('settings');
    toast('Fecha guardada'); return;
  }
  if (el.dataset.act === 'import' && el.files[0]) {
    try { const obj = JSON.parse(await el.files[0].text()); await importBackup(obj); if (obj.data && obj.data.materias) await kv.set('materias', obj.data.materias); await loadContent(); toast('Respaldo importado'); route(); }
    catch (e) { toast(e.message || 'No se pudo importar'); }
    return;
  }
  if (el.id === 'mat-file' && el.files[0]) {
    const f = el.files[0];
    $('#mat-fname').textContent = `${f.name} · ${(f.size / 1048576).toFixed(1)} MB`;
  }
});

window.addEventListener('hashchange', route);
window.addEventListener('online', renderTop);
window.addEventListener('offline', renderTop);

// ---------- Inicio ----------
(async function init() {
  await loadState();
  dedupeIA();
  await loadContent();
  const fechas = state.settings.fechas || {};
  for (const m of MATERIAS) if (fechas[m.id]) m.examen = { ...(m.examen || {}), fecha: fechas[m.id] };
  if (!state.settings.materia && MATERIAS[0]) state.settings.materia = MATERIAS[0].id;
  if (!state.settings.pausasV2) { state.settings.pausas = false; state.settings.pausasV2 = true; save('settings'); }
  tts.setOptions({ voice: state.settings.voice, rate: state.settings.rate });
  await route();
  registerSW();
  autoSync();
  for (const id of Object.keys(state.settings.autogen || {})) { const m = MATERIAS.find((x) => x.id === id); if (m && temasVacios(m).length) generarTodo(m); }
})();

let syncing = false;
async function autoSync() {
  if (syncing || !navigator.onLine || !state.settings.sbUrl || !state.settings.sbAnon) return;
  syncing = true;
  try { if (await sync.user()) { await sync.syncNow(); dedupeIA(); await loadContent(); if (/^(#\/?(hoy|temario|tema\/.*)?)?$/.test(location.hash)) route(); } } catch (e) { console.warn('sync', e); }
  syncing = false;
}
document.addEventListener('visibilitychange', () => { autoSync(); });
setInterval(autoSync, 10 * 60 * 1000);
