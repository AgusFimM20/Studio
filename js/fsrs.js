// Repaso espaciado con FSRS-4.5 (pesos por defecto del algoritmo).
// Notas: 1 = Otra vez, 2 = Difícil, 3 = Bien, 4 = Fácil.
const W = [0.4872, 1.4003, 3.7145, 13.8206, 5.1618, 1.2298, 0.8975, 0.031, 1.6474, 0.1367, 1.0461, 2.1072, 0.0793, 0.3246, 1.587, 0.2272, 2.8755];
const DECAY = -0.5;
const FACTOR = 19 / 81;
const RETENTION = 0.9;
const DAY = 86400000;

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const d0 = (g) => clamp(W[4] - (g - 3) * W[5], 1, 10);

export function retrievability(card, now = Date.now()) {
  if (!card || !card.last) return 0;
  const t = Math.max(0, (now - card.last) / DAY);
  return Math.pow(1 + FACTOR * t / card.s, DECAY);
}

function interval(s) {
  const i = (s / FACTOR) * (Math.pow(RETENTION, 1 / DECAY) - 1);
  return clamp(i, 0.01, 365);
}

export function review(card, g, now = Date.now()) {
  let s, d;
  if (!card || !card.last) {
    s = W[g - 1];
    d = d0(g);
  } else {
    const r = retrievability(card, now);
    d = clamp(W[7] * d0(4) + (1 - W[7]) * (card.d - W[6] * (g - 3)), 1, 10);
    if (g === 1) {
      s = W[11] * Math.pow(card.d, -W[12]) * (Math.pow(card.s + 1, W[13]) - 1) * Math.exp(W[14] * (1 - r));
      s = Math.min(s, card.s);
    } else {
      const hard = g === 2 ? W[15] : 1;
      const easy = g === 4 ? W[16] : 1;
      s = card.s * (Math.exp(W[8]) * (11 - card.d) * Math.pow(card.s, -W[9]) * (Math.exp(W[10] * (1 - r)) - 1) * hard * easy + 1);
    }
  }
  // Fallar o dudar en el mismo día vuelve a mostrar la tarjeta pronto.
  let days = interval(s);
  if (g === 1) days = 10 / 1440;       // 10 minutos
  else if (g === 2 && (!card || !card.last)) days = 1 / 24; // 1 hora
  const reps = (card && card.reps || 0) + 1;
  const lapses = (card && card.lapses || 0) + (g === 1 ? 1 : 0);
  return { s, d, last: now, due: now + days * DAY, reps, lapses, lastGrade: g };
}

export function isDue(card, now = Date.now()) {
  return !card || !card.due || card.due <= now;
}

export function nextLabel(card, g, now = Date.now()) {
  const n = review(card, g, now);
  const mins = (n.due - now) / 60000;
  if (mins < 60) return `${Math.max(1, Math.round(mins))} min`;
  if (mins < 1440) return `${Math.round(mins / 60)} h`;
  const days = mins / 1440;
  if (days < 30) return `${Math.round(days)} d`;
  return `${Math.round(days / 30)} m`;
}
