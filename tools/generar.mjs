// Generador en la nube: corre en GitHub Actions cada 10 minutos.
// Busca en Supabase los temas sin contenido de tus materias, los genera con Gemini
// y los guarda en tus datos. La app los recibe en la próxima sincronización.
// Necesita tres secretos del repositorio: GEMINI_API_KEY, SUPABASE_URL y SUPABASE_SERVICE_KEY.

const GK = (process.env.GEMINI_API_KEY || '').trim();
// Acepta la URL del proyecto, la del panel o solo el código del proyecto.
function normalizarSB(x) {
  x = String(x || '').trim().replace(/^["'<\s]+|["'>\s]+$/g, '');
  const panel = x.match(/supabase\.com\/dashboard\/project\/([a-z0-9]+)/i);
  if (panel) return `https://${panel[1]}.supabase.co`;
  if (/^[a-z0-9]{15,30}$/i.test(x)) return `https://${x}.supabase.co`;
  if (!/^https?:\/\//i.test(x)) x = 'https://' + x;
  try { const u = new URL(x); return `${u.protocol}//${u.host}`; } catch (e) { return x; }
}
const SB = normalizarSB(process.env.SUPABASE_URL);
const SK = (process.env.SUPABASE_SERVICE_KEY || '').trim();
const GB = process.env.GEMINI_BASE || 'https://generativelanguage.googleapis.com';
const MAX_PEDIDOS = +process.env.MAX_PEDIDOS || 8; // pedidos a Gemini por ejecución
const POR_PEDIDO = 4; // temas por pedido

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// Nunca se imprime nada de los secretos: los registros de un repositorio público se ven.
const rawSB = String(process.env.SUPABASE_URL || '');
if (/sb_secret_|sb_publishable_|^\s*eyJ/.test(rawSB)) { console.error('El secreto SUPABASE_URL tiene una clave en vez de la dirección del proyecto. Tiene que ser del estilo https://codigo.supabase.co'); process.exit(1); }
if (SB && !/^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(SB)) { console.error('El secreto SUPABASE_URL no tiene el formato https://codigo.supabase.co'); process.exit(1); }
if (SK && !/^(sb_secret_|eyJ)/.test(SK)) { console.error('El secreto SUPABASE_SERVICE_KEY no parece la clave secreta de Supabase (empieza con sb_secret_ o eyJ).'); process.exit(1); }
if (!GK || !SB || !SK) {
  log('Faltan secretos (GEMINI_API_KEY, SUPABASE_URL o SUPABASE_SERVICE_KEY). No hago nada.');
  process.exit(0);
}

// ---------- Supabase (REST) ----------
const sbHeaders = { apikey: SK, 'Content-Type': 'application/json', ...(SK.startsWith('eyJ') ? { Authorization: 'Bearer ' + SK } : {}) };
async function sbGet(query) {
  const r = await fetch(`${SB}/rest/v1/studio_data?${query}`, { headers: sbHeaders });
  if (!r.ok) throw new Error(`Supabase ${r.status}: ${await r.text()}`);
  return r.json();
}
async function sbPatch(userId, updatedAt, data) {
  const q = `user_id=eq.${userId}&updated_at=eq.${encodeURIComponent(updatedAt)}`;
  const r = await fetch(`${SB}/rest/v1/studio_data?${q}`, {
    method: 'PATCH', headers: { ...sbHeaders, Prefer: 'return=representation' },
    body: JSON.stringify({ data, updated_at: new Date().toISOString() }),
  });
  if (!r.ok) throw new Error(`Supabase ${r.status}: ${await r.text()}`);
  return (await r.json()).length > 0;
}

// ---------- Gemini ----------
class Cuota extends Error {}
async function gemini(path, body) {
  for (let i = 0; i < 5; i++) {
    const r = await fetch(GB + path, {
      method: body ? 'POST' : 'GET', headers: { 'x-goog-api-key': GK, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
    });
    if (r.ok) return r.json();
    let j = {}; try { j = await r.json(); } catch (e) {}
    const msg = j.error?.message || r.statusText;
    if (r.status === 429 && /per day|PerDay|daily/i.test(JSON.stringify(j))) throw new Cuota('Se terminó el cupo diario gratis de Gemini.');
    if ([429, 500, 503].includes(r.status) && i < 4) {
      let wait = 20000 * (i + 1);
      for (const d of j.error?.details || []) if (d.retryDelay) wait = (parseFloat(d.retryDelay) + 1) * 1000;
      log(`Gemini ${r.status}, espero ${Math.round(wait / 1000)} s`);
      await sleep(Math.min(wait, 70000));
      continue;
    }
    throw new Error(`Gemini ${r.status}: ${msg}`);
  }
}
// Modelos flash disponibles, del más nuevo al más viejo. Cada modelo tiene su propio cupo diario gratis.
async function listarModelos() {
  let n = [];
  try {
    const d = await gemini('/v1beta/models?pageSize=200');
    n = (d.models || []).filter((m) => (m.supportedGenerationMethods || []).includes('generateContent')).map((m) => m.name.replace('models/', ''))
      .filter((x) => /^gemini-[\d.]+-flash(-lite)?$/.test(x));
  } catch (e) {}
  const ver = (x) => parseFloat(x.split('-')[1]);
  n.sort((a, b) => (a.includes('lite') ? 1 : 0) - (b.includes('lite') ? 1 : 0) || ver(b) - ver(a));
  for (const f of ['gemini-2.5-flash', 'gemini-2.5-flash-lite']) if (!n.includes(f)) n.push(f);
  return n;
}
function parseJSON(t) {
  t = String(t).trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/, '');
  try { return JSON.parse(t); } catch (e) { const a = t.indexOf('{'), b = t.lastIndexOf('}'); return JSON.parse(t.slice(a, b + 1)); }
}

// ---------- Contenido (mismo pedido que la app) ----------
const FORMATO_TEMA = `{"md": "resumen en markdown simple: primero la idea central en dos o tres oraciones, después los conceptos clave con definiciones, para qué sirve en la práctica y un ejemplo concreto. Entre 250 y 450 palabras.", "tarjetas": [{"f": "pregunta corta", "b": "respuesta"}], "quiz": [{"q": "pregunta", "ops": ["A","B","C","D"], "ok": 0, "exp": "por qué"}], "oral": [{"q": "pregunta para explicar en voz alta", "guia": ["punto clave"]}]}`;
function ctxMateria(m) {
  const auto = m.tipo === 'autodidacta';
  return `${auto ? `Estoy aprendiendo por mi cuenta: "${m.nombre}". ${m.objetivo ? 'Mi objetivo: ' + m.objetivo + '. ' : ''}${m.nivel ? 'Mi nivel: ' + m.nivel + '.' : ''}` : `Materia universitaria: "${m.nombre}".`}
Temario completo, para contexto:
${m.unidades.map((u) => `${u.num}. ${u.nombre}: ${u.temas.map((x) => x.nombre).join('; ')}`).join('\n')}`;
}
async function generarLote(modelo, m, lote) {
  const texto = `${ctxMateria(m)}

Prepará estos ${lote.length} temas, cada uno por separado:
${lote.map(({ t, u }, k) => `${k + 1}. id "${t.id}": "${t.nombre}" (unidad ${u.num}: ${u.nombre})`).join('\n')}
Devolvé SOLO JSON: {"temas": [{"id": "el id del tema", ...el resto con este formato: ${FORMATO_TEMA}}]}
Uno por tema, en el mismo orden. Para cada tema: entre 3 y 5 tarjetas, 2 o 3 de quiz y 1 o 2 de oral. No repitas entre temas lo que ya explicaste en otro. Español rioplatense, sin relleno. Si no estás seguro de un dato, no lo pongas.`;
  const d = await gemini(`/v1beta/models/${modelo}:generateContent`, { contents: [{ role: 'user', parts: [{ text: texto }] }], generationConfig: { temperature: 0.4, responseMimeType: 'application/json' } });
  const txt = ((d.candidates || [])[0]?.content?.parts || []).map((p) => p.text || '').join('');
  const r = parseJSON(txt);
  const lista = Array.isArray(r) ? r : r.temas || [];
  return lote.map(({ t }, k) => ({ id: t.id, r: lista.find((y) => y && y.id === t.id) || lista[k] })).filter((x) => x.r && x.r.md);
}

const vacio = (data, t) => !(t.bloques || []).length && !t.texto && !((data.extra || {})[t.id] || []).length;
function pendientes(data) {
  const tomb = data.tomb || {};
  const estados = data.prefs?.matEstado || {};
  const out = [];
  for (const m of data.materias || []) {
    if (tomb[m.id] || ['aprobada', 'archivada'].includes(estados[m.id]?.e)) continue;
    for (const u of m.unidades || []) {
      const ts = (u.temas || []).filter((t) => vacio(data, t));
      for (let i = 0; i < ts.length; i += POR_PEDIDO) out.push({ m, lote: ts.slice(i, i + POR_PEDIDO).map((t) => ({ t, u })) });
    }
  }
  return out;
}
function aplicar(data, id, r) {
  const bid = 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  data.extra = data.extra || {}; data.extraItems = data.extraItems || {};
  data.extra[id] = [{ id: bid, temaId: id, src: 'ia', titulo: 'Primer resumen', md: r.md, fecha: Date.now(), nube: true }];
  const x = data.extraItems[id] = data.extraItems[id] || { tarjetas: [], quiz: [], oral: [] };
  for (const k of ['tarjetas', 'quiz', 'oral']) x[k] = x[k] || [];
  (r.tarjetas || []).forEach((c, i) => x.tarjetas.push({ f: c.f, b: c.b, id: `${id}:${bid}t${i}` }));
  (r.quiz || []).forEach((c, i) => { if (Array.isArray(c.ops) && c.ops.length >= 2) x.quiz.push({ q: c.q, ops: c.ops, ok: +c.ok || 0, exp: c.exp || '', id: `${id}:${bid}q${i}` }); });
  (r.oral || []).forEach((c, i) => x.oral.push({ q: c.q, guia: c.guia || [], id: `${id}:${bid}o${i}` }));
}
// Guarda sin pisar cambios hechos desde la app mientras tanto.
async function guardar(userId, resultados) {
  for (let i = 0; i < 6; i++) {
    const [row] = await sbGet(`select=data,updated_at&user_id=eq.${userId}`);
    if (!row) return 0;
    const data = row.data;
    const todos = new Map((data.materias || []).flatMap((m) => (m.unidades || []).flatMap((u) => u.temas || [])).map((t) => [t.id, t]));
    let n = 0;
    for (const { id, r } of resultados) { const t = todos.get(id); if (t && vacio(data, t)) { aplicar(data, id, r); n++; } }
    if (!n) return 0;
    if (await sbPatch(userId, row.updated_at, data)) return n;
    await sleep(1500);
  }
  throw new Error('No pude guardar: los datos cambiaron varias veces seguidas.');
}

// ---------- Principal ----------
let pedidos = 0;
try {
  const filas = await sbGet('select=user_id,data');
  const modelos = await listarModelos();
  log(`Modelos: ${modelos.join(', ')}. Cuentas: ${filas.length}.`);
  for (const f of filas) {
    const cola = pendientes(f.data || {});
    log(`Cuenta ${f.user_id.slice(0, 8)}: ${cola.reduce((a, x) => a + x.lote.length, 0)} temas sin contenido.`);
    for (const { m, lote } of cola) {
      if (pedidos >= MAX_PEDIDOS) break;
      pedidos++;
      try {
        let res;
        for (;;) {
          if (!modelos.length) throw new Cuota('Se terminó el cupo diario gratis de Gemini en todos los modelos.');
          try { res = await generarLote(modelos[0], m, lote); break; }
          catch (e) { if (!(e instanceof Cuota)) throw e; log(`${modelos[0]}: sin cupo diario, paso al siguiente modelo.`); modelos.shift(); }
        }
        const n = await guardar(f.user_id, res);
        log(`${m.nombre}: ${n} de ${lote.length} temas guardados (${lote.map((x) => x.t.nombre).join(', ')}).`);
      } catch (e) {
        if (e instanceof Cuota) throw e;
        log(`${m.nombre}: falló un lote: ${e.message}`);
      }
      await sleep(7000); // respetar el límite por minuto del plan gratis
    }
  }
  log(`Listo. Pedidos a Gemini: ${pedidos}.`);
} catch (e) {
  if (e instanceof Cuota) { log(e.message, 'Sigo en la próxima ejecución.'); process.exit(0); }
  const causa = e.cause ? ` (${e.cause.code || e.cause.message})` : '';
  console.error(e.message + causa);
  if (/fetch failed/.test(e.message)) console.error('No pude conectar con Supabase. Revisá el secreto SUPABASE_URL.');
  process.exit(1);
}
