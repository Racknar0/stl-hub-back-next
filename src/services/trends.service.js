// Tendencias para los textos automáticos de los reels.
// - Recolector: cada ~6 h guarda lo que está en tendencia en Google Trends, Pinterest Trends, YouTube (populares),
//   Bluesky y Mastodon (todas gratis o dentro de las APIs ya conectadas).
// - Calendario: fechas conocidas de antemano (Black Friday, Navidad, Halloween…), calculadas en código.
// - Ángulo: la IA decide, para un modelo concreto, qué tendencias encajan de verdad y escribe un "puente" creativo
//   con la tendencia más fuerte del día, que solo se usa como frase de enganche (nunca en títulos ni hashtags).
import { aiClient, available, shapes } from './aiProvider.service.js';
import { PrismaClient } from '@prisma/client';
import pinterestService from './pinterest.service.js';
import { mostPopular, searchRecent } from './youtube.service.js';

const prisma = new PrismaClient();
const COLLECT_EVERY_MS = 6 * 3600 * 1000;
const PER_SOURCE = 15;

// ---------- Fuentes ----------
const decodeXml = (s) => String(s || '').replace(/<!\[CDATA\[|\]\]>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();

/** Búsquedas del día en Google Trends (feed RSS público). */
export function parseGoogleTrendsRss(xml) {
  const items = String(xml || '').split('<item>').slice(1);
  return items.map((it) => {
    const term = decodeXml((it.match(/<title>([\s\S]*?)<\/title>/) || [])[1]);
    const traffic = Number(String((it.match(/<ht:approx_traffic>([\s\S]*?)<\/ht:approx_traffic>/) || [])[1] || '').replace(/[^\d]/g, '')) || null;
    return { term, score: traffic };
  }).filter(t => t.term);
}

async function fromGoogle() {
  const res = await fetch('https://trends.google.com/trending/rss?geo=US', { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; trends-reader)' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return parseGoogleTrendsRss(await res.text());
}

async function fromPinterest() {
  const list = await pinterestService.getTrendKeywords({ limit: 50 });
  return list.map(t => ({ term: t.keyword, score: t.growth != null ? Math.round(t.growth) : null }));
}

async function fromYoutube() {
  const [gaming, film, ent] = await Promise.all([
    mostPopular({ categoryId: '20' }).catch(() => []),
    mostPopular({ categoryId: '1' }).catch(() => []),
    mostPopular({ categoryId: '24' }).catch(() => []),
  ]);
  return [...gaming, ...film, ...ent].map(v => ({ term: v.title.slice(0, 190), score: Math.min(v.views, 2_000_000_000) }));
}

async function fromBluesky() {
  const res = await fetch('https://public.api.bsky.app/xrpc/app.bsky.unspecced.getTrendingTopics?limit=25');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return [...(data.topics || []), ...(data.suggested || [])].map((t, i) => ({ term: t.topic || t.displayName, score: 100 - i })).filter(t => t.term);
}

async function fromMastodon() {
  const res = await fetch('https://mastodon.social/api/v1/trends/tags?limit=20');
  const data = await res.json().catch(() => []);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (Array.isArray(data) ? data : []).map(t => ({
    term: `#${t.name}`,
    score: (t.history || []).slice(0, 2).reduce((s, h) => s + Number(h.uses || 0), 0),
  }));
}

const SOURCES = { google: fromGoogle, pinterest: fromPinterest, youtube: fromYoutube, bluesky: fromBluesky, mastodon: fromMastodon };

/** Recoge las tendencias de todas las fuentes (las que fallen se saltan) y las guarda juntas. */
export async function collectTrends() {
  const collectedAt = new Date();
  const summary = {};
  const rows = [];
  for (const [source, fn] of Object.entries(SOURCES)) {
    try {
      const list = (await fn()).filter(t => t.term).slice(0, 40);
      list.forEach(t => rows.push({ collectedAt, source, term: String(t.term).slice(0, 200), score: Number.isFinite(t.score) ? Math.round(t.score) : null }));
      summary[source] = list.length;
    } catch (e) {
      summary[source] = `error: ${e.message}`.slice(0, 120);
    }
  }
  if (rows.length) await prisma.trendTopic.createMany({ data: rows });
  // Se guardan solo 14 días
  await prisma.trendTopic.deleteMany({ where: { collectedAt: { lt: new Date(Date.now() - 14 * 86400000) } } }).catch(() => {});
  console.log('[TRENDS] Recogidas:', JSON.stringify(summary));
  return summary;
}

const ALERT_KEY = 'TRENDS_ALERT_AT';
const STALE_MS = 24 * 3600 * 1000;

/**
 * Si las fuentes llevan más de 24 h sin traer nada, crea una notificación en el dashboard (como mucho una al día).
 * `lastSummary` es el resultado de la última recogida, para decir qué fuente falló y por qué.
 */
export async function checkTrendsHealth(lastSummary = null) {
  const last = await prisma.trendTopic.findFirst({ orderBy: { collectedAt: 'desc' }, select: { collectedAt: true } });
  if (last && Date.now() - last.collectedAt.getTime() < STALE_MS) return false;
  const alert = await prisma.systemSetting.findUnique({ where: { key: ALERT_KEY } }).catch(() => null);
  if (alert && Date.now() - Number(alert.value || 0) < STALE_MS) return false;
  const detail = lastSummary ? Object.entries(lastSummary).map(([s, v]) => `- ${s}: ${v}`).join('\n') : '';
  await prisma.notification.create({
    data: {
      title: 'Tendencias sin datos',
      body: [
        `Las fuentes de tendencias no traen nada desde ${last ? last.collectedAt.toLocaleString('es-CO', { timeZone: 'America/Bogota' }) : 'que se activó el sistema'}.`,
        'Los reels se siguen publicando con sus textos automáticos, pero sin tendencias.',
        ...(detail ? ['', 'Última recogida:', detail] : []),
      ].join('\n'),
      status: 'UNREAD',
      type: 'SOCIAL',
      typeStatus: 'WARNING',
    },
  });
  await prisma.systemSetting.upsert({ where: { key: ALERT_KEY }, update: { value: String(Date.now()) }, create: { key: ALERT_KEY, value: String(Date.now()) } });
  return true;
}

let trendsTimer = null;
/** Tarea interna: cada 30 min mira si la última recogida tiene más de 6 h (un reinicio no hace perder el día). */
export function startTrendsScheduler() {
  if (trendsTimer) return;
  const tick = async () => {
    try {
      const last = await prisma.trendTopic.findFirst({ orderBy: { collectedAt: 'desc' }, select: { collectedAt: true } });
      let summary = null;
      if (!last || Date.now() - last.collectedAt.getTime() >= COLLECT_EVERY_MS) summary = await collectTrends();
      await checkTrendsHealth(summary);
    } catch (e) { console.error('[TRENDS] Recolector:', e.message); }
  };
  setTimeout(tick, 2 * 60000);
  trendsTimer = setInterval(tick, 30 * 60000);
}

/** Tendencias de la última recogida de cada fuente (de las últimas 30 h), las más fuertes primero. */
export async function latestTrends() {
  const since = new Date(Date.now() - 30 * 3600 * 1000);
  const rows = await prisma.trendTopic.findMany({ where: { collectedAt: { gte: since } }, orderBy: { collectedAt: 'desc' } });
  const bySource = {};
  const lastAt = {};
  for (const r of rows) {
    lastAt[r.source] ||= r.collectedAt.getTime();
    if (r.collectedAt.getTime() !== lastAt[r.source]) continue;
    (bySource[r.source] ||= []).push(r);
  }
  for (const s of Object.keys(bySource)) {
    bySource[s] = bySource[s].sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).slice(0, PER_SOURCE).map(r => r.term);
  }
  return bySource;
}

// ---------- Calendario ----------
const nthWeekday = (year, month, weekday, n) => {
  const d = new Date(Date.UTC(year, month, 1));
  const offset = (weekday - d.getUTCDay() + 7) % 7;
  return new Date(Date.UTC(year, month, 1 + offset + (n - 1) * 7));
};

/** Fechas conocidas de antemano en los próximos `days` días: [{ name, date: 'YYYY-MM-DD', daysLeft }]. */
export function upcomingEvents(from = new Date(), days = 21) {
  const start = Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate());
  const out = [];
  for (const year of [from.getUTCFullYear(), from.getUTCFullYear() + 1]) {
    const thanksgiving = nthWeekday(year, 10, 4, 4);
    const list = [
      ['New Year', new Date(Date.UTC(year, 0, 1))],
      ["Valentine's Day", new Date(Date.UTC(year, 1, 14))],
      ["St. Patrick's Day", new Date(Date.UTC(year, 2, 17))],
      ['Star Wars Day (May the 4th)', new Date(Date.UTC(year, 4, 4))],
      ['Free Comic Book Day', nthWeekday(year, 4, 6, 1)],
      ["Mother's Day (US)", nthWeekday(year, 4, 0, 2)],
      ["Father's Day", nthWeekday(year, 5, 0, 3)],
      ['Back to School', new Date(Date.UTC(year, 7, 15))],
      ['Halloween', new Date(Date.UTC(year, 9, 31))],
      ['Day of the Dead', new Date(Date.UTC(year, 10, 2))],
      ['Thanksgiving (US)', thanksgiving],
      ['Black Friday', new Date(thanksgiving.getTime() + 86400000)],
      ['Cyber Monday', new Date(thanksgiving.getTime() + 4 * 86400000)],
      ['Christmas', new Date(Date.UTC(year, 11, 25))],
    ];
    for (const [name, date] of list) {
      const daysLeft = Math.round((date.getTime() - start) / 86400000);
      if (daysLeft >= 0 && daysLeft <= days) out.push({ name, date: date.toISOString().slice(0, 10), daysLeft });
    }
  }
  return out.sort((a, b) => a.daysLeft - b.daysLeft);
}

