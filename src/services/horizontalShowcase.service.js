import { invalid, bogotaDay as dateInBogota } from '../utils/reelOriginals.js';
import { channels as ROTATION_ORDER, dailySlots, defaultLanguage, shiftDay, collectSources, planModels, describe, validTime, clock } from './horizontalPlan.js';
import { libraryStats, resolveCut, mediaExists } from './horizontalLibrary.js';
import { renderShowcase } from './horizontalRender.js';
import { renderThumbnail } from './horizontalThumbnail.js';
import { setShortCover } from './youtube.service.js';
import { randomUUID } from 'node:crypto';
import { isAssetNSFW } from '../middlewares/nsfwFilter.js';
export { dailySlots };
export const bogotaDay = (date = Date.now()) => dateInBogota(date);
import fs from 'fs';
import path from 'path';
import { PrismaClient } from '@prisma/client';
import youtube, { listChannels as youtubeChannels } from './youtube.service.js';
import { createShortLink } from './shortLinks.service.js';
import { metaConfigured, listFacebookPages, publishFacebookVideo } from './metaReels.service.js';
import { canRetry413, deliverHorizontal } from './facebookDelivery.js';

export const prisma = new PrismaClient();
const SETTINGS = {
  AUTO_ENABLED: 'HORIZONTAL_AUTO_ENABLED', // "false" apaga la publicación automática
  DAILY_TIME: 'HORIZONTAL_DAILY_TIME', // hora fija diaria "HH:MM" en hora de Colombia (por defecto 15:00)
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

function getLogoAbsPath() {
  const custom = path.join(BRANDING_DIR, 'logo_watermark.png');
  if (fs.existsSync(custom)) return custom;
  const frontLogo = path.resolve('..', 'front_next', 'public', 'nuevo_horizontal.png');
  if (fs.existsSync(frontLogo)) return frontLogo;
  return null;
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


const fmtBogota = date => new Date(date).toLocaleString('es-CO',{timeZone:'America/Bogota',day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'});
const midnight = day => new Date(day + 'T00:00:00-05:00');
const slotKey = channel => 'HORIZONTAL_AUTO_DAY:' + channel;
const lastErrorKey = 'HORIZONTAL_MANUAL_ERROR';
const setting = (key,value) => prisma.systemSetting.upsert({where:{key},create:{key,value},update:{value}});
const report = e => String(e?.message || 'Error de recopilación').split('\n')[0].slice(0,320);
const norm = v => String(v||'').toLowerCase().trim().replace(/^@/,'');
const accountOf = (accounts,name) => accounts.find(a => [a.title,a.handle,a.id].some(v=>norm(v)===norm(name)));
const running = new Set();

async function autoSettings() {
  const rows = await prisma.systemSetting.findMany({where:{key:{in:[SETTINGS.AUTO_ENABLED,SETTINGS.DAILY_TIME,lastErrorKey]}}});
  const get = key => rows.find(r=>r.key===key)?.value;
  const time = get(SETTINGS.DAILY_TIME) || DEFAULT_DAILY_TIME;
  return {enabled:validTime(time) && get(SETTINGS.AUTO_ENABLED)!=='false',time:validTime(time)?time:DEFAULT_DAILY_TIME,
    lastError:validTime(time)?get(lastErrorKey)||null:'La hora base debe ser anterior a las 20:00'};
}

export async function setAutoDailyTime(time,enabled) {
  if (!validTime(time) || (enabled!==undefined && typeof enabled!=='boolean')) throw invalid('Usa HH:MM de 00:00 a 19:59 de Bogotá');
  await prisma.$transaction([setting(SETTINGS.DAILY_TIME,time),...(enabled===undefined?[]:[setting(SETTINGS.AUTO_ENABLED,String(enabled))])]);
  return autoSettings();
}

// Exclusión entre procesos. Un trabajo interrumpido no deja un cerrojo permanente.
const lockKey = 'HORIZONTAL_RENDER_LOCK';
async function reserveJob() {
  if (running.size) throw invalid('Hay un montaje en curso',409);
  const token = randomUUID();
  const stale = new Date(Date.now()-10*60000);
  const previous = await prisma.systemSetting.findUnique({where:{key:lockKey}});
  if (!previous) {
    try { await prisma.systemSetting.create({data:{key:lockKey,value:token}}); }
    catch (e) { if (e.code==='P2002') throw invalid('Hay un montaje en curso',409); throw e; }
  } else {
    const claim = await prisma.systemSetting.updateMany({where:{key:lockKey,OR:[{value:''},{updatedAt:{lt:stale}}]},data:{value:token}});
    if (!claim.count) throw invalid('Hay un montaje en curso',409);
  }
  running.add(token);
  const heartbeat = setInterval(()=>prisma.systemSetting.updateMany({where:{key:lockKey,value:token},data:{updatedAt:new Date()}})
    .catch(e=>console.warn('[HORIZONTAL]',report(e))),60000);
  heartbeat.unref();
  return async () => {
    clearInterval(heartbeat);
    running.delete(token);
    await prisma.systemSetting.updateMany({where:{key:lockKey,value:token},data:{value:''}});
  };
}

export function publicModel(asset) {
  return Boolean(asset?.slug && asset.status==='PUBLISHED' && !isAssetNSFW(asset));
}

async function inventory(day) {
  const [reels, history] = await Promise.all([
    prisma.reelPost.findMany({where:{status:'PUBLISHED',approved:true,simulated:false,publishedAt:{lte:new Date()},assetId:{not:null}},
      select:{id:true,assetId:true,assetTitle:true,title:true,link:true,durationSec:true,videoPath:true,approved:true,status:true,
        publishedAt:true,simulated:true,horizontalUsesCount:true,lastUsedInHorizontal:true,trendInfo:true,results:true}}),
    prisma.horizontalCompilation.findMany({where:{status:'PUBLISHED',publishedAt:{gte:midnight(shiftDay(day,-14))}},
      select:{modelIds:true,channelName:true,status:true,publishedAt:true}}),
  ]);
  const assetMap = new Map(reels.map(r=>[r.id,r.assetId]));
  const missing = [...new Set(history.flatMap(h=>h.modelIds||[]).filter(id=>Number.isInteger(id)&&!assetMap.has(id)))];
  if (missing.length) for (const r of await prisma.reelPost.findMany({where:{id:{in:missing}},select:{id:true,assetId:true}})) assetMap.set(r.id,r.assetId);
  const sources = collectSources(reels,resolveCut,mediaExists);
  const assets = await prisma.asset.findMany({where:{id:{in:sources.map(m=>m.assetId)}},
    select:{id:true,slug:true,title:true,titleEn:true,status:true,categories:{select:{slug:true}},tags:{select:{slug:true}}}});
  const byId = new Map(assets.filter(publicModel).map(a=>[a.id,a]));
  const pool = sources.filter(r=>byId.get(r.assetId)?.slug).map(({results,trendInfo,...r})=>({...r,asset:byId.get(r.assetId)}));
  const clean = pool.filter(r=>r.clean).length;
  return {pool,stats:{models:pool.length,clean,legacy:pool.length-clean},
    history:history.map(h=>({...h,assets:(h.modelIds||[]).map(id=>assetMap.get(id)).filter(Boolean)}))};
}

async function selection(opts={},stock=null) {
  const day = bogotaDay();
  const channel = opts.channelName || ROTATION_ORDER[0];
  const language = opts.language || defaultLanguage(channel);
  if (!ROTATION_ORDER.includes(channel) || !['es','en'].includes(language)) throw invalid('Canal o idioma inválido');
  const {pool,history} = stock || await inventory(day);
  const list = planModels({pool,history,channel,day,facebook:opts.facebook??(channel===ROTATION_ORDER[0]),
    heroId:opts.heroId,selectionIds:opts.selectionIds});
  const models = list.map(m=>({...m,assetTitle:(language==='en' && m.asset.titleEn)||m.asset.title||m.assetTitle,
    modelUrl:channelTarget(modelLink(m.asset,m,language),channel)}));
  const seed = await prisma.horizontalCompilation.count({where:{channelName:channel}}) + ROTATION_ORDER.indexOf(channel)*401;
  return {models,channel,language,seed,day,...describe(models,channel,language,seed)};
}

export async function generateMetadata(opts={}) {
  const {models,channel,language,title,description,tags,selectionIds,timestamps,totalDurationSec} = await selection(opts);
  if (models.length<18) throw invalid('Faltan modelos estrenados para completar el turno (' + models.length + '/18)',409);
  return {title,description,tags,channel,language,selectionIds,timestamps,durationSec:totalDurationSec};
}

async function makeCompilation(opts,plan) {
  const {models,channel,language,seed,timestamps,selectionIds,day} = plan;
  if (models.length<18) throw invalid('Se requieren 18 modelos distintos como mínimo',409);
  const title = String(opts.title || plan.title).trim();
  const copy = String(opts.description || plan.description).trim();
  const tags = Array.isArray(opts.tags) ? opts.tags : plan.tags;
  if (!title || !copy || title.length>100 || copy.length>9000 || tags.some(t=>typeof t!=='string'||!t.trim()) ||
    tags.length>20 || tags.join(',').length>460 || /[<>]/.test(title+copy)) throw invalid('Revisa título, descripción y etiquetas');
  if (libraryStats().tracks !== 17) throw invalid('Completa la biblioteca de 17 pistas antes de montar',409);
  const thumbnailPath = 'horizontal/completed/cover_' + randomUUID() + '.jpg';
  const outputPath = path.resolve('uploads',thumbnailPath);
  ensureDirs();
  let video;
  try {
    const design = await renderThumbnail(models,{channel,language,seed,day,outputPath,hybrid:true,personalize:true,logoPath:getLogoAbsPath()});
    video = await renderShowcase(models,{channel,language,seed,logoPath:getLogoAbsPath()});
    const description = await shortenChapterLinks(copy,timestamps,channel);
    if (Buffer.byteLength(description)>4900) throw invalid('Descripción demasiado larga tras crear enlaces');
    const record = await prisma.horizontalCompilation.create({data:{
      title,description,tags:{tags,language,v2:true,day,seed,music:video.music,thumbnailPath,design,
        assets:models.map(m=>m.assetId),auto:Boolean(opts.auto)},
      channelId:channel.toLowerCase(),channelName:channel,heroPostId:models[0].id,modelIds:selectionIds,
      durationSec:video.durationSec,fileSizeB:video.sizeB,videoPath:video.relPath,status:'READY',
    }});
    return record;
  } catch (e) {
    await fs.promises.unlink(outputPath).catch(()=>{});
    if (video?.relPath) await fs.promises.unlink(path.resolve('uploads',video.relPath)).catch(()=>{});
    throw e;
  }
}

export async function startManual(opts) {
  const release = await reserveJob();
  try {
    const plan = await selection(opts);
    if (plan.models.length<18 || libraryStats().tracks!==17) throw invalid('Se requieren 18 modelos disponibles y las 17 pistas',409);
    await setting(lastErrorKey,'');
    makeCompilation(opts,plan).catch(async e=>{
      console.error('[HORIZONTAL] Manual:',report(e));
      await setting(lastErrorKey,report(e));
    }).finally(release).catch(e=>console.error('[HORIZONTAL]',report(e)));
    return {started:true};
  } catch(e) { await release(); throw e; }
}

async function publishedToday(channel,day=bogotaDay()) {
  return prisma.horizontalCompilation.findFirst({where:{
    channelName:channel,status:'PUBLISHED',publishedAt:{gte:midnight(day),lt:midnight(shiftDay(day,1))}},
    select:{id:true}});
}

async function validateSources(record,facebook=false) {
  if (!record?.tags?.v2) {
    const originals = await prisma.reelPost.count({where:{id:{in:record.modelIds},videoPath:{startsWith:'reels/original-'}}});
    if (originals) throw invalid('El archivo histórico contiene fuentes sin verificar',409);
    return;
  }
  const {pool,history} = await inventory(bogotaDay());
  const assets = record.tags.assets;
  if (!assets?.length || record.modelIds.length!==assets.length ||
      !record.modelIds.every((id,i)=>pool.some(m=>m.id===id && m.assetId===assets[i] && (!facebook || m.facebookEligible)))) {
    throw invalid('El archivo contiene modelos sin estreno, retirados o sin autorización para esta red',409);
  }
  if (!facebook && history.some(h=>bogotaDay(h.publishedAt)===bogotaDay() && h.assets.some(a=>assets.includes(a)))) {
    throw invalid('Alguna de estas figuras ya salió hoy. Prepara una selección nueva.',409);
  }
}

async function uploadRecord(id) {
  const record = await prisma.horizontalCompilation.findUnique({where:{id}});
  if (!record?.videoPath || !mediaExists(record.videoPath) || record.youtubeVideoId ||
      !['READY','FAILED'].includes(record.status)) throw invalid('Archivo no disponible o publicación ya iniciada',409);
  if (await publishedToday(record.channelName)) throw invalid('El canal ya publicó hoy',409);
  await validateSources(record);
  const account = accountOf(await youtubeChannels(),record.channelName || record.channelId);
  if (!account) throw invalid('El canal previsto no está conectado',409);
  const claim = await prisma.horizontalCompilation.updateMany({where:{id,status:record.status,youtubeVideoId:null},
    data:{status:'PUBLISHING',errorMessage:null}});
  if (!claim.count) throw invalid('Publicación ya iniciada',409);
  let result;
  try {
    result = await youtube.uploadHorizontalVideo({channelId:account.id,videoAbsPath:path.resolve('uploads',record.videoPath),
      title:record.title,description:record.description,tags:tagsObject(record).tags || [],privacyStatus:'public'});
  } catch(e) {
    await prisma.horizontalCompilation.update({where:{id},data:{status:'FAILED',errorMessage:report(e)}});
    throw e;
  }
  const now = new Date();
  const updated = await prisma.horizontalCompilation.update({where:{id},data:{channelId:account.id,youtubeVideoId:result.id,
    youtubeUrl:result.url,status:'PUBLISHED',publishedAt:now}});
  await prisma.reelPost.updateMany({where:{id:{in:record.modelIds}},data:{
    lastUsedInHorizontal:now,horizontalUsesCount:{increment:1}}}).catch(e=>console.warn('[HORIZONTAL]',report(e)));
  return updated;
}

export async function publishToYouTube(id) {
  const release = await reserveJob();
  try { return await uploadRecord(id); }
  finally { await release(); }
}

// La miniatura se adjunta tras el procesamiento de YouTube. Un fallo de portada no reenvía el vídeo.
const coverKey = id=>'HORIZONTAL_COVER:'+id;
let checking = false;
async function updateCovers() {
  if (checking) return;
  checking = true;
  try {
    const list = await prisma.horizontalCompilation.findMany({where:{status:'PUBLISHED',publishedAt:{gte:new Date(Date.now()-86400000)}},
      select:{id:true,channelId:true,youtubeVideoId:true,tags:true,publishedAt:true}});
    for (const r of list.filter(r=>r.tags?.thumbnailPath && r.youtubeVideoId)) {
      const key = coverKey(r.id);
      if (await prisma.systemSetting.findUnique({where:{key}})) continue;
      let status;
      try {
        status = await setShortCover({channelId:r.channelId,videoId:r.youtubeVideoId,filename:path.resolve('uploads',r.tags.thumbnailPath)});
      } catch(e) {
        console.warn('[HORIZONTAL] Portada',r.id,report(e));
        status = [400,401,403].includes(e.status) ? 'failed':'pending';
      }
      if (status==='pending' && Date.now()-Number(r.publishedAt)<3600000) continue;
      await setting(key,status==='done'?'done':'failed');
    }
  } finally { checking=false; }
}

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
  return rotatePages(pages,last,count);
}
export function rotatePages(pages,last,count) {
  if (!pages.length) return [];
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
  if (reels.length!==ids.length) throw invalid('Faltan modelos de la recopilación',409);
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
    const name = String((language === 'en' && asset) ? (asset.titleEn || asset.title) : (asset?.title || reel.assetTitle || reel.title || `Modelo ${reel.id}`))
      .replace(/^STL\s*[-–:]\s*/i, '');
    const link = await shorten(withUtm(modelLink(asset, reel, language)), `#${i + 1} ${name}`);
    if (!hero) hero = { name, link };
    lines.push(`#${i + 1} ${name} → ${link}`);
  }
  const site = await shorten(withUtm(language === 'en' ? 'https://stlgratis.com/en/' : 'https://stlgratis.com/'), 'web');
  const hashtags = (tagsObject(record).tags || []).slice(0, 8).map(t => `#${String(t).replace(/[#\s]+/g, '')}`).filter(t => t.length > 1).join(' ');

  const description = language === 'en'
    ? `The ${lines.length} STL models in this collection. Some require Premium.\n\n${lines.join('\n')}\n\n🔗 All the models at ${site}${hashtags ? `\n\n${hashtags}` : ''}`
    : `Los ${lines.length} modelos STL de esta colección. Algunos requieren Premium.\n\n${lines.join('\n')}\n\n🔗 Todos los modelos en ${site}${hashtags ? `\n\n${hashtags}` : ''}`;
  const firstComment = language === 'en'
    ? `${hero ? `🔗 Download #1 ${hero.name}: ${hero.link}\n` : ''}🌐 All the models: ${site}`
    : `${hero ? `🔗 Descarga el #1 ${hero.name}: ${hero.link}\n` : ''}🌐 Todos los modelos: ${site}`;
  return { description, firstComment };
}

/**
 * Publica una recopilación ya generada en la Página de Facebook en turno (video normal 16:9 + primer comentario).
 * Con background: true valida, devuelve enseguida y la subida sigue en segundo plano (el panel consulta el estado).
 */
export async function publishToFacebook(compilationId, { background = false, retry413Page = null } = {}) {
  if (!metaConfigured()) throw new Error('Facebook no está configurado en el servidor (faltan las claves META_ del .env)');
  const record = await prisma.horizontalCompilation.findUnique({ where: { id: Number(compilationId) } });
  if (!record) throw new Error('Recopilación no encontrada');
  if (record.fbSynced) throw new Error('Esta recopilación ya está publicada en Facebook');
  if (fbRunning.has(record.id)) throw new Error('Esta recopilación ya se está publicando en Facebook');
  const videoAbsPath = record.videoPath ? path.resolve('uploads', record.videoPath) : null;
  if (!videoAbsPath || !fs.existsSync(videoAbsPath)) throw new Error('El archivo de video renderizado no se encuentra en el servidor.');

  if (record.status !== 'PUBLISHED' || !record.youtubeVideoId) throw invalid('YouTube debe confirmar primero la publicación',409);
  await validateSources(record,true);
  const day = bogotaDay();
  if (await alreadyShared(day)) throw invalid('Facebook ya tiene un envío hoy',409);
  if (retry413Page !== null) {
    const slot = await prisma.systemSetting.findUnique({where:{key:'HORIZONTAL_FB_DAY'}});
    if (slot?.value !== day || !canRetry413(record,retry413Page) || bogotaDay(record.updatedAt) !== day ||
        !await claimDay('HORIZONTAL_FB_RETRY_413',day)) throw invalid('Reintento no disponible',409);
  } else if (!await claimDay('HORIZONTAL_FB_DAY',day)) throw invalid('Facebook ya tiene un intento hoy',409);
  fbRunning.add(record.id);
  const run = async () => {
    let page = null;
    try {
      page = retry413Page === null ? await nextFacebookPage() : (await listFacebookPages()).find(p => p.id === retry413Page);
      if (!page) throw new Error('No hay Páginas de Facebook asignadas al usuario del sistema');
      const texts = await facebookTexts(record, page);
      const result = await deliverHorizontal(videoAbsPath, file => publishFacebookVideo({
        pageId: page.id, videoAbsPath:file, title: record.title, description: texts.description, firstComment: texts.firstComment,
      }));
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


async function alreadyShared(day) {
  const recent = await prisma.horizontalCompilation.findMany({where:{fbSynced:true,updatedAt:{gte:midnight(day)}},select:{tags:true,updatedAt:true}});
  return recent.some(r=>bogotaDay(facebookInfo(r)?.publishedAt||r.updatedAt)===day);
}

// Un único proceso puede tomar el turno. No reintentar automáticamente tras un resultado externo incierto.
export async function claimDay(key,day,db=prisma) {
  const previous = await db.systemSetting.findUnique({where:{key}});
  if (previous?.value===day) return false;
  if (!previous) {
    try { await db.systemSetting.create({data:{key,value:day}}); return true; }
    catch(e) { if (e.code==='P2002') return false; throw e; }
  }
  return (await db.systemSetting.updateMany({where:{key,value:previous.value,updatedAt:previous.updatedAt},data:{value:day,description:''}})).count===1;
}

async function agenda(cfg,day) {
  const [marks,records] = await Promise.all([
    prisma.systemSetting.findMany({where:{key:{in:[lockKey,...ROTATION_ORDER.map(slotKey)]}}}),
    prisma.horizontalCompilation.findMany({where:{OR:[{publishedAt:{gte:midnight(day)}},{createdAt:{gte:midnight(day)}}]},
      orderBy:{id:'desc'},select:{id:true,channelName:true,status:true,publishedAt:true,createdAt:true,errorMessage:true,tags:true}}),
  ]);
  const busy = marks.some(m=>m.key===lockKey&&m.value&&Date.now()-m.updatedAt<600000);
  const slots = Array.from({length:7},(_,i)=>shiftDay(day,i)).flatMap(date=>dailySlots(date,cfg.time).map(({channel,at})=>{
    const mark = marks.find(m=>m.key===slotKey(channel)&&m.value===date);
    const rows = records.filter(r=>r.channelName===channel);
    const live = rows.find(r=>r.status==='PUBLISHED' && r.publishedAt && bogotaDay(r.publishedAt)===date);
    const record = live || rows.find(r=>r.tags?.auto && r.tags.day===date);
    const error = !live && (record?.errorMessage || mark?.description || (mark && !busy ? 'Turno interrumpido. Comprueba el canal antes de reintentar.' : null));
    const status = live ? 'published' : error ? 'failed' : mark ? 'rendering' : cfg.enabled ? 'scheduled':'paused';
    return {day:date,channel,time:clock(at),status,compilationId:record?.id || null,error:error||null};
  }));
  return {slots,busy};
}

export async function getHorizontalStatus() {
  const today=bogotaDay();
  const [cfg,stock,accounts,fb] = await Promise.all([autoSettings(),inventory(today),youtubeChannels().catch(()=>[]),
    metaConfigured()?nextFacebookPage().catch(()=>null):null]);
  const {slots,busy} = await agenda(cfg,today);
  const channels = ROTATION_ORDER.map(name=>({name,id:name.toLowerCase(),connected:!!accountOf(accounts,name)}));
  return {
    channels,
    kpis:{facebook:{configured:metaConfigured(),pageToday:fb?.name||null},catalog:{total:stock.pool.length},
      dailyTime:cfg.time,dailySlots:slots.slice(0,3).map(s=>({...s,state:s.status==='published'?'done':s.status==='scheduled'?'pending':s.status}))},
    v2:{...cfg,...libraryStats(),today,busy,inventory:stock.stats,slots},
  };
}

export async function getHorizontalModels(filter='all') {
  const day = bogotaDay();
  const stock = await inventory(day);
  const next = ROTATION_ORDER.find(channel=>!stock.history.some(h=>h.channelName===channel && bogotaDay(h.publishedAt)===day));
  const turn = next ? planModels({...stock,day,channel:next,facebook:next===ROTATION_ORDER[0]}) : [];
  return stock.pool.map(r=>{
    const index=turn.findIndex(m=>m.id===r.id);
    return {id:r.id,assetId:r.assetId,title:r.assetTitle||r.title,videoPath:r.videoPath,duration:r.durationSec,
      clean:r.clean,uses:r.horizontalUsesCount||0,lastUsedAt:r.lastUsedInHorizontal,turnPosition:index<0?null:index+1,
      isHero:index===0,status:index===0?'hero':index<0?'rest':'turn'};
  }).filter(m=>filter==='turn'?m.turnPosition:filter==='rest'?!m.turnPosition:true);
}

export async function getHorizontalHistory() {
  const rows = await prisma.horizontalCompilation.findMany({orderBy:{id:'desc'},take:50});
  const covers = await prisma.systemSetting.findMany({where:{key:{in:rows.map(r=>coverKey(r.id))}}});
  return rows.map(r=>{
    const meta=tagsObject(r);
    return {id:String(r.id),channel:r.channelName||r.channelId,title:r.title,description:r.description,
      date:r.publishedAt?fmtBogota(r.publishedAt):fmtBogota(r.createdAt),createdAt:r.createdAt,publishedAt:r.publishedAt,
      tags:meta.tags||[],language:meta.language||'es',modelsCount:r.modelIds?.length||0,
      thumbnailPath:meta.thumbnailPath||null,music:meta.music||[],design:meta.design||null,
      coverStatus:meta.thumbnailPath && r.youtubeVideoId ? covers.find(c=>c.key===coverKey(r.id))?.value||'pending':null,
      youtubeUrl:r.youtubeUrl,facebook:facebookState(r),fbSynced:r.fbSynced,status:r.status,errorMessage:r.errorMessage,
      videoPath:r.videoPath,fileSize:r.fileSizeB?(r.fileSizeB/1048576).toFixed(1)+' MB':'—',
      duration:r.durationSec?Math.floor(r.durationSec/60)+':'+String(Math.floor(r.durationSec%60)).padStart(2,'0'):'—'};
  });
}

// Diagnóstico local o en el VPS. No crea registros, enlaces, marcas de turno ni llamadas de publicación.
export async function rehearse({render=false,covers=false,personalize=false,cachedOnly=false,review}={}) {
  const day=bogotaDay();
  const stock=await inventory(day);
  const plans=[];
  for (const channelName of ROTATION_ORDER) {
    if (stock.history.some(h=>bogotaDay(h.publishedAt)===day && h.channelName===channelName)) continue;
    const plan=await selection({channelName,facebook:!plans.length},stock);
    const assets=plan.models.map(r=>r.assetId);
    const info={channelName,assets,seconds:plan.totalDurationSec,language:plan.language,title:plan.title};
    if (covers && assets.length>=18) {
      const dir=path.resolve('private-media/horizontal/previews');
      await fs.promises.mkdir(dir,{recursive:true,mode:0o700});
      const outputPath=path.join(dir,channelName+'.jpg');
      info.preview=await renderThumbnail(plan.models,{channel:plan.channel,language:plan.language,seed:plan.seed,
        day,outputPath,hybrid:true,prepare:true,personalize,logoPath:getLogoAbsPath(),cachedOnly,
        review:review?.channel===plan.channel ? review : undefined});
      await fs.promises.chmod(outputPath,0o600);
    }
    if (render && !plans.length) {
      ensureDirs();
      const outputPath = path.join(COMPLETED_DIR,'test_'+randomUUID()+'.jpg');
      let video;
      try {
        info.cover=await renderThumbnail(plan.models,{channel:plan.channel,language:plan.language,seed:plan.seed,outputPath});
        video=await renderShowcase(plan.models,{channel:plan.channel,language:plan.language,seed:plan.seed,logoPath:getLogoAbsPath()});
        info.rendered={bytes:video.sizeB,duration:video.durationSec,tracks:video.music.length};
      } finally {
        if (video) await fs.promises.unlink(path.resolve('uploads',video.relPath));
        await fs.promises.unlink(outputPath).catch(()=>{});
      }
    }
    stock.history.push({channelName,assets,publishedAt:new Date(),status:'PUBLISHED'});
    plans.push(info);
  }
  return {day,...libraryStats(),...stock.stats,plans};
}

export async function publishDueHorizontal({notify}={}) {
  updateCovers().catch(e=>console.error('[HORIZONTAL] Portadas',report(e)));
  if (running.size) return;
  const cfg=await autoSettings();
  if (!cfg.enabled) return;
  const day=bogotaDay();
  const marks=await prisma.systemSetting.findMany({where:{key:{in:ROTATION_ORDER.map(slotKey)},value:day}});
  const slot=dailySlots(day,cfg.time).find(s=>+s.at<=Date.now() && !marks.some(m=>m.key===slotKey(s.channel)));
  if (!slot) return;
  const channel=slot.channel;
  const release=await reserveJob().catch(e=>{if(e.status!==409) throw e;});
  if (!release) return;
  let hero,claimed=false;
  try {
    if (day!==bogotaDay() || !(await autoSettings()).enabled) return;
    claimed=await claimDay(slotKey(channel),day);
    if (!claimed || await publishedToday(channel,day)) return;
    const facebook=metaConfigured() && !await alreadyShared(day);
    const plan=await selection({channelName:channel,facebook});
    hero=plan.models[0];
    const record=await makeCompilation({auto:true},plan);
    if (day!==bogotaDay() || !(await autoSettings()).enabled) throw Error('Montaje listo. Turno pausado o vencido.');
    const published=await uploadRecord(record.id);
    console.log('[HORIZONTAL]',day,channel,published.youtubeUrl);
    if (facebook && (await autoSettings()).enabled && day===bogotaDay()) {
      try { await publishToFacebook(record.id); }
      catch(e) {
        console.error('[HORIZONTAL] Facebook',report(e));
        await notify?.({post:hero,title:'Revisar publicación horizontal en Facebook',detail:report(e)});
      }
    }
  } catch(e) {
    console.error('[HORIZONTAL]',day,channel,report(e));
    if (claimed) await prisma.systemSetting.updateMany({where:{key:slotKey(channel),value:day},data:{description:report(e)}});
    if (hero) await notify?.({post:hero,title:'Video horizontal pendiente de revisión',detail:channel+' · '+report(e)});
  } finally { await release(); }
}

export default {getHorizontalStatus,getHorizontalModels,getHorizontalHistory,generateMetadata,
  setAutoDailyTime,startManual,publishToYouTube,publishToFacebook,publishDueHorizontal};
