import { hasRealResults, isOriginal } from './reelOriginals.js';

const fields = ['title', 'youtubeDescription', 'caption', 'facebookCaption', 'tiktokCaption', 'pinterestTitle', 'pinterestDescription'];
export const hasBase = post => fields.some(k => post[k]?.trim()) || !!post.hashtags?.length ||
  ['facebookVariants', 'youtubeVariants', 'instagramVariants'].some(k => Object.keys(post[k] || {}).length);
export const canGenerate = post => post.textMode === 'auto' && !hasRealResults(post) && !isOriginal(post) &&
  (!hasBase(post) || post.aiGenerated === true);

export function manualChanges(post, data) {
  return fields.some(k => k in data && (data[k] || '') !== (post[k] || '')) ||
    ['hashtags', 'facebookVariants', 'youtubeVariants', 'instagramVariants'].some(k =>
      k in data && JSON.stringify(data[k] || (k === 'hashtags' ? [] : {})) !== JSON.stringify(post[k] || (k === 'hashtags' ? [] : {})));
}

const normalize = v => String(v || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const generic = /^(?:3d|print|printing|impresion|resin|resina|model|modelo|art|arte|figure|figura|stl|free|gratis|the|and|for|con|para|del|una|las|los|de|en|la|el|premium|file|files|bust|busto|statue|estatua)$/;

// Exigir una frase literal documentada en el modelo y observada en la fuente.
// Un titular sobre la misma franquicia no habilita sus personajes, noticias o etiquetas.
export function directTerms(asset, trends, topic, events = []) {
  const names = [asset?.title, asset?.titleEn, ...(asset?.tags || []).flatMap(t => [t.name, t.nameEn])].filter(Boolean);
  const headlines = [...(topic?.news || []), ...(topic?.youtube || [])].map(t => t.replace(/^\[[^\]]+\]\s*/, ''));
  const source = [...Object.values(trends || {}).flat(), ...headlines, ...events.map(e => e.name)];
  const found = new Map();
  for (const name of names) {
    const phrase = normalize(name);
    if (!phrase || phrase.length > 64 || !phrase.split(' ').some(t => t.length >= 4 && !generic.test(t))) continue;
    if (/\b(free|gratis|gratuit[oa]s?)\b/.test(phrase)) continue;
    if (source.some(term => normalize(term) === phrase ||
      (phrase.split(' ').length > 1 && (' ' + normalize(term) + ' ').includes(' ' + phrase + ' ')))) {
      found.set(phrase, name);
    }
  }
  return [...found.values()].slice(0, 3);
}

export async function trendDecision(post, query) {
  if (!canGenerate(post)) return { generate: false, reason: 'protected', terms: [] };
  let terms = [];
  let reason;
  try {
    terms = await query();
    reason = terms.length ? 'direct' : 'no_match';
  } catch {
    reason = 'lookup_failed';
  }
  return { terms, reason, generate: terms.length > 0 || !hasBase(post) };
}