// ---------- Tendencias del tema del modelo (su saga, juego o temática) ----------
/** Titulares de Google Noticias (RSS): sin el " - Medio" del final. */
export function parseNewsRss(xml) {
  return parseGoogleTrendsRss(xml).map(t => t.term.replace(/\s+-\s+[^-]{2,60}$/, '').trim()).filter(Boolean);
}

async function newsAbout(keyword) {
  const q = encodeURIComponent(`${keyword} when:3d`);
  const res = await fetch(`https://news.google.com/rss/search?q=${q}&hl=en-US&gl=US&ceid=US:en`, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; trends-reader)' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return parseNewsRss(await res.text()).slice(0, 8);
}

/** Palabras clave de búsqueda del modelo (saga, juego, temática o uso), con la IA. */
export async function topicKeywords(asset) {
  const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (!available('reels', apiKey) || !asset) return [];
  const ai = aiClient('reels', { apiKey }, shapes.keywords);
  const prompt = [
    'Give 1 to 3 short web search keywords (in English) for the franchise, game, universe or theme of this 3D printable model, from most to least specific.',
    'Use the franchise/universe name, not the character alone (e.g. Thrall -> "World of Warcraft", "Blizzard"; Psylocke -> "X-Men", "Marvel"; a treasure chest -> "Dungeons & Dragons", "treasure chest"; a planter -> "indoor plants").',
    `Title: ${asset.titleEn || asset.title || ''}`,
    `Categories: ${(asset.categories || []).map(c => c.nameEn || c.name).join(', ')}`,
    `Tags: ${(asset.tags || []).map(t => t.nameEn || t.name).slice(0, 12).join(', ')}`,
    'Return ONLY JSON: {"keywords": ["..."]}',
  ].join('\n');
  const response = await ai.models.generateContent({ model: process.env.GEMINI_MODEL || 'gemini-2.5-flash', contents: [prompt], config: { responseMimeType: 'application/json', temperature: 0.2 } });
  const parsed = parseJson(response?.text);
  return (Array.isArray(parsed.keywords) ? parsed.keywords : []).map(k => String(k).trim()).filter(Boolean).slice(0, 3);
}

