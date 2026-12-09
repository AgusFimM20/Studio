import { state, loadState, save, exportBackup, importBackup, kv } from './store.js';
import { review, isDue, nextLabel, retrievability } from './fsrs.js';
import { md, esc, plain } from './md.js';
import { I, STATUS_ICON } from './icons.js';
import * as tts from './tts.js';
import * as G from './gemini.js';

export const VERSION = '0.1.0';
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

function materiaActual() {
  return MATERIAS.find((m) => m.id === state.settings.materia) || MATERIAS[0];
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
  if (est === 'visto' && !p.vistoEn) p.vistoEn = Date.now();
  if (est === 'aprendido') p.aprendidoEn = Date.now();
  state.progress[temaId] = p;
  save('progress');
}

function quizRatio(temaId, n = 6) {
  const h = state.history.filter((x) => x.temaId === temaId && (x.tipo === 'quiz' || x.tipo === 'oral')).slice(-n);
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
      <span class="chip ${online ? 'ok' : 'off'}">${online ? 'Offline listo' : 'Sin conexión'}</span>
      <button class="iconbtn" data-act="update" aria-label="${updateReady ? 'Actualizar: hay una versión nueva' : 'Buscar actualización'}">${I.refresh}${updateReady ? '<span class="dot"></span>' : ''}</button>
    </div>`;
  const titles = `<div class="t-left grow">
        ${top.kicker ? `<span class="t-kicker">${esc(top.kicker)}</span>` : ''}
        <h1 style="${top.small ? 'font-size:23px' : ''}">${esc(top.title)}</h1>
      </div>`;
  $('#topbar').classList.toggle('two', !!top.back);
  $('#topbar').innerHTML = top.back
    ? `<div class="row" style="justify-content:space-between;width:100%"><a class="back" href="${top.back}" aria-label="Volver">${I.back}</a>${actions}</div>${titles}`
    : `${titles}${actions}`;
}

function renderNav(route) {
  const base = route.split('/')[0];
  const map = { tema: 'temario', quiz: 'practicar', repaso: 'practicar', oral: 'practicar', feynman: 'practicar', cargar: 'mas', ajustes: 'mas', materia: 'mas' };
  const cur = map[base] || base;
  $('#tabbar').innerHTML = TABS.map((t) => `<a href="#/${t.r}" class="${cur === t.r ? 'on' : ''}">${t.i}${t.n}</a>`).join('');
  $('#sidebar').innerHTML = `<span class="brand">Studio</span>
    <nav>${TABS.map((t) => `<a href="#/${t.r}" class="${cur === t.r ? 'on' : ''}">${t.i}${t.r === 'mas' ? 'Material y ajustes' : t.n}</a>`).join('')}</nav>
    <div class="col">
      <span class="kicker" style="padding:0 10px">Materias</span>
      ${MATERIAS.map((m) => { const c = counts(m); return `<a href="#/temario" data-act="materia" data-id="${m.id}" style="padding:8px 10px;border-radius:10px;display:flex;flex-direction:column;gap:6px;${m.id === materiaActual()?.id ? 'background:var(--bg)' : ''}">
        <span style="font-size:14px;font-weight:600">${esc(m.nombre)}</span>
        <span class="pbar"><i style="width:${c.total ? (c.aprendido / c.total) * 100 : 0}%;background:var(--ok)"></i><i style="width:${c.total ? (c.visto / c.total) * 100 : 0}%;background:var(--accent)"></i></span></a>`; }).join('')}
    </div>`;
}

// ---------- Router ----------
let cleanup = null;
let session = null; // sesión de práctica en curso

async function route() {
  const hash = location.hash.replace(/^#\/?/, '') || 'hoy';
  const [name, ...rest] = hash.split('/');
  if (cleanup) { try { cleanup(); } catch (e) {} cleanup = null; }
  top = { kicker: '', title: '', back: null };
  const fn = ROUTES[name] || ROUTES.hoy;
  view.innerHTML = '';
  await fn(...rest.map(decodeURIComponent));
  renderTop();
  renderNav(hash);
  renderPlayer();
  window.scrollTo(0, 0);
}

// ---------- Vistas ----------
const ROUTES = {};

ROUTES.hoy = () => {
  const m = materiaActual();
  top = { kicker: fechaLarga(), title: 'Hoy' };
  if (!m) { view.innerHTML = `<div class="empty">No hay materias cargadas.</div>`; return; }
  const c = counts(m);
  const dias = diasHasta(m.examen?.fecha);
  const due = dueCards(m).slice(0, 40);
  const plan = [...temasDe(m)].sort((a, b) => prioridad(b) - prioridad(a)).slice(0, 4);
    view.innerHTML = `
    <section class="card dark col" style="gap:12px">
      <div class="row" style="justify-content:space-between">
        <span class="kicker">${esc(m.examen?.tipo === 'oral' ? 'Final oral' : 'Examen')}${dias !== null ? ` · ${dias > 1 ? `en ${dias} días` : dias === 1 ? 'mañana' : dias === 0 ? 'hoy' : 'ya pasó'}` : ''}</span>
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

    <section class="col" style="gap:8px">
      <span class="kicker">Para hoy, según tu avance</span>
      <div class="card" style="padding:4px 0">
        ${plan.map((t) => `<a class="topic" href="#/tema/${t.id}" style="border-top:none">${iconoTema(t)}<span class="tn">${esc(t.nombre)}</span>${aRepasar(t.id) ? '<span class="tag warn">A repasar</span>' : t.enApuntes === false ? '<span class="tag warn">Falta en apuntes</span>' : ''}</a>`).join('')}
      </div>
    </section>

    <div class="grid2">
      <a class="tile" href="#/quiz/rapido">${I.bolt}<b>Quiz rápido</b><span>5 preguntas</span></a>
      <a class="tile" href="#/oral/final">${I.clock}<b>Simulacro de final</b><span>Oral · 6 preguntas</span></a>
      <a class="tile" href="#/feynman">${I.mic}<b>Explicalo vos</b><span>Método Feynman</span></a>
      <a class="tile" href="#/cargar">${I.plus}<b>Cargar material</b><span>Word, PDF, audio, video</span></a>
    </div>

    <button class="card row" data-act="listen-review" style="text-align:left;padding:12px 14px">
      <span class="playbtn">${I.play}</span>
      <span class="col grow" style="gap:2px"><b style="font-size:14px">Escuchar un repaso de 20 min</b><span class="small muted">Temas flojos primero, con pausas para responder</span></span>
    </button>`;
};

ROUTES.temario = () => {
  const m = materiaActual();
  top = { kicker: m?.oficial || 'Temario', title: m?.nombre || 'Temario' };
  if (!m) { view.innerHTML = `<div class="empty">No hay materias.</div>`; return; }
  const filtro = sessionStorage.getItem('filtro') || 'todos';
  const open = JSON.parse(sessionStorage.getItem('open') || '{}');
  const c = counts(m);
  const pasa = (t) => filtro === 'todos' || (filtro === 'repasar' ? aRepasar(t.id) : filtro === 'falta' ? t.enApuntes === false : estado(t.id) === filtro);
  const F = [['todos', 'Todos'], ['repasar', `A repasar · ${c.repasar}`], ['pendiente', `Pendientes · ${c.pendiente}`], ['visto', `Vistos · ${c.visto}`], ['aprendido', `Aprendidos · ${c.aprendido}`], ['falta', 'Faltaban en apuntes']];
  view.innerHTML = `
    ${MATERIAS.length > 1 ? `<select data-act="pick-materia" aria-label="Materia">${MATERIAS.map((x) => `<option value="${x.id}" ${x.id === m.id ? 'selected' : ''}>${esc(x.nombre)}</option>`).join('')}</select>` : ''}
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
        ${isOpen ? ts.map((t) => `<a class="topic" href="#/tema/${t.id}">${iconoTema(t)}<span class="tn">${esc(t.nombre)}</span>${aRepasar(t.id) ? `<span class="tag warn">${Math.round((quizRatio(t.id) ?? 0) * 100)}% último</span>` : t.enApuntes === false && estado(t.id) === 'pendiente' ? '<span class="tag warn">Falta en apuntes</span>' : (state.extra[t.id] || []).length ? '<span class="tag acc">+ material</span>' : ''}</a>`).join('') : ''}
      </section>`;
    }).join('')}
    <p class="small muted" style="line-height:1.5">Vos marcás "aprendido". La app marca "visto" cuando leés el tema un rato o lo practicás, y avisa "a repasar" si fallás en un tema que tenías aprendido.</p>`;
};

