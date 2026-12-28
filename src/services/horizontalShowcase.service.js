import { isOriginal, legacyOnly, invalid } from '../utils/reelOriginals.js';
import fs from 'fs';
import path from 'path';
import { exec } from 'child_process';
import util from 'util';
import { PrismaClient } from '@prisma/client';
import youtube, { listChannels as youtubeChannels } from './youtube.service.js';
import { createShortLink } from './shortLinks.service.js';
import { metaConfigured, listFacebookPages, publishFacebookVideo } from './metaReels.service.js';

const execAsync = util.promisify(exec);
const prisma = new PrismaClient();

const ROTATION_ORDER = ['Ozaru_art', 'stlgratis', 'stl-gratis'];
const SETTINGS = {
  LAST_CHANNEL: 'HORIZONTAL_LAST_CHANNEL',
  LAST_LANGUAGE: 'HORIZONTAL_LAST_LANGUAGE',
  LAST_PUBLISHED_AT: 'HORIZONTAL_LAST_PUBLISHED_AT',
  AUTO_ENABLED: 'HORIZONTAL_AUTO_ENABLED', // "false" apaga la publicación automática
  DAILY_TIME: 'HORIZONTAL_DAILY_TIME', // hora fija diaria "HH:MM" en hora de Colombia (por defecto 15:00)
  LAST_AUTO_DAY: 'HORIZONTAL_LAST_AUTO_DAY', // último día (Colombia, YYYY-MM-DD) en que se intentó el automático
  LAST_FB_PAGE: 'HORIZONTAL_LAST_FB_PAGE' // id de la última Página de Facebook donde salió un video horizontal
};
const DEFAULT_DAILY_TIME = '15:00';

const HORIZONTAL_DIR = path.resolve('uploads', 'horizontal');
const COMPLETED_DIR = path.resolve(HORIZONTAL_DIR, 'completed');
const BRANDING_DIR = path.resolve(HORIZONTAL_DIR, 'branding');

export function ensureDirs() {
  fs.mkdirSync(HORIZONTAL_DIR, { recursive: true });
  fs.mkdirSync(COMPLETED_DIR, { recursive: true });
  fs.mkdirSync(BRANDING_DIR, { recursive: true });
}