// Las búsquedas de un tema se guardan 3 h (reintentos y reels del mismo tema no gastan cuota otra vez)
const topicCache = new Map();
const TOPIC_TTL = 3 * 3600 * 1000;

/**
 * Qué está pasando ahora con el tema del modelo: titulares de los últimos 3 días (Google Noticias, de cada palabra
 * clave) y videos más vistos de los últimos 3 días en YouTube (solo de la primera, para cuidar la cuota).
 */
export async function topicTrends(asset) {
  const keywords = await topicKeywords(asset).catch(() => []);
  const out = { keywords, news: [], youtube: [] };
  for (const [i, kw] of keywords.entries()) {
    const key = kw.toLowerCase();
    let hit = topicCache.get(key);
    if (!hit || Date.now() - hit.at > TOPIC_TTL) {
      const [news, youtube] = await Promise.all([
        newsAbout(kw).catch(() => []),
        i === 0 ? searchRecent({ q: kw, days: 3, max: 10 }).catch(() => []) : Promise.resolve([]),
      ]);
      hit = { at: Date.now(), news, youtube };
      topicCache.set(key, hit);
    }
    out.news.push(...hit.news.map(t => `[${kw}] ${t}`));
    out.youtube.push(...hit.youtube.map(t => `[${kw}] ${t}`));
  }
  return out;
}

// ---------- Ángulo para un modelo ----------
function parseJson(text) {
  const raw = String(text || '').trim();
  try { return JSON.parse(raw); } catch {
    const m = raw.match(/\{[\s\S]*\}/);
    if (!m) throw new Error('No se pudo leer el ángulo de tendencia');
    return JSON.parse(m[0]);
  }
}

/** Solo aporta contexto opcional que ya figura en la ficha del modelo. */
export function buildTrendBrief(terms) {
  return terms?.length
    ? 'Optional exact model terms: ' + terms.join(', ') + '. Use only when natural. Keep the model first. No news, forced hashtags or unrelated references.'
    : '';
}

export default { collectTrends, checkTrendsHealth, startTrendsScheduler, latestTrends, upcomingEvents, buildTrendBrief, parseGoogleTrendsRss, parseNewsRss, topicKeywords, topicTrends };