ROUTES.tema = (id) => {
  const ref = TEMAS.get(id);
  if (!ref) { view.innerHTML = `<div class="empty">No encontré ese tema.</div>`; return; }
  const { tema: t, unidad: u } = ref;
  top = { kicker: `Unidad ${u.num} · ${u.nombre}`, title: t.nombre, back: '#/temario', small: t.nombre.length > 28 };
  const e = estado(id);
  const it = items(id);
  const extra = state.extra[id] || [];
  view.innerHTML = `
    <div class="seg" role="group" aria-label="Estado del tema">
      ${['pendiente', 'visto', 'aprendido'].map((v) => `<button data-act="estado" data-id="${id}" data-v="${v}" class="${e === v ? 'on' : ''}">${v[0].toUpperCase() + v.slice(1)}</button>`).join('')}
    </div>
    <div class="btnrow">
      <button class="btn dark sm" data-act="listen-tema" data-id="${id}">${I.play} Escuchar</button>
      ${it.quiz.length ? `<a class="btn ghost sm" href="#/quiz/tema/${id}">Quiz</a>` : ''}
      ${it.oral.length ? `<a class="btn ghost sm" href="#/oral/tema/${id}">Oral</a>` : ''}
      ${it.tarjetas.length ? `<a class="btn ghost sm" href="#/repaso/tema/${id}">Tarjetas</a>` : ''}
    </div>
    ${aRepasar(id) ? `<div class="chip warn" style="align-self:flex-start;height:auto;padding:8px 12px;white-space:normal">Lo tenías aprendido, pero tus últimas respuestas bajaron. Conviene repasarlo.</div>` : ''}
    <article class="col" style="gap:14px">
      ${(t.bloques || []).map(bloque).join('')}
      ${extra.map(bloqueExtra).join('')}
    </article>
    ${it.oral.length ? `<section class="col" style="gap:8px"><span class="kicker">Preguntas de oral probables</span>
      <div class="card" style="padding:4px 16px">${it.oral.map((o) => `<details class="check" style="display:block"><summary style="font-weight:500;cursor:pointer;list-style-position:outside">${esc(o.q)}</summary><ul style="margin:8px 0 0;padding-left:20px;color:var(--ink2);font-size:14px;line-height:1.5">${(o.guia || []).map((g) => `<li>${esc(g)}</li>`).join('')}</ul></details>`).join('')}</div></section>` : ''}
    <section class="card col" style="gap:10px">
      <span class="kicker">Con IA (necesita internet)</span>
      <div class="btnrow">
        <button class="btn ghost sm" data-act="ia-tema" data-id="${id}" data-modo="profundizar">Explicame mejor</button>
        <button class="btn ghost sm" data-act="ia-tema" data-id="${id}" data-modo="ejemplo">Dame un caso real</button>
        <button class="btn ghost sm" data-act="ia-tema" data-id="${id}" data-modo="preguntas">Más preguntas</button>
      </div>
      <div id="ia-out"></div>
    </section>`;
  // Marca "visto" después de 40 segundos de lectura.
  const tm = setTimeout(() => { if (estado(id) === 'pendiente') { setEstado(id, 'visto', true); toast('Tema marcado como visto'); route(); } }, 40000);
  cleanup = () => clearTimeout(tm);
};

