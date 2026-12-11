// Gráficos de matrices y modelos (SVG). Se ven sin conexión y se adaptan al ancho.
const C = {
  ink: '#15171C', muted: '#5A606B', line: '#C9CDD5', soft: '#F2F3F6',
  blue: '#3346D3', blueS: '#E3E7FF', blueI: '#1F2D9E',
  green: '#0B6650', greenS: '#DDF0E8', amber: '#9A5200', amberS: '#FCEBD5', red: '#9A1B1B', redS: '#F8E1E1', dark: '#15171C',
};
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');

function T(x, y, txt, { size = 11, w = 600, fill = C.ink, anchor = 'middle', italic = false } = {}) {
  const lines = String(txt).split('\n');
  return lines.map((l, i) => `<text x="${x}" y="${y + i * (size + 3)}" font-size="${size}" font-weight="${w}" fill="${fill}" text-anchor="${anchor}" ${italic ? 'font-style="italic"' : ''}>${esc(l)}</text>`).join('');
}
function R(x, y, w, h, fill, stroke = 'none', r = 8) { return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${fill}" stroke="${stroke}" stroke-width="1.2"/>`; }
function cell(x, y, w, h, fill, title, sub, tcol = C.ink, scol = C.muted) {
  const n = String(title).split('\n').length;
  const blockH = n * 16 + (sub ? 16 : 0);
  const ty = y + h / 2 - blockH / 2 + 12;
  return R(x, y, w, h, fill) + T(x + w / 2, ty, title, { size: 13, w: 700, fill: tcol }) + (sub ? T(x + w / 2, ty + n * 16 + 2, sub, { size: 10, w: 500, fill: scol }) : '');
}
function arrowDef(id = 'ar', col = C.ink) { return `<defs><marker id="${id}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="${col}"/></marker></defs>`; }
function L(x1, y1, x2, y2, col = C.ink, id = 'ar', dash = '') { return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${col}" stroke-width="1.6" ${dash ? `stroke-dasharray="${dash}"` : ''} marker-end="url(#${id})"/>`; }
function svg(w, h, body, label) { return `<svg viewBox="0 0 ${w} ${h}" width="100%" role="img" aria-label="${esc(label)}" style="max-width:${Math.max(w, 420)}px;display:block;margin:0 auto;font-family:Inter,system-ui,sans-serif">${body}</svg>`; }

// Matriz 2x2 genérica con ejes
function m2(label, { yLab, xLab, yHi, yLo, xL, xR, cells }) {
  const ox = 46, oy = 10, s = 150, g = 6;
  let b = arrowDef();
  b += T(14, oy + s + g / 2, yLab, { size: 10, w: 600, fill: C.muted }).replace(/<text /, `<text transform="rotate(-90 14 ${oy + s + g / 2})" `);
  b += T(ox - 6, oy + 14, yHi, { size: 9, w: 600, fill: C.muted, anchor: 'end' }) + T(ox - 6, oy + 2 * s + g - 4, yLo, { size: 9, w: 600, fill: C.muted, anchor: 'end' });
  cells.forEach((c, i) => { const x = ox + (i % 2) * (s + g); const y = oy + Math.floor(i / 2) * (s + g); b += cell(x, y, s, s, c[0], c[1], c[2], c[3], c[4]); });
  const by = oy + 2 * s + g + 16;
  b += T(ox + s / 2, by, xL, { size: 9, w: 600, fill: C.muted }) + T(ox + s * 1.5 + g, by, xR, { size: 9, w: 600, fill: C.muted });
  b += T(ox + s + g / 2, by + 16, xLab, { size: 10, w: 600, fill: C.muted });
  return svg(ox + 2 * s + g + 6, by + 24, b, label);
}

export const DIAGRAMS = {
  bcg: {
    titulo: 'Matriz BCG',
    uso: 'Para qué se usa: decidir en qué negocios o productos de la cartera invertir, mantener o desinvertir, mirando cuánto crece su mercado y qué participación tiene la empresa.',
    svg: () => m2('Matriz BCG', { yLab: 'Crecimiento del mercado', xLab: 'Participación relativa de mercado', yHi: 'Alto', yLo: 'Bajo', xL: 'Alta', xR: 'Baja',
      cells: [[C.blueS, 'Estrella', 'invertir para sostener', C.blueI], [C.amberS, 'Interrogante', 'invertir o abandonar', C.amber], [C.greenS, 'Vaca lechera', 'ordeñar: genera caja', C.green], [C.redS, 'Perro', 'cosechar o desinvertir', C.red]] }),
  },
  ciclo: {
    titulo: 'Ciclo de vida y BCG',
    uso: 'Para qué se usa: anticipar qué estrategia conviene según la etapa del producto o del sector. En la BCG, el producto suele pasar de interrogante a estrella, a vaca y a perro.',
    svg: () => {
      let b = arrowDef();
      b += `<path d="M20 170 C 70 168, 90 60, 150 40 S 250 30, 290 70 S 330 150, 350 165" fill="none" stroke="${C.blue}" stroke-width="3"/>`;
      b += L(20, 180, 360, 180, C.muted) + L(20, 180, 20, 12, C.muted);
      const ph = [[55, 'Introducción', 'Interrogante'], [130, 'Crecimiento', 'Estrella'], [225, 'Madurez', 'Vaca'], [315, 'Declive', 'Perro']];
      ph.forEach(([x, a, c], i) => { b += T(x, 198, a, { size: 10, w: 700 }) + T(x, 212, c, { size: 10, w: 500, fill: C.muted }); if (i) b += `<line x1="${x - 45}" y1="20" x2="${x - 45}" y2="178" stroke="${C.line}" stroke-dasharray="3 3"/>`; });
      b += T(26, 16, 'Ventas', { size: 9, fill: C.muted, anchor: 'start' });
      return svg(370, 220, b, 'Ciclo de vida del producto y BCG');
    },
  },
  ge: {
    titulo: 'Matriz GE-McKinsey',
    uso: 'Para qué se usa: priorizar inversiones entre negocios o mercados con varios factores ponderados, más completa que la BCG.',
    svg: () => {
      const ox = 50, oy = 10, s = 96, g = 4; let b = '';
      const z = [[0, 0, 0], [0, 0, 1], [0, 1, 2], [0, 1, 2], [1, 2, 2]];
      const zone = (r, c) => (r + c <= 1 ? 0 : r + c === 2 ? 1 : 2);
      const fill = [C.greenS, C.amberS, C.redS], tc = [C.green, C.amber, C.red], name = ['Invertir\ny crecer', 'Selectividad', 'Cosechar o\ndesinvertir'];
      for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) { const zz = zone(r, c); b += R(ox + c * (s + g), oy + r * (s + g), s, s, fill[zz]) + T(ox + c * (s + g) + s / 2, oy + r * (s + g) + s / 2 - 4, name[zz], { size: 10, w: 700, fill: tc[zz] }); }
      ['Alto', 'Medio', 'Bajo'].forEach((t, i) => { b += T(ox - 6, oy + i * (s + g) + s / 2 + 4, t, { size: 9, fill: C.muted, anchor: 'end' }); });
      ['Fuerte', 'Media', 'Débil'].forEach((t, i) => { b += T(ox + i * (s + g) + s / 2, oy + 3 * (s + g) + 12, t, { size: 9, fill: C.muted }); });
      b += T(14, oy + 150, 'Atractivo del mercado', { size: 10, fill: C.muted }).replace(/<text /, `<text transform="rotate(-90 14 ${oy + 150})" `);
      b += T(ox + 150, oy + 3 * (s + g) + 30, 'Posición competitiva (fortaleza del negocio)', { size: 10, fill: C.muted });
      void z; return svg(ox + 3 * (s + g) + 4, oy + 3 * (s + g) + 38, b, 'Matriz GE-McKinsey');
    },
  },
  ansoff: {
    titulo: 'Matriz de Ansoff',
    uso: 'Para qué se usa: elegir por dónde crecer combinando productos y mercados actuales o nuevos, y ver cuánto riesgo implica cada camino.',
    svg: () => m2('Matriz de Ansoff', { yLab: 'Mercados', xLab: 'Productos', yHi: 'Actuales', yLo: 'Nuevos', xL: 'Actuales', xR: 'Nuevos',
      cells: [[C.greenS, 'Penetración', 'menor riesgo', C.green], [C.blueS, 'Desarrollo\nde producto', '', C.blueI], [C.blueS, 'Desarrollo\nde mercado', 'ej.: exportar', C.blueI], [C.redS, 'Diversificación', 'mayor riesgo', C.red]] }),
  },
  mendelow: {
    titulo: 'Matriz de poder e interés',
    uso: 'Para qué se usa: decidir cómo gestionar y comunicarse con cada actor de interés según su poder sobre el proyecto y su interés en él.',
    svg: () => m2('Matriz de poder e interés', { yLab: 'Poder', xLab: 'Interés', yHi: 'Alto', yLo: 'Bajo', xL: 'Bajo', xR: 'Alto',
      cells: [[C.amberS, 'Latentes', 'mantener satisfechos', C.amber], [C.dark, 'Promotores', 'gestionar de cerca', '#FFFFFF', '#D5D9E0'], [C.soft, 'Apáticos', 'monitorear', C.ink], [C.blueS, 'Informados', 'mantener informados', C.blueI]] }),
  },
  salience: {
    titulo: 'Modelo de prominencia (Mitchell, Agle y Wood)',
    uso: 'Para qué se usa: priorizar a qué stakeholders atender primero según cuántos atributos tienen: poder, legitimidad y urgencia.',
    svg: () => {
      let b = '';
      b += `<circle cx="140" cy="100" r="78" fill="${C.blue}" fill-opacity=".14" stroke="${C.blue}"/>`;
      b += `<circle cx="230" cy="100" r="78" fill="${C.green}" fill-opacity=".14" stroke="${C.green}"/>`;
      b += `<circle cx="185" cy="175" r="78" fill="${C.amber}" fill-opacity=".14" stroke="${C.amber}"/>`;
      b += T(105, 70, 'Poder', { size: 12, w: 700, fill: C.blueI }) + T(268, 70, 'Legitimidad', { size: 12, w: 700, fill: C.green }) + T(185, 240, 'Urgencia', { size: 12, w: 700, fill: C.amber });
      b += T(185, 82, 'Dominante', { size: 10, w: 600 }) + T(140, 160, 'Peligroso', { size: 10, w: 600 }) + T(232, 160, 'Dependiente', { size: 10, w: 600 });
      b += T(185, 128, 'Definitivo', { size: 11, w: 800 }) + T(185, 141, '(decisivo)', { size: 8.5, w: 500, fill: C.muted });
      b += T(100, 98, 'inactivo', { size: 9, w: 500, fill: C.muted }) + T(272, 98, 'discrecional', { size: 9, w: 500, fill: C.muted }) + T(185, 214, 'reclamante', { size: 9, w: 500, fill: C.muted });
      return svg(370, 262, b, 'Modelo de poder, legitimidad y urgencia');
    },
  },
  bowman: {
    titulo: 'Reloj estratégico de Bowman',
    uso: 'Para qué se usa: ubicar la propuesta de la empresa según el precio y el valor que percibe el cliente, y detectar posiciones que llevan al fracaso.',
    svg: () => {
      let b = arrowDef();
      const cx = 200, cy = 128, r = 80;
      b += `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${C.line}"/>`;
      b += L(cx, cy + r, cx, cy - r + 4, C.muted) + L(cx - r, cy, cx + r - 4, cy, C.muted);
      const pts = [[225, '1 Precio bajo,\nvalor bajo', C.green], [180, '2 Precio\nbajo', C.green], [135, '3 Híbrida', C.green], [90, '4 Diferenciación', C.blue], [45, '5 Diferenciación\nenfocada', C.blue], [0, '6 Precio alto,\nvalor estándar', C.red], [315, '7 Precio alto,\nvalor bajo', C.red], [270, '8 Valor bajo,\nprecio estándar', C.red]];
      pts.forEach(([deg, t, col]) => { const a = deg * Math.PI / 180; const x = cx + r * Math.cos(a), y = cy - r * Math.sin(a); b += `<circle cx="${x}" cy="${y}" r="6" fill="${col}"/>`; const lx = cx + (r + 12) * Math.cos(a), ly = cy - (r + 12) * Math.sin(a); const anc = Math.cos(a) > 0.3 ? 'start' : Math.cos(a) < -0.3 ? 'end' : 'middle'; const n = t.split('\n').length; const dy = Math.sin(a) < -0.3 ? 12 : Math.sin(a) > 0.3 ? -4 - (n - 1) * 12 : 4 - (n - 1) * 6; b += T(lx, ly + dy, t, { size: 9, w: 600, fill: col, anchor: anc }); });
      b += T(cx, 262, 'Eje vertical: valor percibido. Eje horizontal: precio.', { size: 9, w: 500, fill: C.muted }) + T(cx, 276, 'Verde: precio. Azul: diferenciación. Rojo: destinadas al fracaso.', { size: 9, w: 500, fill: C.muted });
      return svg(400, 284, b, 'Reloj de Bowman');
    },
  },
  bartlett: {
    titulo: 'Estrategias internacionales (Bartlett y Ghoshal)',
    uso: 'Para qué se usa: elegir la estrategia internacional según cuánta presión hay por bajar costos a escala global y cuánta por adaptarse a cada país.',
    svg: () => m2('Estrategias internacionales', { yLab: 'Presión por integración global', xLab: 'Presión por respuesta local', yHi: 'Alta', yLo: 'Baja', xL: 'Baja', xR: 'Alta',
      cells: [[C.blueS, 'Global', 'estandariza, escala', C.blueI], [C.dark, 'Transnacional', 'eficiencia + adaptación', '#FFFFFF', '#D5D9E0'], [C.soft, 'Internacional', 'exporta lo de casa', C.ink], [C.greenS, 'Multidoméstica', 'adapta a cada país', C.green]] }),
  },
  foda: {
    titulo: 'FODA cruzado',
    uso: 'Para qué se usa: pasar del diagnóstico a acciones, cruzando factores internos (fortalezas y debilidades) con externos (oportunidades y amenazas).',
    svg: () => {
      const ox = 104, oy = 40, s = 128, g = 6; let b = '';
      b += T(ox + s / 2, 26, 'Fortalezas', { size: 11, w: 700, fill: C.green }) + T(ox + s * 1.5 + g, 26, 'Debilidades', { size: 11, w: 700, fill: C.red });
      b += T(ox - 8, oy + s / 2 + 4, 'Oportunidades', { size: 11, w: 700, fill: C.blueI, anchor: 'end' }) + T(ox - 8, oy + s * 1.5 + g + 4, 'Amenazas', { size: 11, w: 700, fill: C.amber, anchor: 'end' });
      const c = [[C.greenS, 'FO', 'ofensivas: usar F\npara aprovechar O'], [C.blueS, 'DO', 'reorientación: superar\nD con las O'], [C.amberS, 'FA', 'defensivas: usar F\ncontra A'], [C.redS, 'DA', 'supervivencia: reducir\nD y evitar A']];
      c.forEach((x, i) => { const X = ox + (i % 2) * (s + g), Y = oy + Math.floor(i / 2) * (s + g); b += R(X, Y, s, s, x[0]) + T(X + s / 2, Y + 50, x[1], { size: 18, w: 800 }) + T(X + s / 2, Y + 78, x[2], { size: 9.5, w: 500, fill: C.muted }); });
      b += T(ox + s + g / 2, oy + 2 * s + g + 22, 'CAME: corregir D, afrontar A, mantener F, explotar O', { size: 9.5, w: 600, fill: C.muted });
      return svg(ox + 2 * s + g + 6, oy + 2 * s + g + 32, b, 'FODA cruzado');
    },
  },
  porter5: {
    titulo: 'Las 5 fuerzas de Porter',
    uso: 'Para qué se usa: medir qué tan atractivo y rentable es un sector antes de entrar o para decidir cómo posicionarse en él.',
    svg: () => {
      let b = arrowDef('ar5', C.muted);
      const box = (x, y, w, t, f, tc) => R(x - w / 2, y - 24, w, 48, f) + T(x, y - 2, t, { size: 10, w: 700, fill: tc });
      b += box(185, 130, 124, 'Rivalidad entre\ncompetidores', C.dark, '#FFFFFF');
      b += box(185, 34, 124, 'Nuevos\nentrantes', C.blueS, C.blueI) + box(185, 226, 124, 'Productos\nsustitutos', C.blueS, C.blueI);
      b += box(52, 130, 96, 'Poder de\nproveedores', C.amberS, C.amber) + box(318, 130, 96, 'Poder de\nclientes', C.amberS, C.amber);
      b += L(185, 60, 185, 103, C.muted, 'ar5') + L(185, 200, 185, 157, C.muted, 'ar5') + L(101, 130, 120, 130, C.muted, 'ar5') + L(269, 130, 250, 130, C.muted, 'ar5');
      return svg(370, 256, b, 'Cinco fuerzas de Porter');
    },
  },
  cadena: {
    titulo: 'Cadena de valor de Porter',
    uso: 'Para qué se usa: identificar en qué actividades la empresa genera valor o costos, y dónde puede lograr ventaja en costos o en diferenciación.',
    svg: () => {
      let b = '';
      const sup = ['Infraestructura de la empresa', 'Gestión de recursos humanos', 'Desarrollo de tecnología', 'Abastecimiento'];
      sup.forEach((t, i) => { b += R(10, 10 + i * 30, 290, 26, C.blueS, 'none', 5) + T(155, 27 + i * 30, t, { size: 10, w: 600, fill: C.blueI }); });
      const pri = ['Logística\nde entrada', 'Operaciones', 'Logística\nde salida', 'Marketing\ny ventas', 'Servicio\nposventa'];
      pri.forEach((t, i) => { b += R(10 + i * 58, 134, 54, 70, C.soft, 'none', 5) + T(37 + i * 58, 164, t, { size: 8.5, w: 600 }); });
      b += `<path d="M300 10 L355 107 L300 204 Z" fill="${C.greenS}"/>` + T(325, 112, 'Margen', { size: 10, w: 700, fill: C.green });
      b += T(155, 224, 'Arriba: actividades de apoyo. Abajo: actividades primarias.', { size: 9, w: 500, fill: C.muted });
      return svg(370, 232, b, 'Cadena de valor');
    },
  },
  vrio: {
    titulo: 'Análisis VRIO',
    uso: 'Para qué se usa: evaluar si un recurso o capacidad da ventaja competitiva y si esa ventaja es sostenible.',
    svg: () => {
      let b = arrowDef('arv', C.muted);
      const q = ['¿Valioso?', '¿Raro?', '¿Inimitable?', '¿Organizado?'];
      const res = [['Desventaja', C.redS, C.red], ['Paridad', C.soft, C.ink], ['Ventaja\ntemporal', C.amberS, C.amber], ['Ventaja no\naprovechada', C.amberS, C.amber]];
      q.forEach((t, i) => { const x = 14 + i * 88; b += R(x, 20, 76, 40, C.blueS) + T(x + 38, 44, t, { size: 10, w: 700, fill: C.blueI }); if (i < 3) b += L(x + 76, 40, x + 88, 40, C.muted, 'arv'); b += L(x + 38, 60, x + 38, 92, C.muted, 'arv') + T(x + 46, 80, 'no', { size: 9, fill: C.muted, anchor: 'start' }); b += R(x, 94, 76, 44, res[i][1]) + T(x + 38, 113, res[i][0], { size: 9, w: 700, fill: res[i][2] }); });
      b += L(342, 40, 352, 40, C.muted, 'arv');
      b += R(14, 160, 340, 40, C.greenS) + T(184, 184, 'Sí a las cuatro: ventaja competitiva sostenible', { size: 11, w: 700, fill: C.green });
      return svg(370, 210, b, 'Análisis VRIO');
    },
  },
  curvaS: {
    titulo: 'Curva S de la innovación',
    uso: 'Para qué se usa: ver en qué etapa está una tecnología y anticipar cuándo conviene saltar a la siguiente antes de quedar estancado.',
    svg: () => {
      let b = arrowDef();
      b += L(30, 190, 360, 190, C.muted) + L(30, 190, 30, 12, C.muted);
      b += `<path d="M34 182 C 110 180, 120 60, 190 50 S 250 36, 270 34" fill="none" stroke="${C.blue}" stroke-width="3"/>`;
      b += `<path d="M200 182 C 260 180, 270 90, 320 60 S 350 44, 358 42" fill="none" stroke="${C.green}" stroke-width="3" stroke-dasharray="6 4"/>`;
      b += T(70, 172, 'Inicial: I+D,\nbaja adopción', { size: 9, w: 600, anchor: 'middle' }) + T(130, 100, 'Crecimiento\nacelerado', { size: 9, w: 600 }) + T(230, 24, 'Madurez: saturación', { size: 9, w: 600 });
      b += T(330, 98, 'Nueva\ntecnología', { size: 9, w: 600, fill: C.green });
      b += T(195, 206, 'Esfuerzo o tiempo', { size: 9, fill: C.muted }) + T(36, 14, 'Desempeño', { size: 9, fill: C.muted, anchor: 'start' });
      return svg(370, 214, b, 'Curva S');
    },
  },
  niveles: {
    titulo: 'Niveles estratégicos',
    uso: 'Para qué se usa: ordenar las decisiones según quién las toma y qué alcance tienen, desde qué negocios tener hasta cómo trabaja cada área.',
    svg: () => {
      let b = '';
      b += `<path d="M185 10 L265 80 L105 80 Z" fill="${C.dark}"/>` + T(185, 64, 'Corporativo', { size: 11, w: 700, fill: '#FFFFFF' });
      b += `<path d="M103 84 L267 84 L327 150 L43 150 Z" fill="${C.blueS}"/>` + T(185, 114, 'Competitivo (de negocio)', { size: 11, w: 700, fill: C.blueI }) + T(185, 132, 'costos, diferenciación o enfoque', { size: 9, w: 500, fill: C.muted });
      b += `<path d="M41 154 L329 154 L360 214 L10 214 Z" fill="${C.soft}"/>` + T(185, 184, 'Funcional', { size: 11, w: 700 }) + T(185, 202, 'marketing, finanzas, producción, RR. HH.', { size: 9, w: 500, fill: C.muted });
      b += T(185, 36, '¿en qué', { size: 8, fill: '#D5D9E0' }) + T(185, 46, 'negocios?', { size: 8, fill: '#D5D9E0' });
      return svg(370, 222, b, 'Niveles estratégicos');
    },
  },
  proceso: {
    titulo: 'Proceso de gestión estratégica',
    uso: 'Para qué se usa: tener una secuencia ordenada para pasar de la misión a resultados medibles, y volver a ajustar con lo que muestra el control.',
    svg: () => {
      let b = arrowDef();
      const st = ['Misión y\nvisión', 'Objetivos\nSMART', 'Análisis\ninterno y externo', 'Plan\nestratégico', 'Implementación', 'Control'];
      st.forEach((t, i) => { const col = i % 3, row = Math.floor(i / 3); const x = 14 + (row ? 2 - col : col) * 120, y = 14 + row * 92; b += R(x, y, 104, 56, i === 5 ? C.greenS : C.blueS) + T(x + 52, y + 26, t, { size: 10, w: 700, fill: i === 5 ? C.green : C.blueI }); });
      b += L(118, 42, 132, 42) + L(238, 42, 252, 42) + L(306, 70, 306, 104) + L(252, 134, 238, 134) + L(132, 134, 118, 134);
      b += `<path d="M66 162 C 66 196, 10 196, 10 120 S 30 70, 40 72" fill="none" stroke="${C.muted}" stroke-dasharray="4 3" stroke-width="1.4" marker-end="url(#ar)"/>`;
      b += T(190, 198, 'El control retroalimenta todo el proceso', { size: 9, fill: C.muted });
      return svg(370, 206, b, 'Proceso de gestión estratégica');
    },
  },
  pestel: {
    titulo: 'PESTEL',
    uso: 'Para qué se usa: relevar los factores del entorno general que la empresa no controla, país por país, y convertirlos en oportunidades y amenazas.',
    svg: () => {
      let b = '';
      const f = [['P', 'Políticos'], ['E', 'Económicos'], ['S', 'Sociales'], ['T', 'Tecnológicos'], ['E', 'Ecológicos'], ['L', 'Legales']];
      f.forEach(([l, n], i) => { const x = 10 + (i % 3) * 118, y = 10 + Math.floor(i / 3) * 74; b += R(x, y, 110, 66, i % 2 ? C.blueS : C.soft) + T(x + 55, y + 32, l, { size: 22, w: 800, fill: C.blueI }) + T(x + 55, y + 52, n, { size: 10, w: 600, fill: C.muted }); });
      b += R(120, 162, 130, 30, C.dark) + T(185, 182, 'Empresa', { size: 11, w: 700, fill: '#FFFFFF' });
      return svg(370, 200, b, 'Análisis PESTEL');
    },
  },
  genericas: {
    titulo: 'Estrategias genéricas de Porter',
    uso: 'Para qué se usa: definir cómo va a competir un negocio: por costo, por diferenciación, o concentrado en un segmento.',
    svg: () => m2('Estrategias genéricas de Porter', { yLab: 'Ámbito competitivo', xLab: 'Fuente de la ventaja', yHi: 'Amplio', yLo: 'Estrecho', xL: 'Costo bajo', xR: 'Diferenciación',
      cells: [[C.greenS, 'Liderazgo\nen costos', '', C.green], [C.blueS, 'Diferenciación', '', C.blueI], [C.soft, 'Enfoque\nen costos', 'un segmento', C.ink], [C.soft, 'Enfoque en\ndiferenciación', 'un segmento', C.ink]] }),
  },
  estructuras: {
    titulo: 'Tipos de estructura',
    uso: 'Para qué se usa: elegir cómo organizar a la empresa para ejecutar la estrategia. La estructura sigue a la estrategia.',
    svg: () => {
      let b = '';
      const org = (ox, titulo, kids, col) => { let s = R(ox + 32, 26, 52, 22, C.dark, 'none', 5) + T(ox + 58, 41, 'Dirección', { size: 8, w: 700, fill: '#FFFFFF' }); s += `<line x1="${ox + 58}" y1="48" x2="${ox + 58}" y2="58" stroke="${C.muted}"/><line x1="${ox + 16}" y1="58" x2="${ox + 100}" y2="58" stroke="${C.muted}"/>`; kids.forEach((k, i) => { const x = ox + 2 + i * 40; s += `<line x1="${x + 14}" y1="58" x2="${x + 14}" y2="66" stroke="${C.muted}"/>` + R(x - 2, 66, 34, 34, col, 'none', 5) + T(x + 15, 86, k, { size: 7.5, w: 600 }); }); s += T(ox + 58, 14, titulo, { size: 10, w: 700 }); return s; };
      b += org(0, 'Funcional', ['Mkt', 'Prod', 'Fin'], C.soft);
      b += org(124, 'Divisional', ['Div A', 'Div B', 'Div C'], C.blueS);
      b += T(310, 14, 'Matricial', { size: 10, w: 700 });
      for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) b += R(266 + c * 30, 30 + r * 24, 26, 20, r === c ? C.amberS : C.soft, 'none', 4);
      b += T(310, 112, 'doble dependencia', { size: 8, fill: C.muted });
      b += T(58, 120, 'especialización;\ncoordinación lenta', { size: 8, fill: C.muted }) + T(182, 120, 'foco por mercado;\nduplica recursos', { size: 8, fill: C.muted });
      return svg(370, 140, b, 'Estructuras funcional, divisional y matricial');
    },
  },
  uppsala: {
    titulo: 'Modelo de Uppsala',
    uso: 'Para qué se usa: explicar y planificar una internacionalización gradual: más conocimiento del mercado, más compromiso, empezando por países cercanos.',
    svg: () => {
      let b = arrowDef();
      const st = ['Exportación\nesporádica', 'Agentes o\ndistribuidores', 'Filial\ncomercial', 'Filial\nproductiva'];
      st.forEach((t, i) => { const x = 8 + i * 90, y = 120 - i * 30; b += R(x, y, 82, 54, [C.soft, C.blueS, C.blueS, C.dark][i]) + T(x + 41, y + 24, t, { size: 9.5, w: 700, fill: i === 3 ? '#FFFFFF' : C.blueI }); if (i < 3) b += L(x + 82, y + 20, x + 92, y - 2); });
      b += L(14, 196, 356, 196, C.muted) + T(185, 212, 'Más conocimiento del mercado → más compromiso de recursos', { size: 9, w: 600, fill: C.muted });
      b += T(186, 24, 'Primero países de menor distancia psíquica', { size: 10, w: 700, fill: C.green });
      return svg(370, 220, b, 'Modelo de Uppsala');
    },
  },
  oli: {
    titulo: 'Paradigma OLI (Dunning)',
    uso: 'Para qué se usa: decidir si conviene exportar, licenciar o invertir directamente en otro país según las ventajas que se tengan.',
    svg: () => {
      let b = arrowDef('aro', C.muted);
      const q = [['O', '¿Ventaja de\npropiedad?'], ['L', '¿Ventaja de\nlocalización?'], ['I', '¿Conviene\ninternalizar?']];
      const out = [['No sale', C.soft, C.ink], ['Exportar', C.blueS, C.blueI], ['Licenciar o\nfranquiciar', C.amberS, C.amber]];
      q.forEach(([l, t], i) => { const x = 10 + i * 118; b += R(x, 16, 104, 56, C.blueS) + T(x + 18, 50, l, { size: 20, w: 800, fill: C.blueI }) + T(x + 64, 38, t, { size: 9, w: 600, fill: C.blueI }); if (i < 2) b += L(x + 104, 44, x + 118, 44, C.muted, 'aro') + T(x + 111, 38, 'sí', { size: 8, fill: C.muted }); b += L(x + 52, 72, x + 52, 104, C.muted, 'aro') + T(x + 60, 92, 'no', { size: 8, fill: C.muted, anchor: 'start' }) + R(x, 106, 104, 44, out[i][1]) + T(x + 52, 126, out[i][0], { size: 10, w: 700, fill: out[i][2] }); });
      b += L(358, 44, 358, 170, C.muted, 'aro') + T(364, 110, 'sí', { size: 8, fill: C.muted, anchor: 'start' });
      b += R(140, 172, 220, 40, C.greenS) + T(250, 197, 'O + L + I: inversión extranjera directa', { size: 10, w: 700, fill: C.green });
      return svg(376, 220, b, 'Paradigma OLI');
    },
  },
  atractividad: {
    titulo: 'Matriz de atractividad de países (ejemplo)',
    uso: 'Para qué se usa: comparar países candidatos con criterios ponderados y elegir a cuál entrar con un número, no solo con intuición.',
    svg: () => {
      let b = '';
      const rows = [['Criterio', 'Peso', 'Chile', 'México'], ['Tamaño de mercado', '40%', '3', '5'], ['Arancel / acuerdos', '30%', '5', '3'], ['Afinidad cultural', '30%', '5', '4'], ['Puntaje ponderado', '100%', '4,2', '4,1']];
      const cw = [150, 60, 70, 70];
      rows.forEach((r, i) => { let x = 10; const y = 10 + i * 34; r.forEach((c, j) => { const head = i === 0, last = i === rows.length - 1; b += R(x, y, cw[j] - 4, 30, head ? C.dark : last ? (j === 2 ? C.greenS : C.soft) : C.soft, 'none', 5) + T(x + (j ? (cw[j] - 4) / 2 : 8), y + 19, c, { size: 10, w: head || last ? 700 : 500, fill: head ? '#FFFFFF' : last && j === 2 ? C.green : C.ink, anchor: j ? 'middle' : 'start' }); x += cw[j]; }); });
      b += T(185, 196, 'Cada puntaje se multiplica por su peso y se suma.', { size: 9, fill: C.muted });
      return svg(370, 204, b, 'Matriz de atractividad de países');
    },
  },
  diamante: {
    titulo: 'Diamante de Porter',
    uso: 'Para qué se usa: explicar por qué un país genera empresas competitivas en ciertos sectores y evaluar el entorno nacional de una industria.',
    svg: () => {
      let b = '';
      const pts = [[185, 20], [345, 120], [185, 220], [25, 120]];
      b += `<path d="M185 40 L325 120 L185 200 L45 120 Z" fill="none" stroke="${C.line}" stroke-width="2"/>`;
      b += `<line x1="185" y1="40" x2="185" y2="200" stroke="${C.line}" stroke-dasharray="4 3"/><line x1="45" y1="120" x2="325" y2="120" stroke="${C.line}" stroke-dasharray="4 3"/>`;
      const box = (x, y, t, f, tc) => R(x - 72, y - 22, 144, 44, f) + T(x, y - 3, t, { size: 9.5, w: 700, fill: tc });
      b += box(185, 30, 'Estrategia, estructura\ny rivalidad', C.blueS, C.blueI) + box(185, 210, 'Sectores conexos\ny de apoyo', C.blueS, C.blueI);
      b += box(78, 120, 'Condiciones de\nlos factores', C.amberS, C.amber) + box(292, 120, 'Condiciones de\nla demanda', C.greenS, C.green);
      void pts; return svg(370, 240, b, 'Diamante de Porter');
    },
  },
  carroll: {
    titulo: 'Pirámide de Carroll',
    uso: 'Para qué se usa: ordenar las responsabilidades de la empresa, desde ser rentable hasta contribuir a la comunidad.',
    svg: () => {
      let b = '';
      const n = [['Filantrópicas', '', C.greenS, C.green], ['Éticas', 'obrar bien más allá de la ley', C.blueS, C.blueI], ['Legales', 'cumplir leyes y regulaciones', C.amberS, C.amber], ['Económicas', 'ser rentable: la base de todo', C.dark, '#FFFFFF']];
      const w = (y) => (y - 6) / 212 * 340;
      n.forEach(([t, sub, f, tc], i) => { const y0 = 6 + i * 53, y1 = y0 + 51; b += `<path d="M${185 - w(y0) / 2} ${y0} L${185 + w(y0) / 2} ${y0} L${185 + w(y1) / 2} ${y1} L${185 - w(y1) / 2} ${y1} Z" fill="${f}"/>`; b += T(185, y0 + (sub ? 26 : 40), t, { size: i ? 11 : 9.5, w: 700, fill: tc }) + (sub ? T(185, y0 + 41, sub, { size: 8.5, w: 500, fill: i === 3 ? '#D5D9E0' : C.muted }) : ''); });
      b += T(300, 40, 'buena ciudadanía', { size: 8.5, w: 500, fill: C.muted, anchor: 'start' }).replace('x="300"', 'x="232"');
      return svg(370, 222, b, 'Pirámide de Carroll');
    },
  },
  yoshino: {
    titulo: 'Tipos de alianza (Yoshino y Rangan)',
    uso: 'Para qué se usa: anticipar cuánto conflicto y cuánta coordinación va a exigir una alianza, y cuánto gobierno y protección del conocimiento hace falta.',
    svg: () => m2('Yoshino y Rangan', { yLab: 'Potencial de conflicto', xLab: 'Interacción organizativa', yHi: 'Alto', yLo: 'Bajo', xL: 'Baja', xR: 'Alta',
      cells: [[C.soft, 'Precompetitivas', 'sectores distintos,\nnueva tecnología', C.ink], [C.redS, 'Competitivas', 'entre rivales directos', C.red], [C.blueS, 'Procompetitivas', 'verticales: proveedores\no distribuidores', C.blueI], [C.greenS, 'No competitivas', 'mismo sector,\nno rivales', C.green]] }),
  },
  peng: {
    titulo: 'Triángulo estratégico de Peng',
    uso: 'Para qué se usa: analizar una estrategia internacional mirando a la vez la industria, los recursos propios y las instituciones de cada país.',
    svg: () => {
      let b = `<path d="M185 30 L330 200 L40 200 Z" fill="${C.soft}" stroke="${C.line}" stroke-width="2"/>`;
      b += R(115, 6, 140, 44, C.blueS) + T(185, 24, 'Condiciones de\nla industria', { size: 10, w: 700, fill: C.blueI });
      b += R(250, 180, 116, 44, C.greenS) + T(308, 198, 'Recursos y\ncapacidades', { size: 10, w: 700, fill: C.green });
      b += R(4, 180, 124, 44, C.amberS) + T(66, 198, 'Condiciones\ninstitucionales', { size: 10, w: 700, fill: C.amber });
      b += T(185, 140, 'Estrategia', { size: 12, w: 800 }) + T(185, 156, 'internacional', { size: 12, w: 800 });
      return svg(370, 230, b, 'Triángulo estratégico de Peng');
    },
  },
  modos: {
    titulo: 'Modos de entrada a mercados internacionales',
    uso: 'Para qué se usa: elegir cómo entrar a un país según cuánto control se quiere y cuánto riesgo y compromiso de recursos se puede asumir.',
    svg: () => {
      let b = arrowDef();
      const m = ['Exportación', 'Licencia', 'Franquicia', 'Contrato de\nproducción', 'Alianza', 'Joint venture', 'Adquisición', 'Greenfield'];
      m.forEach((t, i) => { const x = 10 + i * 44, h = 30 + i * 18, y = 200 - h; const f = i < 2 ? C.greenS : i < 5 ? C.blueS : i < 6 ? C.amberS : C.redS; b += R(x, y, 40, h, f, 'none', 5); b += `<text transform="translate(${x + 24} ${196}) rotate(-90)" font-size="9" font-weight="700" fill="${C.ink}">${t.replace('\n', ' ')}</text>`; });
      b += L(10, 214, 360, 214, C.muted) + T(185, 230, 'Más compromiso de recursos, control y riesgo →', { size: 9.5, w: 600, fill: C.muted });
      return svg(370, 238, b, 'Modos de entrada');
    },
  },

  canvas: {
    titulo: 'Modelo Canvas (9 bloques)',
    uso: 'Para qué se usa: describir, diseñar o comparar un modelo de negocio en una sola hoja. Se empieza por los segmentos de clientes.',
    svg: () => {
      let b = '';
      const c = (x, y, w, h, t, n, f, tc) => { const L = t.split('\n').length; const ty = y + h / 2 - (L * 12 + 12) / 2 + 10; return R(x, y, w, h, f, 'none', 6) + T(x + w / 2, ty, t, { size: 9, w: 700, fill: tc }) + T(x + w / 2, ty + L * 12 + 2, n, { size: 8, w: 600, fill: tc === '#FFFFFF' ? '#D5D9E0' : C.muted }); };
      const W = 68, G = 3;
      b += c(4, 4, W, 150, 'Socios\nclave', '8', C.soft, C.ink);
      b += c(4 + W + G, 4, W, 73, 'Actividades\nclave', '7', C.soft, C.ink);
      b += c(4 + W + G, 81, W, 73, 'Recursos\nclave', '6', C.soft, C.ink);
      b += c(4 + 2 * (W + G), 4, W, 150, 'Propuesta\nde valor', '2', C.dark, '#FFFFFF');
      b += c(4 + 3 * (W + G), 4, W, 73, 'Relación\ncon clientes', '4', C.blueS, C.blueI);
      b += c(4 + 3 * (W + G), 81, W, 73, 'Canales', '3', C.blueS, C.blueI);
      b += c(4 + 4 * (W + G), 4, W, 150, 'Segmentos\nde clientes', '1 · inicio', C.greenS, C.green);
      b += c(4, 158, 2.5 * W + 2 * G, 46, 'Estructura de costos', '9', C.amberS, C.amber);
      b += c(4 + 2.5 * W + 3 * G, 158, 2.5 * W + G, 46, 'Fuentes de ingresos', '5', C.greenS, C.green);
      b += T(90, 222, 'Eficiencia y operación', { size: 9, w: 600, fill: C.muted }) + T(290, 222, 'Valor y mercado', { size: 9, w: 600, fill: C.muted });
      return svg(366, 230, b, 'Modelo Canvas');
    },
  },

  bsc: {
    titulo: 'Balanced Scorecard (Kaplan y Norton)',
    uso: 'Para qué se usa: traducir la estrategia en objetivos e indicadores equilibrados y controlar si se avanza, viendo la cadena causa y efecto.',
    svg: () => {
      let b = arrowDef();
      const p = [['Financiera', '¿cómo nos ven los accionistas?', C.greenS, C.green], ['Clientes', '¿cómo nos ven los clientes?', C.blueS, C.blueI], ['Procesos internos', '¿en qué ser excelentes?', C.amberS, C.amber], ['Aprendizaje y crecimiento', '¿cómo seguir mejorando?', C.soft, C.ink]];
      p.forEach(([t, s, f, c], i) => { const y = 8 + i * 52; b += R(70, y, 290, 44, f) + T(215, y + 19, t, { size: 11, w: 700, fill: c }) + T(215, y + 34, s, { size: 9, w: 500, fill: C.muted }); });
      b += L(40, 200, 40, 20) + T(26, 110, 'causa y efecto', { size: 9, fill: C.muted }).replace(/<text /, '<text transform="rotate(-90 26 110)" ');
      return svg(370, 218, b, 'Balanced Scorecard');
    },
  },
  control: {
    titulo: 'Proceso de control',
    uso: 'Para qué se usa: detectar desvíos a tiempo comparando lo real con lo planeado, y corregir.',
    svg: () => {
      let b = arrowDef();
      const st = [['Fijar\nestándares', 185, 30], ['Medir el\ndesempeño', 315, 110], ['Comparar y\ndetectar desvíos', 185, 190], ['Corregir', 55, 110]];
      st.forEach(([t, x, y], i) => { b += R(x - 55, y - 24, 110, 48, i === 3 ? C.greenS : C.blueS) + T(x, y - 2, t, { size: 10, w: 700, fill: i === 3 ? C.green : C.blueI }); });
      b += L(242, 42, 290, 84) + L(290, 136, 242, 178) + L(128, 178, 80, 136) + L(80, 84, 128, 42);
      return svg(370, 222, b, 'Proceso de control');
    },
  },
};

export function renderDiagram(id) {
  const d = DIAGRAMS[id];
  if (!d) return '';
  return `<figure class="diagram"><figcaption class="src">${esc(d.titulo)}</figcaption>${d.svg()}<p class="uso">${esc(d.uso)}</p></figure>`;
}