// Barajado pseudo-aleatorio determinista con semilla (genera el mismo orden durante el día)
function seededShuffle(array, seed = 12345) {
  const arr = [...array];
  let s = Number(seed) || 12345;
  for (let i = arr.length - 1; i > 0; i--) {
    s = (s * 9301 + 49297) % 233280;
    const rnd = s / 233280;
    const j = Math.floor(rnd * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// Resuelve la ruta absoluta del logo oficial
function getLogoAbsPath() {
  const custom = path.join(BRANDING_DIR, 'logo_watermark.png');
  if (fs.existsSync(custom)) return custom;
  const frontLogo = path.resolve('..', 'front_next', 'public', 'nuevo_horizontal.png');
  if (fs.existsSync(frontLogo)) return frontLogo;
  return null;
}

// Determina el canal en turno hoy y los siguientes
export async function getChannelSchedule() {
  const lastChannelSetting = await prisma.systemSetting.findUnique({ where: { key: SETTINGS.LAST_CHANNEL } });
  const lastChannel = lastChannelSetting?.value || ROTATION_ORDER[ROTATION_ORDER.length - 1];
  
  const lastIdx = ROTATION_ORDER.indexOf(lastChannel);
  const todayIdx = (lastIdx + 1) % ROTATION_ORDER.length;
  const tomorrowIdx = (todayIdx + 1) % ROTATION_ORDER.length;
  const nextIdx = (tomorrowIdx + 1) % ROTATION_ORDER.length;

  return [
    { id: ROTATION_ORDER[todayIdx].toLowerCase(), name: ROTATION_ORDER[todayIdx], handle: `@${ROTATION_ORDER[todayIdx]}`, status: 'today', turnLabel: 'Siguiente', nextPublish: 'Próximo video' },
    { id: ROTATION_ORDER[tomorrowIdx].toLowerCase(), name: ROTATION_ORDER[tomorrowIdx], handle: `@${ROTATION_ORDER[tomorrowIdx]}`, status: 'tomorrow', turnLabel: 'Después', nextPublish: 'El siguiente' },
    { id: ROTATION_ORDER[nextIdx].toLowerCase(), name: ROTATION_ORDER[nextIdx], handle: `@${ROTATION_ORDER[nextIdx]}`, status: 'next', turnLabel: 'Al final', nextPublish: 'Dentro de dos' },
  ];
}

// Detecta el idioma en turno (alternando automáticamente entre Español 'es' e Inglés 'en')
export async function getNextLanguage() {
  const setting = await prisma.systemSetting.findUnique({ where: { key: SETTINGS.LAST_LANGUAGE } });
  if (setting?.value === 'en') return 'es';
  if (setting?.value === 'es') return 'en';

  const lastComp = await prisma.horizontalCompilation.findFirst({
    orderBy: { id: 'desc' }
  });
  const lastLang = (lastComp?.tags && typeof lastComp.tags === 'object' && lastComp.tags.language) || 'es';
  return lastLang === 'en' ? 'es' : 'en';
}

/** Destino final de un capítulo: la URL del modelo con el canal como campaña UTM. */
function channelTarget(link, channel) {
  try {
    const url = new URL(link);
    if (url.searchParams.has('utm_source')) url.searchParams.set('utm_campaign', String(channel || 'horizontal').toLowerCase());
    return url.toString();
  } catch {
    return link;
  }
}

/**
 * Cambia en la descripción cada enlace de modelo por su enlace corto. Si no se puede acortar uno, se deja el largo.
 */
async function shortenChapterLinks(description, timestamps, channel) {
  let text = String(description || '');
  for (const t of timestamps) {
    if (!t.link || !text.includes(t.link)) continue;
    try {
      const short = await createShortLink({
        targetUrl: channelTarget(t.link, channel), source: 'youtube_horizontal',
        label: `${channel} · #${t.index} ${t.title}`, refType: 'horizontal',
      });
      if (short) text = text.split(t.link).join(short);
    } catch (e) {
      console.warn(`[HORIZONTAL] No se pudo acortar el enlace de #${t.index}:`, e.message);
    }
  }
  return text;
}

// Segundos que dura cada modelo en la recopilación (YouTube exige capítulos de 10 s como mínimo)
const CLIP_SECONDS = 10;

const hasVideoFile = (m) => !isOriginal(m) && Boolean(m?.videoPath) && fs.existsSync(path.resolve('uploads', String(m.videoPath).replace(/^\/+/, '')));

// Link a la página del modelo en stlgratis.com (/es/asset/<slug> o /en/asset/<slug>), con UTM para medir el tráfico
function modelLink(asset, reel, language) {
  // Páginas por slug (por id dan 404): español en /asset/<slug> e inglés en /en/asset/<slug>.
  // Sin slug se usa el link del reel, pasado al idioma del video
  const prefix = language === 'en' ? 'https://stlgratis.com/en/' : 'https://stlgratis.com/';
  let base = asset?.slug
    ? `${prefix}asset/${asset.slug}`
    : (reel.link ? String(reel.link).replace(/https:\/\/stlgratis\.com\/((es|en)\/)?/, prefix) : null);
  if (!base) return prefix;
  try {
    const url = new URL(base);
    url.searchParams.set('utm_source', 'youtube');
    url.searchParams.set('utm_medium', 'video');
    url.searchParams.set('utm_campaign', 'horizontal');
    base = url.toString();
  } catch {}
  return base;
}

// Obtiene los 20 modelos para la próxima recopilación (1 Hero + 19 en descanso)
/**
 * Elige los modelos de una recopilación: el que abre (hero) + 19 en descanso, sin repetir personaje.
 * `excludeIds`: reels que NO pueden salir (los ya usados hoy en otros canales).
 * `softExcludeIds`: reels que se evitan si hay suficientes (los usados en este canal en los últimos días);
 * si no alcanzan para 19, se permiten antes que dejar el video corto.
 */
export async function getUpcomingSelection(heroId = null, language = 'es', { excludeIds = [], softExcludeIds = [] } = {}) {
  let hero = null;
  if (heroId) {
    hero = await prisma.reelPost.findUnique({ where: { id: Number(heroId) } });
    if (isOriginal(hero)) throw invalid('Este original aún no está autorizado para recopilaciones', 409);
  }

  const now = new Date();
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0);
  const endOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59);

  if (!hero) {
    // 1. Prioridad: Reel publicado hoy
    hero = await prisma.reelPost.findFirst({
      where: {
        ...legacyOnly, approved: true,
        status: 'PUBLISHED',
        publishedAt: { gte: startOfDay, lte: endOfDay }
      },
      orderBy: { publishedAt: 'desc' }
    });
  }

  if (!hero) {
    // 2. Prioridad: Último reel publicado en general
    hero = await prisma.reelPost.findFirst({
      where: {
        ...legacyOnly, approved: true,
        status: 'PUBLISHED'
      },
      orderBy: { publishedAt: 'desc' }
    });
  }

  if (!hero) {
    // 3. Fallback: Reel programado más reciente
    hero = await prisma.reelPost.findFirst({
      where: { ...legacyOnly, approved: true },
      orderBy: [{ scheduledAt: 'desc' }, { id: 'desc' }]
    });
  }

  // Solo entran reels cuyo video está en el servidor: si faltara uno, el render lo saltaría y los capítulos se desfasarían
  if (hero && !hasVideoFile(hero)) hero = null;
  const heroExcludeId = hero?.id || 0;

  // Pool de candidatos en descanso (menor uso en horizontal primero), sin los reels excluidos
  const order = [{ horizontalUsesCount: 'asc' }, { lastUsedInHorizontal: 'asc' }, { id: 'desc' }];
  const poolFor = async (blocked) => {
    let pool = await prisma.reelPost.findMany({
      where: { id: { notIn: [heroExcludeId, ...blocked] }, ...legacyOnly, approved: true, OR: [{ status: 'PUBLISHED' }, { scheduledAt: { lte: now } }] },
      orderBy: order,
      take: 45,
    });
    // Si hay menos de 19 publicados, completar con otros reels aprobados del catálogo
    if (pool.length < 19) {
      const additional = await prisma.reelPost.findMany({
        where: { id: { notIn: [heroExcludeId, ...blocked, ...pool.map(m => m.id)] }, ...legacyOnly, approved: true },
        orderBy: order,
        take: 19 - pool.length,
      });
      pool = [...pool, ...additional];
    }
    return pool.filter(hasVideoFile);
  };

  // Personajes que ya no pueden salir: el del hero y los de los reels excluidos (otro reel del mismo personaje tampoco)
  const charKey = (m) => (m.assetId ? `asset_${m.assetId}` : (m.assetTitle || m.title || `id_${m.id}`).toLowerCase().trim());
  const excludedReels = excludeIds.length
    ? await prisma.reelPost.findMany({ where: { id: { in: excludeIds } }, select: { id: true, assetId: true, assetTitle: true, title: true } })
    : [];
  const uniqueFrom = (pool) => {
    const seen = new Set(excludedReels.map(charKey));
    if (hero) seen.add(charKey(hero));
    const out = [];
    for (const m of pool) {
      const key = charKey(m);
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      out.push(m);
    }
    return out;
  };

  // Primero sin los del mismo canal de los últimos días; si no alcanzan, se permiten (los de hoy nunca)
  let uniqueCandidates = uniqueFrom(await poolFor([...excludeIds, ...softExcludeIds]));
  if (uniqueCandidates.length < 19 && softExcludeIds.length) uniqueCandidates = uniqueFrom(await poolFor(excludeIds));

  // Semilla fija del día (año + mes + día + heroId) para consistencia absoluta en todo el día
  const daySeed = (now.getFullYear() * 10000) + ((now.getMonth() + 1) * 100) + now.getDate() + (hero?.id || 0);
  const shuffledCandidates = seededShuffle(uniqueCandidates, daySeed);
  const restingModels = shuffledCandidates.slice(0, 19);

  // El Hero va SIEMPRE de #1 (apertura con el último reel del día)
  // y los 19 restantes van barajados sin repetir personajes
  const allSelected = hero ? [hero, ...restingModels] : restingModels;

  // Datos de cada asset: título en inglés y slug para el link a su página
  const assetMap = new Map();
  const assetIds = allSelected.map(m => m.assetId).filter(Boolean);
  if (assetIds.length > 0) {
    try {
      const assets = await prisma.asset.findMany({
        where: { id: { in: assetIds } },
        select: { id: true, titleEn: true, title: true, slug: true }
      });
      for (const a of assets) assetMap.set(a.id, a);
    } catch {}
  }

  // Capítulos: cada modelo dura exactamente CLIP_SECONDS en el video (el render recorta o repite el reel)
  const timestamps = allSelected.map((m, idx) => {
    const startSec = idx * CLIP_SECONDS;
    const timeStr = `${Math.floor(startSec / 60)}:${String(startSec % 60).padStart(2, '0')}`;
    const asset = m.assetId ? assetMap.get(m.assetId) : null;
    const rawTitle = (language === 'en' && asset)
      ? (asset.titleEn || asset.title)
      : (m.assetTitle || m.title || `Modelo ${m.id}`);

    return {
      index: idx + 1,
      time: timeStr,
      id: m.id,
      assetId: m.assetId,
      title: String(rawTitle).replace(/^STL\s*[-–:]\s*/i, ''),
      link: modelLink(asset, m, language),
      isHero: idx === 0
    };
  });
  const currentSec = allSelected.length * CLIP_SECONDS;

  return { hero, restingModels, allSelected, timestamps, totalDurationSec: currentSec };
}

// Redacta la descripción completa optimizada para YouTube (base estándar con capítulos intactos)
export function buildDescription(timestamps, language = 'es') {
  if (language === 'en') {
    const intro = `🔥 Discover the ultimate TOP 20 3D printable models and premium STL files ready for resin and filament 3D printing!

From iconic action figures and anime characters to ultra-detailed collectibles. All files are fully optimized and available for direct download on our official platform.

🔗 DOWNLOAD ALL MODELS AT: https://stlgratis.com/

⏱️ CHAPTERS & DIRECT LINKS TO EACH MODEL:`;

    const chapters = timestamps.map(t => `${t.time} - #${t.index} ${t.title} (${t.link})`).join('\n');

    const footer = `⭐ Subscribe to the channel to never miss daily 3D printing showcases and let us know in the comments which figure was your favorite!

#STL #3DPrinting #3DPrint #AnimeSTL #MarvelSTL #ActionFigures #STLGratis #3DFigure #Collectible3D #ResinPrinting #FDMSlicer`;

    return `${intro}\n${chapters}\n\n${footer}`;
  }

  const intro = `🔥 ¡Descubre la recopilación definitiva de los 20 mejores modelos 3D y archivos STL listos para imprimir en resina y filamento!

Desde figuras de acción icónicas y anime hasta los coleccionables más detallados. Todos los archivos están optimizados y listos para descarga directa en nuestra plataforma oficial.

🔗 DESCARGA TODOS LOS MODELOS EN: https://stlgratis.com/

⏱️ CAPÍTULOS Y ENLACES DIRECTOS A CADA MODELO:`;

  const chapters = timestamps.map(t => `${t.time} - #${t.index} ${t.title} (${t.link})`).join('\n');

  const footer = `⭐ Suscríbete al canal para no perderte nuevos lanzamientos diarios y déjanos en los comentarios cuál fue tu figura favorita.

#STL #3DPrinting #Impresion3D #AnimeSTL #MarvelSTL #ActionFigures #STLGratis #Miniaturas3D #Coleccionables3D`;

  return `${intro}\n${chapters}\n\n${footer}`;
}

// Genera metadata optimizada con Inteligencia Artificial (Gemini) para YouTube respetando el idioma y los capítulos
export async function generateAiMetadata({ heroId = null, channelName = null, language = null } = {}) {
  const currentLang = language || await getNextLanguage();
  const selection = await getUpcomingSelection(heroId, currentLang);
  const hero = selection.hero;
  const models = selection.allSelected;

  const heroName = (hero?.assetTitle || hero?.title || 'Figura Destacada').replace(/^STL\s*[-–:]\s*/i, '');
  const modelNames = selection.timestamps.map(t => t.title);
  const sampleNotable = modelNames.slice(0, 10).join(', ');

  const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  let aiResult = null;

  if (apiKey) {
    try {
      const { GoogleGenAI } = await import('@google/genai');
      const ai = new GoogleGenAI({ apiKey });
      const model = process.env.GEMINI_MODEL || 'gemini-3.1-flash-lite';

      const prompt = currentLang === 'en' ? `You are a high-level YouTube SEO expert and copywriter for "STLFREE / STL GRATIS" (stlgratis.com), a premier global platform for 3D printing STL files (figures, anime, comics, gaming, resin & filament).

We are creating the metadata for a TOP 20 3D Models compilation video (Horizontal 16:9 Showcase, ~3 minutes).
- Opening / Hero Model (#1): "${heroName}"
- Other notable models in this showcase: ${sampleNotable}
- Target language: ENGLISH. Everything must be written in natural, fluent, high-engagement English.

Generate the following in JSON:
1. "title": A catchy, high-CTR YouTube title in English (MAX 95 chars). Start with an emoji (🔥, ⚡, ⚔️). It MUST highlight "${heroName}" and mention other top characters or anime/gaming figures. End with "| Premium STL Files" or similar.
2. "intro": 2-3 engaging, well-written paragraphs in English introducing today's showcase. Emphasize the detail of the 3D sculpts, printing in resin (SLA) and filament (FDM), painting, and collecting. Mention that all files are ready for direct download at https://stlgratis.com/.
3. "outro": 1-2 paragraphs closing the video. Ask viewers which figure was their favorite, remind them to subscribe for daily releases and like the video.
4. "tags": An array of 15-20 specific YouTube SEO tags in English (e.g. "${heroName.split(' ')[0]}", franchises, "3DPrinting", "STLFiles", "STLGratis", "ResinPrint", "ActionFigures", "AnimeSTL").

Respond ONLY with valid JSON in this structure:
{
  "title": "...",
  "intro": "...",
  "outro": "...",
  "tags": ["..."]
}` : `You are a high-level YouTube SEO expert and copywriter for "STLFREE / STL GRATIS" (stlgratis.com), a premier platform for 3D printing STL files (figures, anime, comics, gaming, resin & filament).

We are creating the metadata for a TOP 20 3D Models compilation video (Horizontal 16:9 Showcase, ~3 minutes).
- Opening / Hero Model (#1): "${heroName}"
- Other notable models in this showcase: ${sampleNotable}
- Target language: Spanish.

Generate the following in JSON:
1. "title": A catchy, high-CTR YouTube title in Spanish (MAX 95 chars). Start with an emoji (🔥, ⚡, ⚔️). It MUST highlight "${heroName}" and mention other top characters or anime/action figures. End with "| Archivos STL Premium" or similar.
2. "intro": 2-3 engaging, well-written paragraphs (in Spanish) introducing today's showcase. Emphasize the detail of the 3D sculpts, printing in resin (SLA) and filament (FDM), painting, and collecting. Mention that all files are ready for direct download at https://stlgratis.com/.
3. "outro": 1-2 paragraphs closing the video. Ask viewers which figure was their favorite, remind them to subscribe for daily releases and like the video.
4. "tags": An array of 15-20 specific YouTube SEO tags. Include the main character names, franchises present, and 3D printing terms ("Impresion3D", "Modelos3D", "STLGratis", "Resina3D", "ActionFigures", "AnimeSTL").

Respond ONLY with valid JSON in this structure:
{
  "title": "...",
  "intro": "...",
  "outro": "...",
  "tags": ["..."]
}`;

      const resp = await ai.models.generateContent({
        model,
        contents: [prompt],
        config: { responseMimeType: 'application/json', temperature: 1.05 }
      });

      const raw = String(resp.text || '').trim();
      try {
        aiResult = JSON.parse(raw);
      } catch {
        const m = raw.match(/\{[\s\S]*\}/);
        if (m) aiResult = JSON.parse(m[0]);
      }
    } catch (err) {
      console.warn('[Horizontal] Error generando metadata con Gemini:', err.message);
    }
  }

  // Fallbacks si falla la IA
  const finalTitle = aiResult?.title || (currentLang === 'en'
    ? `🔥 TOP 20 Best 3D Printable Models: ${heroName} & More | Premium STL Files`
    : `🔥 TOP 20 Mejores Modelos 3D de Acción & Anime: ${heroName} y Más | Archivos STL Premium`);

  const intro = aiResult?.intro || (currentLang === 'en'
    ? `Take your 3D printing workshop to the next level! We present the ultimate compilation of the top 20 3D models and STL files ready to print in resin and filament.\n\nFrom iconic figures and anime statues to ultra-detailed collector pieces. All files are fully optimized for professional results and available for direct download on our official platform.\n\n🔗 DOWNLOAD ALL MODELS AT: https://stlgratis.com/`
    : `¡Eleva tu taller de impresión al siguiente nivel! Te presentamos la recopilación definitiva con los 20 mejores modelos 3D y archivos STL listos para imprimir en resina y filamento.\n\nDesde figuras icónicas y anime hasta los coleccionables más detallados de la comunidad. Todos los archivos están optimizados para un acabado profesional y disponibles para descarga directa en nuestra plataforma oficial.\n\n🔗 DESCARGA TODOS LOS MODELOS EN: https://stlgratis.com/`);

  const outro = aiResult?.outro || (currentLang === 'en'
    ? `⭐ Which of these figures is going to be your next 3D printing and painting project? Let us know your favorite in the comments and subscribe to never miss daily releases!`
    : `⭐ ¿Cuál de estas figuras será tu próximo proyecto de impresión y pintura? Déjanos tu favorita en los comentarios y suscríbete al canal para no perderte las recopilaciones diarias con nuevos lanzamientos exclusivos.`);

  const tags = Array.isArray(aiResult?.tags) && aiResult.tags.length > 0 
    ? aiResult.tags 
    : (currentLang === 'en'
      ? ['STL', '3D Printing', '3D Print', 'Anime STL', 'Action Figures', 'STLGratis', '3D Models', 'Resin Print', 'FDM 3D', '3D File']
      : ['STL', '3D Printing', 'Modelos 3D', 'Impresión 3D', 'Anime STL', 'Marvel STL', 'Dragon Ball STL', 'Figuras Coleccionables', 'Archivos STL Gratis', 'Resina 3D', 'Filamento PLA', 'STLGratis']);

  // RESPETAR EL TEMA DE LOS CAPITULOS AL 100%
  const chaptersHeader = currentLang === 'en' 
    ? '⏱️ CHAPTERS & DIRECT LINKS TO EACH MODEL:' 
    : '⏱️ CAPÍTULOS Y ENLACES DIRECTOS A CADA MODELO:';
  const chaptersBody = selection.timestamps.map(t => `${t.time} - #${t.index} ${t.title} (${t.link})`).join('\n');
  const hashtagsLine = tags.slice(0, 10).map(t => `#${String(t).replace(/[#\s]+/g, '')}`).join(' ');

  const finalDescription = `${intro.trim()}\n\n${chaptersHeader}\n${chaptersBody}\n\n${outro.trim()}\n\n${hashtagsLine}`;

  return {
    language: currentLang,
    title: finalTitle,
    description: finalDescription,
    intro,
    outro,
    tags,
    timestamps: selection.timestamps
  };
}

// Estado general del panel de videos horizontales
export async function getHorizontalStatus() {
  ensureDirs();
  const channels = await getChannelSchedule();
  const todayChannel = channels.find(c => c.status === 'today')?.name || ROTATION_ORDER[0];
  const currentLang = await getNextLanguage();

  const totalModels = await prisma.reelPost.count({ where: { ...legacyOnly, approved: true } });
  const selection = await getUpcomingSelection(null, currentLang);

  const heroTitle = selection.hero?.assetTitle || selection.hero?.title || '';
  const cleanHeroTitle = heroTitle ? heroTitle.replace(/^STL\s*[-–:]\s*/i, '') : '';
  const title = currentLang === 'en'
    ? (cleanHeroTitle 
        ? `🔥 TOP 20 Best 3D Printable Models: ${cleanHeroTitle} & More | Premium STL Files`
        : '🔥 TOP 20 Best 3D Printable Models | Premium STL Files')
    : (cleanHeroTitle 
        ? `🔥 TOP 20 Mejores Modelos 3D de Acción & Anime: ${cleanHeroTitle} y Más | Archivos STL Premium`
        : '🔥 TOP 20 Mejores Modelos 3D de Acción & Anime | Archivos STL Premium');

  const description = selection.allSelected.length ? buildDescription(selection.timestamps, currentLang) : '';

  // KPIs (todos reales)
  const next = totalModels > 0 ? await nextAutoPublishInfo() : { label: 'Sin modelos aprobados', note: '' };
  const connected = await youtubeChannels().catch(() => []);
  const norm = (v) => String(v || '').trim().replace(/^@/, '').toLowerCase();
  const channelConnected = connected.some(c => [c.title, c.handle, c.id].some(v => v && norm(v) === norm(todayChannel)));
  const lastPublished = await prisma.horizontalCompilation.findFirst({
    where: { status: 'PUBLISHED', publishedAt: { not: null } },
    orderBy: { publishedAt: 'desc' },
  });
  // Facebook: Página en turno (rotan todas las Páginas asignadas) y último video horizontal publicado allí.
  // Cada turno de la rotación lleva su canal de YouTube y su Página de Facebook (ambos avanzan con cada video)
  const fbPages = metaConfigured() ? await facebookSchedule(channels.length).catch(() => []) : [];
  channels.forEach((ch, i) => { ch.facebookPage = fbPages[i]?.name || null; });
  const fbPage = fbPages[0] || null;
  const lastFb = await prisma.horizontalCompilation.findFirst({ where: { fbSynced: true }, orderBy: { updatedAt: 'desc' } });
  const lastFbInfo = lastFb ? facebookInfo(lastFb) : null;
  const kpis = {
    facebook: {
      configured: metaConfigured(),
      pageToday: fbPage?.name || null,
      lastPublished: lastFbInfo ? {
        date: lastFbInfo.publishedAt ? fmtBogota(lastFbInfo.publishedAt) : null,
        page: lastFbInfo.pageName || null,
        url: lastFbInfo.url || null,
      } : null,
    },
    nextPublish: next.label,
    dailyTime: (await autoSettings()).time,
    nextPublishNote: next.note,
    // Los 3 turnos de hoy (uno por canal) con su estado
    dailySlots: totalModels > 0 ? await dailyStatus().catch(() => []) : [],
    channelToday: todayChannel,
    channelConnected,
    languageToday: currentLang,
    lastPublished: lastPublished ? {
      date: fmtBogota(lastPublished.publishedAt),
      channel: lastPublished.channelName || lastPublished.channelId,
      url: lastPublished.youtubeUrl || (lastPublished.youtubeVideoId ? `https://youtube.com/watch?v=${lastPublished.youtubeVideoId}` : null),
    } : null,
    catalog: {
      total: totalModels,
      inTurn: selection.allSelected.length,
      inRest: Math.max(0, totalModels - selection.allSelected.length)
    }
  };

  const latestCompilation = await prisma.horizontalCompilation.findFirst({
    orderBy: { id: 'desc' }
  });

  const tags = currentLang === 'en' ? [
    'STL', '3D Printing', '3D Print', 'Anime STL', 'Action Figures', 
    cleanHeroTitle.split(' ')[0] || 'Anime', 'STLGratis', '3D Models', 
    'Resin Print', 'FDM 3D', '3D File'
  ].filter(Boolean) : [
    'STL', '3D Printing', 'Modelos 3D', 'Impresión 3D', 
    cleanHeroTitle.split(' ')[0] || 'Anime', 'Anime STL', 
    'Marvel STL', 'Dragon Ball STL', 'Figuras Coleccionables', 
    'Archivos STL Gratis', 'Resina 3D', 'Filamento PLA', 'STLGratis'
  ].filter(Boolean);

  // Última recopilación generada: el panel la muestra como "Último publicado" o "Lista para publicar"
  const latestTags = latestCompilation?.tags && typeof latestCompilation.tags === 'object' ? latestCompilation.tags : {};
  const latest = latestCompilation ? {
    id: latestCompilation.id,
    status: latestCompilation.status,
    title: latestCompilation.title,
    description: latestCompilation.description,
    tags: Array.isArray(latestCompilation.tags) ? latestCompilation.tags : (latestTags.tags || []),
    language: latestTags.language || 'es',
    channel: latestCompilation.channelName || latestCompilation.channelId,
    videoPath: latestCompilation.videoPath,
    durationSec: latestCompilation.durationSec,
    modelsCount: Array.isArray(latestCompilation.modelIds) ? latestCompilation.modelIds.length : 0,
    youtubeUrl: latestCompilation.youtubeUrl || (latestCompilation.youtubeVideoId ? `https://youtube.com/watch?v=${latestCompilation.youtubeVideoId}` : null),
    publishedAt: latestCompilation.publishedAt ? fmtBogota(latestCompilation.publishedAt) : null,
    errorMessage: latestCompilation.errorMessage || null,
    facebook: facebookState(latestCompilation),
  } : null;

  return {
    kpis,
    latest,
    channels,
    upcoming: {
      title,
      description,
      channel: todayChannel,
      language: currentLang,
      languageLabel: currentLang === 'en' ? 'Inglés (🇬🇧 EN)' : 'Español (🇪🇸 ES)',
      hero: selection.hero,
      modelsCount: selection.allSelected.length,
      durationSec: selection.totalDurationSec,
      timestamps: selection.timestamps,
      videoPath: latestCompilation?.videoPath || null,
      tags
    }
  };
}

// Obtener lista completa de modelos con su estado de rotación
export async function getHorizontalModels(filter = 'all') {
  const currentLang = await getNextLanguage();
  const selection = await getUpcomingSelection(null, currentLang);
  const turnIds = new Set(selection.allSelected.map(m => m.id));

  const allPosts = await prisma.reelPost.findMany({
    where: { ...legacyOnly, approved: true },
    orderBy: [{ id: 'desc' }]
  });

  const mapped = allPosts.map(p => {
    const isHero = p.id === selection.hero?.id;
    const isTurn = turnIds.has(p.id);
    const turnPos = selection.allSelected.findIndex(m => m.id === p.id);

    return {
      id: p.id,
      assetId: p.assetId,
      videoPath: p.videoPath,
      title: p.assetTitle || p.title || `Modelo ${p.id}`,
      duration: Math.round(p.durationSec || 9),
      isHero,
      turnPosition: turnPos >= 0 ? turnPos + 1 : null,
      uses: p.horizontalUsesCount || 0,
      lastUsedAt: p.lastUsedInHorizontal,
      restDays: p.lastUsedInHorizontal ? Math.max(0, Math.floor((Date.now() - new Date(p.lastUsedInHorizontal).getTime()) / (1000 * 60 * 60 * 24))) : 99,
      status: isHero ? 'hero' : isTurn ? 'turn' : 'rest',
      thumb: null
    };
  });

  if (filter === 'turn') {
    return mapped
      .filter(m => m.status === 'hero' || m.status === 'turn')
      .sort((a, b) => (a.turnPosition || 99) - (b.turnPosition || 99));
  }
  if (filter === 'rest') return mapped.filter(m => m.status === 'rest');
  return mapped;
}

// Historial de compilaciones creadas
export async function getHorizontalHistory() {
  const list = await prisma.horizontalCompilation.findMany({
    orderBy: { createdAt: 'desc' },
    take: 30
  });

  return list.map(item => ({
    id: String(item.id),
    title: item.title,
    channel: item.channelName || item.channelId,
    channelHandle: `@${item.channelName || item.channelId}`,
    date: item.publishedAt ? new Date(item.publishedAt).toLocaleDateString('es-ES', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : 'Pendiente',
    duration: item.durationSec ? `${Math.floor(item.durationSec / 60)}:${String(Math.floor(item.durationSec % 60)).padStart(2, '0')} min` : '2:50 min',
    videoPath: item.videoPath,
    youtubeUrl: item.youtubeUrl || (item.youtubeVideoId ? `https://youtube.com/watch?v=${item.youtubeVideoId}` : null),
    fbSynced: item.fbSynced,
    facebook: facebookState(item),
    status: item.status,
    errorMessage: item.errorMessage || null,
    language: (item.tags && typeof item.tags === 'object' && item.tags.language) || 'es',
    tags: Array.isArray(item.tags) ? item.tags : (item.tags?.tags || []),
    modelsCount: Array.isArray(item.modelIds) ? item.modelIds.length : 20,
    fileSize: item.fileSizeB ? `${(item.fileSizeB / (1024 * 1024)).toFixed(1)} MB` : '42.0 MB'
  }));
}

// Genera el archivo .mp4 con FFmpeg uniendo los 20 clips con fondo desenfocado y logo
export async function renderHorizontalVideo(models) {
  ensureDirs();
  const logoPath = getLogoAbsPath();
  const timestamp = Date.now();
  const tempDir = path.resolve(HORIZONTAL_DIR, `render_${timestamp}`);
  fs.mkdirSync(tempDir, { recursive: true });

  const processedClips = [];

  try {
    for (let i = 0; i < models.length; i++) {
      const model = models[i];
      const rawVideoPath = path.resolve('uploads', String(model.videoPath || '').replace(/^\/+/, ''));
      if (!fs.existsSync(rawVideoPath)) continue;

      const outClip = path.join(tempDir, `clip_${i}.mp4`);

      // Filtro FFmpeg: fondo desenfocado + figura nítida al centro + logo opcional en top-left
      let filter = `[0:v]scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080,gblur=sigma=30,eq=brightness=-0.15[bg];[0:v]scale=-1:1080[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2[base]`;
      let inputs = `-stream_loop -1 -i "${rawVideoPath}"`;

      if (logoPath) {
        inputs += ` -i "${logoPath}"`;
        filter += `;[1:v]scale=320:-1[logo];[base][logo]overlay=40:40[v]`;
      } else {
        filter += `;[base]null[v]`;
      }

      // Asegurar mínimo 10 segundos para capítulos nativos de YouTube
      const cmd = `ffmpeg -y ${inputs} -filter_complex "${filter}" -map "[v]" -map 0:a? -c:v libx264 -preset veryfast -threads 4 -crf 23 -r 24 -c:a aac -ar 48000 -ac 2 -b:a 128k -t ${CLIP_SECONDS} "${outClip}"`;
      await execAsync(cmd);
      processedClips.push(outClip);
    }

    if (processedClips.length === 0) throw new Error('No se pudo procesar ningún clip de video.');

    // Concatenación demuxer
    const listFile = path.join(tempDir, 'concat_list.txt');
    const fileContent = processedClips.map(p => `file '${p.replace(/\\/g, '/')}'`).join('\n');
    fs.writeFileSync(listFile, fileContent, 'utf8');

    const finalOutPath = path.join(COMPLETED_DIR, `compilation_${timestamp}.mp4`);
    const concatCmd = `ffmpeg -y -f concat -safe 0 -i "${listFile}" -c copy -movflags +faststart "${finalOutPath}"`;
    await execAsync(concatCmd);

    const stats = fs.statSync(finalOutPath);
    return {
      filePath: finalOutPath,
      relPath: `horizontal/completed/compilation_${timestamp}.mp4`,
      sizeB: stats.size,
      durationSec: processedClips.length * CLIP_SECONDS
    };
  } finally {
    // Limpieza de clips temporales
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  }
}

// Ejecuta la creación y registro de una recopilación
export async function createCompilation({ heroId = null, channelName = null, title = null, description = null, tags = null, language = null, render = false, excludeIds = [], softExcludeIds = [] }) {
  const currentLang = language || await getNextLanguage();
  const selection = await getUpcomingSelection(heroId, currentLang, { excludeIds, softExcludeIds });
  const channels = await getChannelSchedule();
  const targetChannel = channelName || channels.find(c => c.status === 'today')?.name || ROTATION_ORDER[0];

  const heroName = (selection.hero?.assetTitle || selection.hero?.title || '').replace(/^STL\s*[-–:]\s*/i, '');
  const finalTitle = title || (currentLang === 'en'
    ? `🔥 TOP 20 Best 3D Printable Models: ${heroName} & More | Premium STL Files`
    : `🔥 TOP 20 Mejores Modelos 3D de Acción & Anime: ${heroName} y Más | Archivos STL Premium`);
  let finalDescription = description || buildDescription(selection.timestamps, currentLang);
  // Enlaces cortos propios en los capítulos (stlgratis.com/v/xxxxx), con el canal en la campaña UTM
  finalDescription = await shortenChapterLinks(finalDescription, selection.timestamps, targetChannel);

  let videoData = { relPath: null, sizeB: 0, durationSec: selection.totalDurationSec };

  if (render) {
    videoData = await renderHorizontalVideo(selection.allSelected);
  }

  // Preparamos los tags y guardamos el idioma
  const tagsObj = {
    ...(tags && typeof tags === 'object' ? tags : { tags: Array.isArray(tags) ? tags : [] }),
    language: currentLang
  };

  // Crear registro en la BD
  const record = await prisma.horizontalCompilation.create({
    data: {
      title: finalTitle,
      description: finalDescription,
      tags: tagsObj,
      channelId: targetChannel.toLowerCase(),
      channelName: targetChannel,
      heroPostId: selection.hero?.id || null,
      modelIds: selection.allSelected.map(m => m.id),
      durationSec: videoData.durationSec,
      fileSizeB: videoData.sizeB,
      videoPath: videoData.relPath,
      status: 'READY'
    }
  });

  // Actualizar cooldown de los modelos usados
  const now = new Date();
  await prisma.reelPost.updateMany({
    where: { id: { in: selection.allSelected.map(m => m.id) } },
    data: {
      lastUsedInHorizontal: now,
      horizontalUsesCount: { increment: 1 }
    }
  });

  // Guardar último canal usado para rotar el siguiente
  await prisma.systemSetting.upsert({
    where: { key: SETTINGS.LAST_CHANNEL },
    create: { key: SETTINGS.LAST_CHANNEL, value: targetChannel, description: 'Último canal donde se publicó un video horizontal' },
    update: { value: targetChannel }
  });

  // Guardar último idioma usado para alternar el siguiente (ES <-> EN)
  await prisma.systemSetting.upsert({
    where: { key: SETTINGS.LAST_LANGUAGE },
    create: { key: SETTINGS.LAST_LANGUAGE, value: currentLang, description: 'Último idioma en que se generó un video horizontal (es / en)' },
    update: { value: currentLang }
  });

  return record;
}

// Publica a YouTube
export async function publishToYouTube(compilationId) {
  const record = await prisma.horizontalCompilation.findUnique({ where: { id: Number(compilationId) } });
  if (!record) throw new Error('Recopilación no encontrada');
  if (record.status === 'PUBLISHED' && record.youtubeVideoId) throw new Error('Esta recopilación ya está publicada en YouTube');

  let videoAbsPath = null;
  if (record.videoPath) {
    videoAbsPath = path.resolve('uploads', record.videoPath);
  }

  if (!videoAbsPath || !fs.existsSync(videoAbsPath)) {
    throw new Error('El archivo de video renderizado no se encuentra en el servidor.');
  }

  const tagsToSend = Array.isArray(record.tags) 
    ? record.tags 
    : (record.tags?.tags || ['STL', '3D Printing', 'Modelos 3D', 'Impresion 3D', 'STLGratis']);

  const result = await youtube.uploadHorizontalVideo({
    channelId: record.channelId,
    videoAbsPath,
    title: record.title,
    description: record.description,
    tags: tagsToSend,
    privacyStatus: 'public'
  });

  const updated = await prisma.horizontalCompilation.update({
    where: { id: record.id },
    data: {
      youtubeVideoId: result.id,
      youtubeUrl: result.url,
      status: 'PUBLISHED',
      publishedAt: new Date()
    }
  });

  return updated;
}

/** Última recopilación generada con video que aún no se ha publicado (la que sube el botón "Publicar"). */
export async function latestReadyCompilation() {
  return prisma.horizontalCompilation.findFirst({
    where: { status: 'READY', videoPath: { not: null } },
    orderBy: { id: 'desc' },
  });
}

// ─── Facebook: el mismo video horizontal se publica como video normal en una Página (rotan todas) ───

// "tags" guarda { tags, language, facebook } (los registros viejos pueden tener solo el array de tags)
const tagsObject = (record) => (record?.tags && typeof record.tags === 'object' && !Array.isArray(record.tags))
  ? record.tags
  : { tags: Array.isArray(record?.tags) ? record.tags : [] };
const facebookInfo = (record) => tagsObject(record).facebook || null;

// Recopilaciones que se están subiendo a Facebook ahora mismo (evita doble publicación por doble clic)
const fbRunning = new Set();

/** Estado de Facebook de una recopilación para el panel. */
function facebookState(record) {
  const info = facebookInfo(record) || {};
  return {
    published: Boolean(record.fbSynced),
    publishing: fbRunning.has(record.id),
    pageName: info.pageName || null,
    url: info.url || null,
    publishedAt: info.publishedAt ? fmtBogota(info.publishedAt) : null,
    error: record.fbSynced ? null : (info.error || null),
    commentError: info.commentError || null,
  };
}

/** Página de Facebook en turno: la siguiente a la última usada (empieza por la principal). */
export async function nextFacebookPage() {
  return (await facebookSchedule(1))[0] || null;
}

/** Las próximas `count` Páginas de la rotación de Facebook (hoy, mañana, en 2 días…), empezando por la de turno. */
async function facebookSchedule(count) {
  const pages = await listFacebookPages();
  if (!pages.length) return [];
  const last = (await prisma.systemSetting.findUnique({ where: { key: SETTINGS.LAST_FB_PAGE } }))?.value;
  const idx = pages.findIndex(p => p.id === String(last));
  return Array.from({ length: count }, (_, i) => pages[(idx + 1 + i) % pages.length]);
}

const slugify = (v) => String(v || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');

/**
 * Texto del video y primer comentario para Facebook, con enlaces cortos propios (source "facebook")
 * y la Página en la campaña UTM, para medir los clics de cada Página por separado.
 */
async function facebookTexts(record, page) {
  const language = tagsObject(record).language === 'en' ? 'en' : 'es';
  const campaign = `horizontal_fb_${slugify(page.name) || page.id}`;
  const withUtm = (link) => {
    try {
      const url = new URL(link);
      url.searchParams.set('utm_source', 'facebook');
      url.searchParams.set('utm_medium', 'video');
      url.searchParams.set('utm_campaign', campaign);
      return url.toString();
    } catch {
      return link;
    }
  };
  const shorten = async (targetUrl, label) => {
    try {
      return (await createShortLink({ targetUrl, source: 'facebook', label: `${page.name} · horizontal · ${label}`, refType: 'horizontal', refId: record.id })) || targetUrl;
    } catch (e) {
      console.warn('[HORIZONTAL][FB] No se pudo acortar un enlace:', e.message);
      return targetUrl;
    }
  };

  const ids = (Array.isArray(record.modelIds) ? record.modelIds : []).map(Number).filter(Boolean);
  const reels = ids.length ? await prisma.reelPost.findMany({ where: { id: { in: ids } } }) : [];
  if (reels.some(isOriginal)) throw invalid('La selección contiene originales sin autorización para largos', 409);
  const reelMap = new Map(reels.map(r => [r.id, r]));
  const assetIds = reels.map(r => r.assetId).filter(Boolean);
  const assets = assetIds.length
    ? await prisma.asset.findMany({ where: { id: { in: assetIds } }, select: { id: true, titleEn: true, title: true, slug: true } })
    : [];
  const assetMap = new Map(assets.map(a => [a.id, a]));

  const lines = [];
  let hero = null;
  for (const [i, id] of ids.entries()) {
    const reel = reelMap.get(id);
    if (!reel) continue;
    const asset = reel.assetId ? assetMap.get(reel.assetId) : null;
    const name = String((language === 'en' && asset) ? (asset.titleEn || asset.title) : (reel.assetTitle || reel.title || `Modelo ${reel.id}`))
      .replace(/^STL\s*[-–:]\s*/i, '');
    const link = await shorten(withUtm(modelLink(asset, reel, language)), `#${i + 1} ${name}`);
    if (!hero) hero = { name, link };
    lines.push(`#${i + 1} ${name} → ${link}`);
  }
  const site = await shorten(withUtm(language === 'en' ? 'https://stlgratis.com/en/' : 'https://stlgratis.com/'), 'web');
  const hashtags = (tagsObject(record).tags || []).slice(0, 8).map(t => `#${String(t).replace(/[#\s]+/g, '')}`).filter(t => t.length > 1).join(' ');

  const description = language === 'en'
    ? `🔥 The 20 3D models in this compilation, ready to download and print in resin or filament:\n\n${lines.join('\n')}\n\n🔗 All the models at ${site}${hashtags ? `\n\n${hashtags}` : ''}`
    : `🔥 Los 20 modelos 3D de esta recopilación, listos para descargar e imprimir en resina o filamento:\n\n${lines.join('\n')}\n\n🔗 Todos los modelos en ${site}${hashtags ? `\n\n${hashtags}` : ''}`;
  const firstComment = language === 'en'
    ? `${hero ? `🔗 Download #1 ${hero.name}: ${hero.link}\n` : ''}🌐 All the models: ${site}`
    : `${hero ? `🔗 Descarga el #1 ${hero.name}: ${hero.link}\n` : ''}🌐 Todos los modelos: ${site}`;
  return { description, firstComment };
}

/**
 * Publica una recopilación ya generada en la Página de Facebook en turno (video normal 16:9 + primer comentario).
 * Con background: true valida, devuelve enseguida y la subida sigue en segundo plano (el panel consulta el estado).
 */
export async function publishToFacebook(compilationId, { background = false } = {}) {
  if (!metaConfigured()) throw new Error('Facebook no está configurado en el servidor (faltan las claves META_ del .env)');
  const record = await prisma.horizontalCompilation.findUnique({ where: { id: Number(compilationId) } });
  if (!record) throw new Error('Recopilación no encontrada');
  if (record.fbSynced) throw new Error('Esta recopilación ya está publicada en Facebook');
  if (fbRunning.has(record.id)) throw new Error('Esta recopilación ya se está publicando en Facebook');
  const videoAbsPath = record.videoPath ? path.resolve('uploads', record.videoPath) : null;
  if (!videoAbsPath || !fs.existsSync(videoAbsPath)) throw new Error('El archivo de video renderizado no se encuentra en el servidor.');

  fbRunning.add(record.id);
  const run = async () => {
    let page = null;
    try {
      page = await nextFacebookPage();
      if (!page) throw new Error('No hay Páginas de Facebook asignadas al usuario del sistema');
      const texts = await facebookTexts(record, page);
      const result = await publishFacebookVideo({
        pageId: page.id, videoAbsPath, title: record.title, description: texts.description, firstComment: texts.firstComment,
      });
      await prisma.systemSetting.upsert({
        where: { key: SETTINGS.LAST_FB_PAGE },
        create: { key: SETTINGS.LAST_FB_PAGE, value: page.id, description: 'Última Página de Facebook donde se publicó un video horizontal' },
        update: { value: page.id },
      });
      const fresh = await prisma.horizontalCompilation.findUnique({ where: { id: record.id } });
      const updated = await prisma.horizontalCompilation.update({
        where: { id: record.id },
        data: {
          fbSynced: true,
          fbPostId: result.id,
          tags: {
            ...tagsObject(fresh || record),
            facebook: {
              pageId: page.id, pageName: page.name, url: result.url, commentId: result.commentId,
              ...(result.commentError && { commentError: result.commentError }),
              publishedAt: new Date().toISOString(),
            },
          },
        },
      });
      console.log(`[HORIZONTAL][FB] Recopilación ${record.id}: publicada en ${page.name} → ${result.url}`);
      return updated;
    } catch (e) {
      console.error(`[HORIZONTAL][FB] Recopilación ${record.id}: falló la publicación en Facebook:`, e.message);
      const fresh = await prisma.horizontalCompilation.findUnique({ where: { id: record.id } }).catch(() => null);
      await prisma.horizontalCompilation.update({
        where: { id: record.id },
        data: { tags: { ...tagsObject(fresh || record), facebook: { ...(page && { pageId: page.id, pageName: page.name }), error: e.message } } },
      }).catch(() => {});
      throw e;
    } finally {
      fbRunning.delete(record.id);
    }
  };

  if (background) {
    run().catch(() => {});
    return { started: true, id: record.id };
  }
  return run();
}

// ─── Publicación automática: un video horizontal al día a una hora fija (hora de Colombia) ───

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

async function autoSettings() {
  const rows = await prisma.systemSetting.findMany({ where: { key: { in: [SETTINGS.AUTO_ENABLED, SETTINGS.DAILY_TIME, SETTINGS.LAST_AUTO_DAY] } } });
  const byKey = Object.fromEntries(rows.map(r => [r.key, r.value]));
  const time = String(byKey[SETTINGS.DAILY_TIME] || '').trim();
  return {
    enabled: String(byKey[SETTINGS.AUTO_ENABLED] ?? 'true').toLowerCase() !== 'false',
    time: TIME_RE.test(time) ? time : DEFAULT_DAILY_TIME,
    lastDay: byKey[SETTINGS.LAST_AUTO_DAY] || null,
  };
}

// Colombia no cambia de hora: siempre UTC-5
const bogotaDay = (ms = Date.now()) => new Date(ms - 5 * 3600 * 1000).toISOString().slice(0, 10);
/** Instante real de una hora "HH:MM" de Colombia en el día "YYYY-MM-DD". */
const bogotaInstant = (day, time) => new Date(`${day}T${time}:00-05:00`);

const fmtBogota = (date) => new Date(date).toLocaleString('es-CO', {
  timeZone: 'America/Bogota', weekday: 'short', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit',
});

let autoRunning = false;

// 3 videos largos al día, uno por canal, separados SLOT_GAP_MIN minutos desde la hora diaria
const SLOT_GAP_MIN = 120;
// Un modelo no se repite en el mismo canal durante estos días (si hay modelos suficientes)
const CHANNEL_REST_DAYS = 3;
const slotKey = (channel) => `HORIZONTAL_AUTO_DAY:${channel}`;

/** Turnos de hoy: [{ channel, at }] — el primer canal a la hora diaria y los demás cada 2 h. */
export function dailySlots(day, time) {
  const base = bogotaInstant(day, time).getTime();
  return ROTATION_ORDER.map((channel, i) => ({ channel, at: new Date(base + i * SLOT_GAP_MIN * 60000) }));
}

/** ¿Ya se publicó hoy (día de Colombia) un video horizontal en YouTube (en ese canal, o en cualquiera)? */
async function publishedToday(day, channel = null) {
  const found = await prisma.horizontalCompilation.findFirst({
    where: { status: 'PUBLISHED', publishedAt: { gte: bogotaInstant(day, '00:00') }, ...(channel && { channelName: channel }) },
    select: { id: true },
  });
  return Boolean(found);
}

/** Reels usados hoy en cualquier canal, y heroes de hoy (para que cada canal abra distinto y no se repita nada). */
async function usedToday(day) {
  const rows = await prisma.horizontalCompilation.findMany({
    where: { createdAt: { gte: bogotaInstant(day, '00:00') } },
    select: { modelIds: true, heroPostId: true, fbSynced: true },
  });
  return {
    modelIds: [...new Set(rows.flatMap(r => (Array.isArray(r.modelIds) ? r.modelIds : [])).map(Number).filter(Boolean))],
    fbDone: rows.some(r => r.fbSynced),
  };
}

/** Reels que salieron en ese canal en los últimos días (se evitan si hay suficientes). */
async function usedInChannel(channel, days = CHANNEL_REST_DAYS) {
  const rows = await prisma.horizontalCompilation.findMany({
    where: { channelName: channel, createdAt: { gte: new Date(Date.now() - days * 86400000) } },
    select: { modelIds: true },
  });
  return [...new Set(rows.flatMap(r => (Array.isArray(r.modelIds) ? r.modelIds : [])).map(Number).filter(Boolean))];
}

/** Cambia la hora fija diaria ("HH:MM", hora de Colombia) de la publicación automática. */
export async function setAutoDailyTime(time) {
  const value = String(time || '').trim();
  if (!TIME_RE.test(value)) throw new Error('Hora inválida (usa HH:MM)');
  await prisma.systemSetting.upsert({
    where: { key: SETTINGS.DAILY_TIME },
    update: { value },
    create: { key: SETTINGS.DAILY_TIME, value, description: 'Hora diaria (Colombia) del video horizontal automático' },
  });
  return autoSettings();
}

/** Hora real del próximo video horizontal (label) y una nota que la explica, en hora de Colombia. */
export async function nextAutoPublishInfo() {
  const cfg = await autoSettings();
  if (!cfg.enabled) return { label: 'Automático apagado', note: 'No se publican solos' };
  if (autoRunning) return { label: 'Publicando ahora…', note: 'Generando el video y subiéndolo a YouTube y Facebook' };
  const slots = await dailyStatus();
  const next = slots.find(s => s.state === 'pending');
  const tomorrow = dailySlots(bogotaDay(Date.now() + 86400000), cfg.time)[0];
  return {
    label: next ? `${fmtBogota(next.at)} · ${next.channel}` : `${fmtBogota(tomorrow.at)} · ${tomorrow.channel}`,
    note: `3 al día, uno por canal: ${slots.map(s => `${s.channel} ${s.time}`).join(' · ')}`,
    slots,
  };
}

/** Estado de los 3 turnos de hoy: { channel, at, time, state: 'done' | 'failed' | 'pending', url? }. */
export async function dailyStatus() {
  const cfg = await autoSettings();
  const today = bogotaDay();
  const marks = await prisma.systemSetting.findMany({ where: { key: { in: ROTATION_ORDER.map(slotKey) } } });
  const markOf = Object.fromEntries(marks.map(m => [m.key, m.value]));
  const todays = await prisma.horizontalCompilation.findMany({
    where: { createdAt: { gte: bogotaInstant(today, '00:00') } },
    orderBy: { id: 'desc' },
    select: { channelName: true, status: true, youtubeUrl: true },
  });
  return dailySlots(today, cfg.time).map(({ channel, at }) => {
    const rec = todays.find(r => r.channelName === channel);
    const state = rec?.status === 'PUBLISHED' ? 'done' : (markOf[slotKey(channel)] === today ? (rec ? 'failed' : 'running') : 'pending');
    return {
      channel, at, state, url: rec?.youtubeUrl || null,
      time: new Date(at).toLocaleTimeString('es-CO', { timeZone: 'America/Bogota', hour: '2-digit', minute: '2-digit', hour12: false }),
    };
  });
}

/**
 * Lo llama el worker de reels cada minuto. Cada día hay 3 turnos, uno por canal (hora diaria, +2 h, +4 h). En cada turno
 * genera una recopilación sin ningún modelo ya usado hoy en otro canal (y, si alcanzan, sin los usados en ese canal en
 * los últimos 3 días), cada canal abre con un reel distinto, y la sube a YouTube. Solo el primer video del día sale
 * también en Facebook (una Página al día, rotando). Un solo intento por turno: si falla, avisa y no se reintenta.
 * Si el servidor estaba caído, los turnos atrasados de ese día salen al volver, uno tras otro.
 */
export async function publishDueHorizontal({ notify } = {}) {
  if (autoRunning) return;
  const cfg = await autoSettings();
  if (!cfg.enabled) return;
  const today = bogotaDay();
  const marks = await prisma.systemSetting.findMany({ where: { key: { in: ROTATION_ORDER.map(slotKey) } } });
  const markOf = Object.fromEntries(marks.map(m => [m.key, m.value]));
  const slot = dailySlots(today, cfg.time).find(s => Date.now() >= s.at.getTime() && markOf[slotKey(s.channel)] !== today);
  if (!slot) return;
  const channel = slot.channel;

  autoRunning = true;
  let record = null;
  let hero = null;
  try {
    // Se marca el turno antes de empezar: si algo falla no se reintenta en bucle cada minuto
    await prisma.systemSetting.upsert({
      where: { key: slotKey(channel) },
      create: { key: slotKey(channel), value: today, description: `Último día (Colombia) en que se intentó el video horizontal automático de ${channel}` },
      update: { value: today },
    });
    await prisma.systemSetting.upsert({
      where: { key: SETTINGS.LAST_AUTO_DAY },
      create: { key: SETTINGS.LAST_AUTO_DAY, value: today, description: 'Último día (Colombia) en que se intentó el video horizontal automático' },
      update: { value: today },
    });
    // Si hoy ya se publicó uno a mano en este canal, no se duplica
    if (await publishedToday(today, channel)) return;

    const used = await usedToday(today);
    const recentInChannel = await usedInChannel(channel);
    // Cada canal abre con un reel distinto: el más reciente publicado que no haya salido hoy en ningún video
    const recent = await prisma.reelPost.findMany({
      where: { status: 'PUBLISHED', ...legacyOnly, approved: true, id: { notIn: used.modelIds.length ? used.modelIds : [0] } },
      orderBy: { publishedAt: 'desc' },
      take: 15,
    });
    hero = recent.find(hasVideoFile) || null;
    console.log(`[HORIZONTAL] ${today} ${channel}: generando la recopilación (abre con el reel ${hero?.id ?? 'por defecto'}, evita ${used.modelIds.length} de hoy y ${recentInChannel.length} recientes del canal)…`);
    try {
      record = await createCompilation({ heroId: hero?.id || null, channelName: channel, render: true, excludeIds: used.modelIds, softExcludeIds: recentInChannel });
      if (!record.videoPath) throw new Error('No se generó el archivo de video de la recopilación');
      const published = await publishToYouTube(record.id);
      console.log(`[HORIZONTAL] ${today} ${channel}: publicado → ${published.youtubeUrl}`);
    } catch (e) {
      console.error(`[HORIZONTAL] ${today} ${channel}: falló la publicación automática:`, e.message);
      if (record) {
        await prisma.horizontalCompilation.update({ where: { id: record.id }, data: { status: 'FAILED', errorMessage: e.message } }).catch(() => {});
      }
      if (hero) {
        await notify?.({
          post: hero,
          title: 'Video horizontal: no se pudo publicar',
          detail: `La recopilación automática de hoy para ${channel} falló.\n\nError: ${e.message}\n\nNo se reintenta sola; puedes publicarla a mano desde "Videos Horizontales".`,
        }).catch(() => {});
      }
    }
    // Facebook: un solo video largo al día (el primero que salga), en la Página en turno
    try {
      if (record?.videoPath && metaConfigured() && !used.fbDone) await publishToFacebook(record.id);
    } catch (e) {
      console.error(`[HORIZONTAL] ${today}: falló la publicación en Facebook:`, e.message);
      if (hero) {
        await notify?.({
          post: hero,
          title: 'Video horizontal: no se pudo publicar en Facebook',
          detail: `La recopilación se generó pero Facebook falló.\n\nError: ${e.message}\n\nPuedes publicarla a mano con "Publicar en Facebook" en "Videos Horizontales".`,
        }).catch(() => {});
      }
    }
  } finally {
    autoRunning = false;
  }
}

export default {
  ensureDirs,
  publishDueHorizontal,
  dailyStatus,
  nextAutoPublishInfo,
  setAutoDailyTime,
  latestReadyCompilation,
  publishToFacebook,
  nextFacebookPage,
  getChannelSchedule,
  getNextLanguage,
  getUpcomingSelection,
  generateAiMetadata,
  getHorizontalStatus,
  getHorizontalModels,
  getHorizontalHistory,
  createCompilation,
  publishToYouTube
};
