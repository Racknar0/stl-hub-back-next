import { createHash } from 'node:crypto';
import { invalid, isOriginal, bogotaDay } from '../utils/reelOriginals.js';

export const channels = ['Ozaru_art', 'stlgratis', 'stl-gratis'];
export const defaultLanguage = channel => channel === channels[0] ? 'es' : 'en';
const dateOf = day => Date.parse(day + 'T00:00:00-05:00');
export const shiftDay = (day,n) => bogotaDay(dateOf(day) + 86400000 * n);
export const rank = s => createHash('sha256').update(s).digest().readUInt32BE(0);
export const validTime = t => typeof t === 'string' && /^[01]\d:[0-5]\d$/.test(t);
export const clock = date => new Date(+date - 18000000).toISOString().slice(11,16);
export function dailySlots(day, time) {
  if (!validTime(time)) throw invalid('Usa una hora entre 00:00 y 19:59 de Bogotá');
  const base = Date.parse(day + 'T' + time + ':00-05:00');
  return channels.map((channel,i) => ({channel,at:new Date(base + i * 7200000)}));
}

// Un archivo con varios destinos aporta una sola versión. La carga del corte nunca adelanta el estreno.
export function collectSources(rows, resolveCut, exists, now = Date.now()) {
  const eligible = rows.filter(r => r.assetId && r.approved && r.status === 'PUBLISHED' && !r.simulated &&
    r.publishedAt && +new Date(r.publishedAt) <= now && r.videoPath);
  const facebook = new Set(eligible.filter(r => isOriginal(r) && r.trendInfo?.plan?.platform === 'facebook' &&
    Object.values(r.results || {}).some(x=>x?.id && !x.simulated)).map(r=>r.videoPath));
  const pool = new Map();
  for (const r of eligible) {
    const original = isOriginal(r);
    if (original && (r.trendInfo?.plan?.platform !== 'youtube' ||
        !Object.values(r.results || {}).some(x=>x?.id && !x.simulated))) continue;
    const videoPath = original ? resolveCut(r) : r.videoPath;
    if (!videoPath || !exists(videoPath)) continue;
    const prev = pool.get(r.assetId);
    if (prev && (prev.clean > original || (prev.clean === original && +new Date(prev.publishedAt) >= +new Date(r.publishedAt)))) continue;
    pool.set(r.assetId, { ...r, videoPath, clean:original, durationSec:original ? 10 : r.durationSec,
      facebookEligible:!original || facebook.has(r.videoPath) });
  }
  return [...pool.values()].sort((a,b)=>Date.parse(b.publishedAt)-Date.parse(a.publishedAt)||b.id-a.id);
}

export function planModels({pool,history,channel,day,heroId,facebook=false,selectionIds}) {
  if (!channels.includes(channel)) throw invalid('Canal desconocido');
  const used = new Set(), featured = new Set(), done = new Set(), rates = new Map();
  for (const row of history) {
    if (!row.publishedAt || row.status !== 'PUBLISHED') continue;
    const then = bogotaDay(row.publishedAt);
    if (then === day) done.add(row.channelName);
    for (const [i,id] of row.assets.entries()) {
      if (then === day) used.add(id);
      if (i === 0 && then >= shiftDay(day,-2)) featured.add(id);
      const age = (dateOf(day)-dateOf(then))/86400000;
      const penalty = 1 + (age === 1 ? 6 : 0) + (row.channelName === channel && age <= 3 ? (4-age)*12 : 0);
      rates.set(id,(rates.get(id)||0)+penalty);
    }
  }
  const allowed = pool.filter(m => !used.has(m.assetId) && (!facebook || m.facebookEligible));
  if (selectionIds !== undefined) {
    if (!Array.isArray(selectionIds) || selectionIds.length<18 || selectionIds.length>24 ||
        new Set(selectionIds).size!==selectionIds.length || (heroId && selectionIds[0]!==Number(heroId))) throw invalid('Selección inválida');
    const frozen = selectionIds.map(id=>allowed.find(m=>m.id===id));
    if (frozen.some(m=>!m)) throw invalid('La selección cambió. Vuelve a preparar los textos.',409);
    return frozen;
  }
  const hero = heroId ? allowed.find(m=>m.id===Number(heroId)) : (allowed.find(m=>!featured.has(m.assetId)) || allowed[0]);
  if (heroId && !hero) throw invalid('La apertura no está disponible en este turno',409);
  if (!hero) return [];
  const seed = day + '/' + channel + '/';
  const cost = m=>(rates.get(m.assetId)||0) + rank(seed + m.assetId) / 2**32 * 3;
  const rest = allowed.filter(m=>m!==hero).sort((a,b)=>cost(a)-cost(b));
  // Reservar capacidad para todos los canales restantes cuando el catálogo lo permite.
  const remaining = channels.filter(c=>c!==channel && !done.has(c)).length;
  const capacity = Math.max(18,allowed.length - remaining*18);
  const count = Math.min(18 + rank(seed + 'count')%7,capacity);
  const chosen = rest.slice(0,count-1);
  chosen.sort((a,b)=>rank(seed+'order'+a.id)-rank(seed+'order'+b.id));
  return [hero, ...chosen];
}

const clean = s => String(s || '').replace(/^#?\d*\s*STL\s*[-–:]\s*/i,'').replace(/[<>\r\n]/g,' ').replace(/\s+/g,' ').trim();
const at = secs => Math.floor(secs/60) + ':' + String(secs%60).padStart(2,'0');
export function describe(models, channel, language, seed) {
  const en = language === 'en';
  const n = models.length;
  const names = models.map(r=>clean(r.assetTitle || r.title || 'STL ' + r.assetId));
  const subject = (names[0] || 'STL').slice(0,48).trim();
  const themes = en ? ['miniature painting ideas','collectible figures','resin print ideas'] :
    ['ideas para pintar figuras','figuras de colección','ideas para imprimir en resina'];
  const theme = themes[channels.indexOf(channel)];
  const titles = en
    ? [subject+' and more | '+n+' '+theme, n+' '+theme+' | '+subject, 'Would you print '+subject+'? | '+n+' STL models']
    : [subject+' y más | '+n+' '+theme, n+' '+theme+' | '+subject, '¿'+(channel===channels[0]?'Pintarías ':'Imprimirías ')+subject+'? | '+n+' modelos STL'];
  const title = titles[seed % titles.length].slice(0,95);
  const intro = en ? 'A closer look at '+names.slice(0,3).join(', ')+' and more. Find each STL file in the chapters below. Some models require Premium.' :
    'Mira de cerca las piezas de esta selección, desde '+subject+' hasta '+names.at(-1)+'. Encuentra el STL en cada capítulo. Algunos modelos requieren Premium.';
  const timestamps = models.map((m,i)=>({id:m.id,assetId:m.assetId,index:i+1,time:at(i*10),title:names[i].slice(0,76),link:m.modelUrl,isHero:i===0}));
  const tags = [...new Set(['STL',en?'3D printing':'impresión 3D',theme,'STL Gratis',...names.slice(0,5).map(s=>s.slice(0,40))])];
  const description = [intro,'', ...timestamps.map(t=>t.time+' '+t.title+' · '+t.link),at(n*10)+' STLFree','',
    en?'#3DPrinting #STL':'#Impresion3D #STL'].join('\n');
  return {title,description,tags,timestamps,selectionIds:models.map(m=>m.id),totalDurationSec:n?(n+1)*10:0};
}