function bloque(b) {
  if (b.src === 'ia') return `<section class="ia"><span class="ia-h">${I.sparkle.replace('width="22" height="22"', 'width="14" height="14"')} Completado por IA · verificar con la bibliografía</span><div class="prose">${md(b.md)}</div></section>`;
  return `<div class="col" style="gap:6px">${b.titulo ? `<span class="src">${esc(b.titulo)}</span>` : ''}<div class="prose">${md(b.md)}</div></div>`;
}
function bloqueExtra(b) {
  const lbl = b.src === 'material' ? `De tu material${b.origen ? ': ' + esc(b.origen) : ''}` : b.src === 'nota' ? 'Tu nota' : 'Agregado por IA';
  return `<section class="${b.src === 'ia' ? 'ia' : 'user-block'}"><div class="row" style="justify-content:space-between"><span class="${b.src === 'ia' ? 'ia-h' : 'src'}">${lbl}${b.titulo ? ' · ' + esc(b.titulo) : ''}</span><button class="btn ghost sm" style="height:32px;padding:0 10px;font-size:12px" data-act="del-extra" data-tema="${b.temaId}" data-id="${b.id}">Quitar</button></div><div class="prose">${md(b.md)}</div></section>`;
}

ROUTES.practicar = () => {
  const m = materiaActual();
  top = { kicker: m?.nombre || '', title: 'Practicar' };
  const due = dueCards(m);
  view.innerHTML = `
    <a class="card row" href="#/repaso"><span class="playbtn">${I.cards}</span><span class="col grow" style="gap:2px"><b>Repaso del día</b><span class="small muted">${due.length} tarjetas · repaso espaciado (FSRS)</span></span></a>
    <a class="card row" href="#/quiz/rapido"><span class="playbtn">${I.bolt}</span><span class="col grow" style="gap:2px"><b>Quiz rápido</b><span class="small muted">5 preguntas de opción múltiple, temas flojos primero</span></span></a>
    <a class="card row" href="#/oral/final"><span class="playbtn">${I.clock}</span><span class="col grow" style="gap:2px"><b>Simulacro de final oral</b><span class="small muted">6 preguntas de todas las unidades, con cronómetro</span></span></a>
    <a class="card row" href="#/oral/practica"><span class="playbtn">${I.q}</span><span class="col grow" style="gap:2px"><b>Práctica de oral</b><span class="small muted">Preguntas sueltas con puntos clave</span></span></a>
    <a class="card row" href="#/feynman"><span class="playbtn">${I.mic}</span><span class="col grow" style="gap:2px"><b>Explicalo vos</b><span class="small muted">Explicás un tema y ves qué te faltó</span></span></a>
    <section class="col" style="gap:8px"><span class="kicker">Por unidad</span>
      ${(m?.unidades || []).map((u) => `<div class="card row" style="padding:12px 14px"><span class="grow" style="font-weight:600">${esc(u.num)} · ${esc(u.nombre)}</span><a class="btn ghost sm" href="#/quiz/unidad/${u.id}">Quiz</a><a class="btn ghost sm" href="#/oral/unidad/${u.id}">Oral</a></div>`).join('')}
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
ROUTES.quiz = (modo, id) => {
  const m = materiaActual();
  if (!session || session.kind !== 'quiz' || session.key !== location.hash) {
    let pool = [];
    let temas = temasDe(m);
    if (modo === 'tema') temas = [TEMAS.get(id)?.tema].filter(Boolean);
    if (modo === 'unidad') temas = (m.unidades.find((u) => u.id === id)?.temas) || [];
    for (const t of temas) for (const q of items(t.id).quiz) pool.push({ ...q, temaId: t.id });
    const n = modo === 'tema' ? pool.length : modo === 'unidad' ? Math.min(10, pool.length) : 5;
    const list = modo === 'tema' ? shuffle(pool) : weightedPick(pool, n, (q) => {
      const last = state.history.filter((h) => h.itemId === q.id).slice(-1)[0];
      return (last ? (last.ok ? 0.4 : 2.5) : 1.5) * (1 + prioridad(TEMAS.get(q.temaId).tema) / 3);
    });
    session = { kind: 'quiz', key: location.hash, list, i: 0, picked: null, ok: 0, back: modo === 'tema' ? `#/tema/${id}` : '#/practicar' };
  }
  const s = session;
  top = { kicker: 'Quiz', title: modo === 'rapido' ? 'Quiz rápido' : modo === 'unidad' ? 'Quiz de la unidad' : 'Quiz del tema', back: s.back };
  if (!s.list.length) { view.innerHTML = `<div class="empty">No hay preguntas para esto todavía.</div>`; return; }
  if (s.i >= s.list.length) {
    const pct = Math.round((s.ok / s.list.length) * 100);
    view.innerHTML = `<div class="card col" style="gap:12px;text-align:center;padding:28px"><span class="kicker">Resultado</span><span class="timer">${s.ok}/${s.list.length}</span><p class="muted">${pct >= 80 ? 'Muy bien. Si se sostiene en otro día, marcá esos temas como aprendidos.' : 'Los temas que fallaste suben en la lista de "Para hoy".'}</p><div class="btnrow"><a class="btn ghost" href="${s.back}">Volver</a><button class="btn" data-act="again">Otra ronda</button></div></div>`;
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
    ${s.picked !== null ? `<div class="fb ${s.picked === q.ok ? 'good' : 'bad'}"><b style="font-size:15px">${s.picked === q.ok ? 'Correcto' : 'Era la ' + letters[q.ok]}</b><span>${esc(q.exp || '')}</span></div>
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
function segmentosTema(id, conPausas) {
  const ref = TEMAS.get(id);
  if (!ref) return [];
  const t = ref.tema;
  const segs = [{ text: `${t.nombre}.`, kind: 'titulo', pause: 0.6 }];
  for (const b of t.bloques || []) segs.push({ text: plain(b.md), kind: b.src === 'ia' ? 'ia' : 'texto', pause: 0.4 });
  for (const b of state.extra[id] || []) segs.push({ text: plain(b.md), kind: 'texto', pause: 0.4 });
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
  tts.setOptions({ voice: state.settings.voice, rate: state.settings.rate });
  tts.play(TEMAS.get(id).tema.nombre, segmentosTema(id, state.settings.pausas));
  setEstado(id, 'visto', true);
}

function escucharRepaso(min = 20) {
  const m = materiaActual();
  const orden = [...temasDe(m)].sort((a, b) => prioridad(b) - prioridad(a));
  const segs = [];
  let total = 0;
  const elegidos = [];
  for (const t of orden) {
    const mins = palabras(t.id) / 150 + (state.settings.pausas ? 0.6 : 0);
    if (total + mins > min && elegidos.length) break;
    total += mins;
    elegidos.push(t);
    segs.push(...segmentosTema(t.id, state.settings.pausas));
  }
  tts.setOptions({ voice: state.settings.voice, rate: state.settings.rate });
  tts.play(`Repaso: ${elegidos.length} temas`, segs);
  toast(`Repaso de ${elegidos.length} temas, unos ${Math.round(total)} minutos`);
}

ROUTES.escuchar = () => {
  const m = materiaActual();
  top = { kicker: m?.nombre || '', title: 'Escuchar' };
  const st = tts.status();
  const rates = [0.9, 1, 1.15, 1.3, 1.5];
  view.innerHTML = `
    ${!tts.supported() ? `<div class="empty">Este navegador no puede leer en voz alta.</div>` : ''}
    <section class="card listen col" style="gap:16px;padding:20px">
      <div class="col" style="gap:4px">
        <span class="kicker" style="color:#8E9BFF">${st.playing ? 'Reproduciendo · sin internet' : st.total ? 'En pausa' : 'Nada en reproducción'}</span>
        <span style="font-family:var(--head);font-size:22px;font-weight:600;line-height:1.2">${esc(st.title || 'Elegí un tema o armá un repaso')}</span>
        <span class="small muted" id="tts-line" style="min-height:36px;line-height:1.4">${esc(st.text ? (st.kind === 'pregunta' ? 'Pregunta: ' : '') + st.text.slice(0, 120) : '')}</span>
      </div>
      <div class="pbar" style="background:#2C3038"><i style="width:${st.total ? (st.idx / st.total) * 100 : 0}%;background:#8E9BFF"></i></div>
      <div class="row" style="justify-content:space-between">
        <button class="ctl" data-act="rate" aria-label="Velocidad">${String(state.settings.rate).replace('.', ',')}x</button>
        <button class="ctl" style="border:none;width:52px;height:52px" data-act="skip" data-n="-1" aria-label="Retroceder">${I.rew}</button>
        <button class="bigplay" data-act="tts-toggle" aria-label="${st.playing ? 'Pausar' : 'Reproducir'}">${st.playing ? I.pause : I.play}</button>
        <button class="ctl" style="border:none;width:52px;height:52px" data-act="skip" data-n="1" aria-label="Adelantar">${I.fwd}</button>
        <button class="ctl ${state.settings.pausas ? 'on' : ''}" data-act="pausas" aria-label="Pausas para responder">${I.q}</button>
      </div>
      <span class="small muted" style="line-height:1.45">Con las pausas activadas, el audio te hace preguntas y espera 12 segundos para que respondas en voz alta. Voz: ${esc(st.voice || 'la del sistema')}.</span>
    </section>
    <button class="btn block" data-act="listen-review">Armar repaso de 20 min</button>
    ${(m?.unidades || []).map((u) => `<section class="col" style="gap:0"><span class="kicker" style="padding:8px 0">${esc(u.num)} · ${esc(u.nombre)}</span>
      ${u.temas.map((t) => `<div class="qrow"><button class="playbtn" data-act="listen-tema" data-id="${t.id}" aria-label="Escuchar ${esc(t.nombre)}">${I.play}</button><span class="col grow" style="gap:2px"><span style="font-size:15px;font-weight:500">${esc(t.nombre)}</span><span class="small muted">${Math.max(1, Math.round(palabras(t.id) / 150 * (1 / (state.settings.rate || 1))))} min</span></span>${STATUS_ICON[estado(t.id)] || ''}</div>`).join('')}
    </section>`).join('')}
    <p class="small muted" style="line-height:1.5">Si la voz se corta al bloquear el iPhone, dejá la pantalla prendida mientras tanto. En la próxima versión vienen audios descargables con voz natural.</p>`;
  const off = tts.onChange(() => { if (location.hash.startsWith('#/escuchar')) ROUTES.escuchar(); });
  cleanup = off;
};

function renderPlayer() {
  const p = $('#player');
  const st = tts.status();
  const onListen = location.hash.startsWith('#/escuchar');
  if (!st.total || onListen) { p.hidden = true; return; }
  p.hidden = false;
  p.innerHTML = `<span class="mp-t">${esc(st.title)}</span><button data-act="tts-toggle" aria-label="${st.playing ? 'Pausar' : 'Reproducir'}">${st.playing ? I.pause : I.play}</button><button data-act="tts-stop" aria-label="Cerrar">${I.close}</button>`;
}
tts.onChange(renderPlayer);

// ---------- Más: material, ajustes, respaldo ----------
ROUTES.mas = () => {
  top = { kicker: `Studio v${VERSION}`, title: 'Más' };
  view.innerHTML = `
    <a class="card row" href="#/cargar"><span class="playbtn">${I.upload}</span><span class="col grow" style="gap:2px"><b>Cargar material</b><span class="small muted">Apuntes, PDF, Word, fotos, clases grabadas</span></span></a>
    <a class="card row" href="#/materia"><span class="playbtn">${I.book}</span><span class="col grow" style="gap:2px"><b>Nueva materia</b><span class="small muted">Pegá el temario y la IA lo ordena</span></span></a>
    <a class="card row" href="#/ajustes"><span class="playbtn">${I.gear}</span><span class="col grow" style="gap:2px"><b>Ajustes</b><span class="small muted">Clave de Gemini, voz, fecha del final</span></span></a>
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
    </section>
    <section class="card col" style="gap:10px">
      <b>Voz</b>
      <label class="lbl" for="voz">Voz para escuchar</label>
      <select id="voz" data-act="voice"><option value="">Automática (prioriza español rioplatense)</option>${vs.map((v) => `<option value="${esc(v.voiceURI)}" ${st.voice === v.voiceURI ? 'selected' : ''}>${esc(v.name)} · ${esc(v.lang)}</option>`).join('')}</select>
      <button class="btn ghost sm" data-act="speak" data-text="Hola. Esta es la voz que vas a escuchar en tus repasos.">${I.play} Probar voz</button>
      <p class="small muted" style="line-height:1.5">En iPhone podés bajar más voces en Ajustes › Accesibilidad › Contenido leído › Voces › Español.</p>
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
ROUTES.materia = () => {
  top = { kicker: 'Más', title: 'Nueva materia', back: '#/mas' };
  view.innerHTML = `
    <label class="lbl" for="nm-n">Nombre</label>
    <input id="nm-n" type="text" placeholder="Ej: Defensa de tesis">
    <label class="lbl" for="nm-f">Fecha del examen (opcional)</label>
    <input id="nm-f" type="date">
    <label class="lbl" for="nm-t">Temario o índice</label>
    <textarea id="nm-t" style="min-height:200px" placeholder="Pegá el programa, el índice de la tesis o una lista de temas. Sin IA: una línea por tema, y las líneas que empiezan con # son unidades."></textarea>
    <div class="btnrow">
      ${state.settings.geminiKey ? `<button class="btn" data-act="nm-ia">${I.sparkle} Ordenar con IA</button>` : ''}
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
  const propias = (await kv.get('materias')) || [];
  propias.push(mat);
  await kv.set('materias', propias);
  state.settings.materia = id; save('settings');
  await loadContent();
  toast('Materia creada. Cargá material para generar resúmenes y preguntas.');
  location.hash = '#/temario';
}

// ---------- IA sobre un tema ----------
async function iaTema(id, modo) {
  const out = $('#ia-out');
  const ref = TEMAS.get(id);
  const t = ref.tema;
  const base = (t.bloques || []).map((b) => b.md).join('\n\n') + '\n\n' + (state.extra[id] || []).map((b) => b.md).join('\n\n');
  out.innerHTML = `<div class="row small muted"><span class="spinner"></span><span>Pensando...</span></div>`;
  const pedidos = {
    profundizar: 'Explicá este tema de forma más clara y profunda que el resumen: la idea central, cómo se conecta con otros temas de la materia y los errores típicos al explicarlo en un oral. Markdown simple, máximo 350 palabras.',
    ejemplo: 'Dá un caso real y concreto de una empresa (preferentemente argentina o latinoamericana con operaciones internacionales) que ilustre este tema. Contá el caso y después marcá cómo se aplica cada concepto. Si no estás seguro de un dato, no lo inventes. Markdown simple, máximo 300 palabras.',
    preguntas: null,
  };
  try {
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
    (state.extra[id] = state.extra[id] || []).push({ id: bid, temaId: id, src: 'ia', titulo: modo === 'ejemplo' ? 'Caso real' : 'Explicación', md: txt, fecha: Date.now() });
    save('extra');
    route();
  } catch (e) { out.innerHTML = `<div class="small" style="color:#9A1B1B">${esc(e.message)}</div>`; }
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
  const base = (t.bloques || []).map((b) => b.md).join('\n\n');
  out.innerHTML = `<div class="row small muted"><span class="spinner"></span><span>Leyendo tu explicación...</span></div>`;
  try {
    const r = await G.generate(state.settings, { parts: [{ text: `Un alumno explicó el tema "${t.nombre}" con sus palabras (método Feynman). Material de referencia:\n${base}\n\nExplicación del alumno:\n${txt}\n\nDecile en markdown breve: qué entendió bien, qué conceptos faltaron, si hay errores, y una pregunta para que piense lo que no terminó de entender. En español rioplatense, directo.` }] });
    out.innerHTML = `<section class="ia"><span class="ia-h">Devolución de la IA</span><div class="prose">${md(r)}</div></section>`;
    setEstado(id, 'visto', true);
    record('feynman', id, null, true);
  } catch (e) { out.innerHTML = `<div class="small" style="color:#9A1B1B">${esc(e.message)}</div>`; }
}

// ---------- Eventos ----------
document.addEventListener('click', async (ev) => {
  const el = ev.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act;
  const s = session;
  switch (act) {
    case 'update': ev.preventDefault(); checkUpdate(); break;
    case 'materia': state.settings.materia = el.dataset.id; save('settings'); break;
    case 'filtro': sessionStorage.setItem('filtro', el.dataset.v); route(); break;
    case 'toggle-unit': { const o = JSON.parse(sessionStorage.getItem('open') || '{}'); o[el.dataset.id] = !o[el.dataset.id]; sessionStorage.setItem('open', JSON.stringify(o)); route(); break; }
    case 'estado': setEstado(el.dataset.id, el.dataset.v); if (el.dataset.v === 'aprendido') toast('Marcado como aprendido'); route(); break;
    case 'listen-tema': escucharTema(el.dataset.id); if (location.hash.startsWith('#/escuchar')) ROUTES.escuchar(); else renderPlayer(); break;
    case 'listen-review': escucharRepaso(20); location.hash = '#/escuchar'; break;
    case 'tts-toggle': tts.toggle(); break;
    case 'tts-stop': tts.stop(); break;
    case 'skip': tts.skip(+el.dataset.n); break;
    case 'rate': { const r = [0.9, 1, 1.15, 1.3, 1.5]; const i = r.indexOf(state.settings.rate); state.settings.rate = r[(i + 1) % r.length]; save('settings'); tts.setOptions({ rate: state.settings.rate }); ROUTES.escuchar(); break; }
    case 'pausas': state.settings.pausas = !state.settings.pausas; save('settings'); ROUTES.escuchar(); toast(state.settings.pausas ? 'Pausas para responder activadas' : 'Pausas desactivadas'); break;
    case 'speak': tts.setOptions({ voice: state.settings.voice, rate: state.settings.rate }); tts.play('Lectura', [{ text: el.dataset.text }]); break;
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
      record('quiz', q.temaId, q.id, ok); setEstado(q.temaId, 'visto', true); route();
    } break;
    case 'next': if (s) { s.i++; s.picked = null; route(); } break;
    case 'again': session = null; route(); break;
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
    case 'del-extra': { const l = state.extra[el.dataset.tema] || []; state.extra[el.dataset.tema] = l.filter((b) => b.id !== el.dataset.id); save('extra'); route(); break; }
    case 'export': {
      const blob = new Blob([JSON.stringify(exportBackup(), null, 1)], { type: 'application/json' });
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
    case 'nm-manual': crearMateria(false); break;
  }
});

document.addEventListener('change', async (ev) => {
  const el = ev.target;
  if (el.dataset.act === 'oral-check' && session) { session.checked[el.dataset.k] = el.checked; return; }
  if (el.dataset.act === 'voice') { state.settings.voice = el.value; save('settings'); tts.setOptions({ voice: el.value }); return; }
  if (el.dataset.act === 'pick-materia') { state.settings.materia = el.value; save('settings'); route(); return; }
  if (el.dataset.act === 'exam-date') {
    const m = materiaActual(); m.examen = { ...(m.examen || {}), fecha: el.value };
    const fechas = state.settings.fechas || {}; fechas[m.id] = el.value; state.settings.fechas = fechas; save('settings');
    toast('Fecha guardada'); return;
  }
  if (el.dataset.act === 'import' && el.files[0]) {
    try { await importBackup(JSON.parse(await el.files[0].text())); toast('Respaldo importado'); route(); }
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
  await loadContent();
  const fechas = state.settings.fechas || {};
  for (const m of MATERIAS) if (fechas[m.id]) m.examen = { ...(m.examen || {}), fecha: fechas[m.id] };
  if (!state.settings.materia && MATERIAS[0]) state.settings.materia = MATERIAS[0].id;
  tts.setOptions({ voice: state.settings.voice, rate: state.settings.rate });
  await route();
  registerSW();
})();
