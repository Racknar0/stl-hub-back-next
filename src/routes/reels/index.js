import { coverage } from '../../services/reelPlans.service.js';
import { addReelPreviews } from '../../services/reelPreviews.js';
import { uploadOriginal, reserveMonth, editCover, retryCover } from '../../controllers/reelOriginals.controller.js';
import { assertDestination, bogotaDay, hasRealResults, isOriginal, legacyOnly } from '../../utils/reelOriginals.js';
import { hasBase, manualChanges } from '../../utils/reelCopy.js';
import express from 'express';
import fs from 'fs';
import path from 'path';
import multer from 'multer';
import { PrismaClient } from '@prisma/client';
import { requireAuth, requireAdmin } from '../../middlewares/auth.js';
import reels, { PLATFORMS, assetLink, dayKey, defaultPlatforms, retryPinterestOriginal } from '../../services/reels.service.js';
import youtube from '../../services/youtube.service.js';
import tiktok, { PRIVACY_LEVELS } from '../../services/tiktok.service.js';
import threads from '../../services/threads.service.js';
import { withAccountGroup } from '../../utils/reelAccountGroups.js';
import bluesky from '../../services/bluesky.service.js';
import tumblr from '../../services/tumblr.service.js';
import mastodon from '../../services/mastodon.service.js';
import trends from '../../services/trends.service.js';
import pinterestService from '../../services/pinterest.service.js';
import socialMetrics from '../../services/socialMetrics.service.js';
import { listFacebookPages, listInstagramAccounts } from '../../services/metaReels.service.js';
import horizontalRoutes from './horizontal.js';

const router = express.Router();
const prisma = new PrismaClient();
const REELS_DIR = path.resolve('uploads', 'reels');

router.use('/horizontal', horizontalRoutes);

const uploadVideos = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      fs.mkdirSync(REELS_DIR, { recursive: true });
      cb(null, REELS_DIR);
    },
    filename: (req, file, cb) => {
      const ext = (path.extname(file.originalname) || '.mp4').toLowerCase();
      cb(null, `reel_${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`);
    },
  }),
  limits: { fileSize: 300 * 1024 * 1024, files: 200 },
  fileFilter: (req, file, cb) => {
    if (/^video\/(mp4|quicktime)$/.test(file.mimetype)) cb(null, true);
    else cb(new Error(`"${file.originalname}" no es MP4 ni MOV`));
  },
});

const sendError = (res, error) => res.status(error.status || 500).json({ error: error.message });
const normalizePlatforms = (value) => PLATFORMS.filter(p => (Array.isArray(value) ? value : []).includes(p));
// Opciones de TikTok tal como las eligió el usuario (sin valores por defecto: privacidad null = sin elegir)
const normalizeTiktokOptions = (o) => ({
  mode: o?.mode === 'direct' ? 'direct' : 'inbox',
  privacyLevel: PRIVACY_LEVELS.includes(o?.privacyLevel) ? o.privacyLevel : null,
  allowComment: !!o?.allowComment,
  allowDuet: !!o?.allowDuet,
  allowStitch: !!o?.allowStitch,
  commercial: !!o?.commercial,
  yourBrand: !!(o?.commercial && o?.yourBrand),
  brandedContent: !!(o?.commercial && o?.brandedContent),
});
// { [channelId]: { title, description } } con textos recortados (los vacíos se descartan)
// { [pageId]: { caption } } de las Páginas de Facebook extra
const normalizeFacebookVariants = (v) => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const out = {};
  for (const [id, val] of Object.entries(v).slice(0, 10)) {
    const caption = String(val?.caption || '').trim().slice(0, 2200);
    if (caption) out[String(id)] = { caption };
  }
  return Object.keys(out).length ? out : null;
};

const normalizeYoutubeVariants = (v) => {
  if (!v || typeof v !== 'object') return null;
  const out = {};
  for (const [id, t] of Object.entries(v).slice(0, 10)) {
    const title = String(t?.title || '').trim().slice(0, 100);
    const description = String(t?.description || '').trim().slice(0, 4900);
    if (title || description) out[String(id)] = { title, description };
  }
  return Object.keys(out).length ? out : null;
};
const normalizeHashtags = (value) => (Array.isArray(value) ? value : String(value || '').split(/[\s,]+/))
  .map(h => String(h).replace(/[#\s]+/g, '')).filter(Boolean).slice(0, 5);

// El nombre del video empieza por el ID del asset: "11848 sqall ff8.mp4" o "11848.mp4"
const assetIdFromName = (name) => {
  const match = String(name || '').match(/^\s*(\d{1,9})(?!\d)/);
  return match ? parseInt(match[1], 10) : null;
};

// 1. Subir uno o varios videos: cada uno se convierte en un borrador de la bandeja (sin textos todavía)
router.post('/originals', requireAuth, requireAdmin, uploadOriginal(uploadVideos, prisma, assetLink));

router.post('/originals/calendar', requireAuth, requireAdmin, reserveMonth(prisma));
router.post('/:id/cover', requireAuth, requireAdmin, editCover(prisma));
router.post('/:id/cover/retry', requireAuth, requireAdmin, retryCover(prisma));

router.post('/upload', requireAuth, requireAdmin, (req, res) => {
  uploadVideos.array('videos', 200)(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.message });
    if (!req.files?.length) return res.status(400).json({ error: 'No se recibió ningún video' });
    try {
      // Duración y resolución las lee el navegador y llegan en el mismo orden que los archivos
      let meta = [];
      try { meta = JSON.parse(req.body.meta || '[]'); } catch { /* sin metadatos */ }
      const { language } = await reels.getSettings();
      // La interfaz puede pedir redes concretas (p. ej. el modo enfocado en una sola red)
      let requested = [];
      try { requested = normalizePlatforms(JSON.parse(req.body.platforms || '[]')); } catch { /* las de por defecto */ }
      if (req.body.platforms && !requested.length) {
        await Promise.all(req.files.map(f => fs.promises.rm(f.path,{force:true})));
        return res.status(400).json({ error:'Destino no admitido' });
      }
      const platforms = requested.length ? requested : await defaultPlatforms();
      const posts = [];
      for (const [i, file] of req.files.entries()) {
        const m = meta[i] || {};
        // multer entrega el nombre en latin1: se convierte a UTF-8 para conservar tildes y símbolos
        const originalName = Buffer.from(file.originalname, 'latin1').toString('utf8');
        const parsedId = assetIdFromName(originalName);
        const asset = parsedId
          ? await prisma.asset.findUnique({ where: { id: parsedId }, select: { id: true, title: true, titleEn: true, slug: true } })
          : null;
        posts.push(await prisma.reelPost.create({
          data: {
            videoPath: `reels/${file.filename}`,
            originalName,
            ...(asset && { assetId: asset.id, assetTitle: asset.titleEn || asset.title, link: assetLink(asset, language) }),
            fileSizeB: file.size,
            durationSec: Number(m.durationSec) || null,
            width: parseInt(m.width, 10) || null,
            height: parseInt(m.height, 10) || null,
            platforms,
            language,
            aiStatus: 'NONE', // los textos se generan cuando se pulse "Generar metadata IA"
          },
        }));
      }
      res.json({ posts });
    } catch (error) {
      sendError(res, error);
    }
  });
});

// 1b. Generar metadata con IA para los reels que aún no la tienen (o los ids indicados)
// 1c. Títulos y descripciones propios de los canales de YouTube extra (solo los que faltan)
router.get('/youtube-variants', requireAuth, requireAdmin, async (req, res) => {
  try { res.json({ pending: (await reels.reelsMissingYoutubeVariants()).length }); } catch (error) { sendError(res, error); }
});
router.post('/youtube-variants', requireAuth, requireAdmin, async (req, res) => {
  try { res.json(await reels.fillMissingYoutubeVariants()); } catch (error) { sendError(res, error); }
});

router.post('/ai-generate', requireAuth, requireAdmin, async (req, res) => {
  try {
    const ids = Array.isArray(req.body.ids) ? req.body.ids.map(Number).filter(Boolean) : null;
    const posts = await prisma.reelPost.findMany({
      where: ids?.length
        ? { ...legacyOnly, id: { in: ids }, status: { not: 'PUBLISHED' }, aiStatus: { not: 'PROCESSING' } }
        // Sin ids: solo los reels en modo manual (los automáticos generan sus textos solos antes de publicar)
        : { ...legacyOnly, status: { not: 'PUBLISHED' }, aiStatus: { in: ['NONE', 'ERROR'] }, textMode: 'manual' },
      orderBy: { createdAt: 'asc' },
    }).then(rows => rows.filter(post => !post.publishing && !hasRealResults(post) && !hasBase(post)));
    if (!posts.length) return res.json({ queued: 0 });
    // Una edición manual entre consulta y encolado invalida ese trabajo.
    await prisma.reelPost.updateMany({
      where: { OR: posts.map(({ id, updatedAt }) => ({ id, updatedAt })), publishing: false },
      data: { aiStatus: 'PROCESSING', aiError: null },
    });
    reels.enqueueAi(posts.map(p => p.id));
    res.json({ queued: posts.length });
  } catch (error) { sendError(res, error); }
});

// 2. Bandeja: reels sin día asignado
router.get('/tray', requireAuth, requireAdmin, async (req, res) => {
  try {
    const posts = await prisma.reelPost.findMany({ where: { scheduledAt: null, status: { not: 'PUBLISHED' } }, orderBy: { createdAt: 'asc' } });
    await addReelPreviews(prisma, posts);
    res.json({ posts });
  } catch (error) { sendError(res, error); }
});

// 3. Reels del mes, por día (uno por día)
router.get('/month', requireAuth, requireAdmin, async (req, res) => {
  try {
    const y = parseInt(req.query.year, 10) || new Date().getFullYear();
    const m = parseInt(req.query.month, 10);
    if (isNaN(m)) return res.json({ postsByDay: {} });
    const found = await prisma.reelPost.findMany({
      where: { scheduledAt: { gte: new Date(y, m - 1, 25), lt: new Date(y, m + 1, 7) } },
      orderBy: { scheduledAt: 'asc' },
    });
    // Un reel ya publicado va en el día de su primera red publicada: un reintento posterior (antes movía el reel a
    // ese día) no lo cambia de sitio en el calendario
    const posts = found.map((post) => {
      const firstAt = Object.values(post.results || {})
        .filter(r => r?.id && !r.simulated && r.publishedAt)
        .map(r => new Date(r.publishedAt))
        .filter(d => !Number.isNaN(+d))
        .sort((a, b) => a - b)[0];
      if (isOriginal(post) || !firstAt || firstAt >= new Date(post.scheduledAt)) return post;
      return { ...post, scheduledAt: firstAt, ...(post.publishedAt && new Date(post.publishedAt) > firstAt && { publishedAt: firstAt }) };
    }).filter(p => isOriginal(p)
      ? bogotaDay(p.scheduledAt).slice(0, 7) === String(y) + '-' + String(m + 1).padStart(2, '0')
      : new Date(p.scheduledAt) >= new Date(y, m, 1) && new Date(p.scheduledAt) < new Date(y, m + 1, 1));
    await addReelPreviews(prisma, posts);
    const postsByDay = {};
    // Normalmente 1 por día, pero "Publicar ahora" puede sumar otro al día de hoy
    for (const post of posts) {
      const day = isOriginal(post) ? Number(bogotaDay(post.scheduledAt).slice(-2)) : new Date(post.scheduledAt).getDate();
      (postsByDay[day] ??= []).push(post);
    }
    res.json({ postsByDay });
  } catch (error) { sendError(res, error); }
});

// 4. Totales
router.get('/stats', requireAuth, requireAdmin, async (req, res) => {
  try {
    const [published, scheduled, pendingReview, tray, failed, noMetadata] = await Promise.all([
      prisma.reelPost.count({ where: { status: 'PUBLISHED' } }),
      prisma.reelPost.count({ where: { status: 'PENDING', approved: true, scheduledAt: { not: null } } }),
      prisma.reelPost.count({ where: { status: 'PENDING', approved: false, scheduledAt: { not: null } } }),
      prisma.reelPost.count({ where: { scheduledAt: null, status: { not: 'PUBLISHED' } } }),
      prisma.reelPost.count({ where: { status: 'FAILED' } }),
      prisma.reelPost.count({ where: { status: { not: 'PUBLISHED' }, aiStatus: { in: ['NONE', 'ERROR'] } } }),
    ]);
    // Días seguidos cubiertos desde hoy (o mañana si hoy ya se publicó)
    const upcoming = await prisma.reelPost.findMany({
      where: { scheduledAt: { gte: new Date(Date.now() - 86400000) } },
      select: { scheduledAt:true, status:true, approved:true, trendInfo:true, platforms:true,
        youtubeChannels:true, instagramAccounts:true, facebookPages:true, results:true },
    });
    const days = new Set(upcoming.filter(r => r.approved || r.status === 'PUBLISHED').map(p => dayKey(p.scheduledAt)));
    let coveredDays = 0;
    for (let d = new Date(); days.has(dayKey(d)); d.setDate(d.getDate() + 1)) coveredDays++;
    res.json({ published, scheduled, pendingReview, tray, failed, noMetadata, coveredDays, coverage:coverage(upcoming), today:bogotaDay(Date.now()) });
  } catch (error) { sendError(res, error); }
});

// 4b. Métricas por publicación en todas las redes (?from=ISO&to=ISO&networks=facebook,instagram)
router.get('/metrics', requireAuth, requireAdmin, async (req, res) => {
  try {
    const networks = req.query.networks ? String(req.query.networks).split(',').filter(Boolean) : null;
    const fresh = req.query.fresh === '1';
    res.json(await socialMetrics.getSocialMetrics({ from: req.query.from, to: req.query.to, networks, fresh }));
    // "Actualizar" también deja una foto para el historial (con la caché recién llenada; máx. una por hora)
    if (fresh) socialMetrics.takeSnapshot().catch(e => console.error('[SOCIAL-METRICS] Foto:', e.message));
  } catch (error) { res.status(400).json({ error: error.message }); }
});

// 4c. Evolución de las métricas (fotos periódicas): lo ganado por red entre cada foto
router.get('/metrics/history', requireAuth, requireAdmin, async (req, res) => {
  try { res.json(await socialMetrics.getMetricsHistory({ from: req.query.from, to: req.query.to })); } catch (error) { res.status(400).json({ error: error.message }); }
});

// 5. Ajustes (hora por defecto e idioma)
router.get('/settings', requireAuth, requireAdmin, async (req, res) => {
  try { res.json(await reels.getSettings()); } catch (error) { sendError(res, error); }
});
router.put('/settings', requireAuth, requireAdmin, async (req, res) => {
  try { res.json(await reels.saveSettings(req.body)); } catch (error) { res.status(400).json({ error: error.message }); }
});

// 6. Estado de las cuentas (por ahora solo comprueba que haya credenciales configuradas)
router.get('/connection-status', requireAuth, requireAdmin, async (req, res) => {
  const meta = !!(process.env.META_SYSTEM_USER_TOKEN && process.env.META_PAGE_ID && process.env.META_IG_USER_ID);
  const [yt, tt, th, pin, bs, tb, md] = await Promise.all([
    youtube.connectionStatus().catch(() => ({ configured: false, connected: false })),
    tiktok.connectionStatus().catch(() => ({ configured: false, connected: false })),
    threads.connectionStatus().catch(() => ({ configured: false, connected: false })),
    pinterestService.testConnection().catch(() => ({ connected: false })),
    bluesky.connectionStatus().catch(() => ({ configured: false, connected: false })),
    tumblr.connectionStatus().catch(() => ({ configured: false, connected: false })),
    mastodon.connectionStatus().catch(() => ({ configured: false, connected: false })),
  ]);
  res.json({
    // Cuentas vinculadas a las Páginas asignadas (la principal primero)
    instagram: { configured: meta, accounts: meta ? (await listInstagramAccounts().catch(() => [])).map(withAccountGroup) : [] },
    // Páginas asignadas al usuario del sistema (la principal primero)
    facebook: { configured: meta, pages: meta ? (await listFacebookPages({ fresh: req.query.fresh === '1' }).catch(() => [])).map(withAccountGroup) : [] },
    youtube: { ...yt, appConfigured: youtube.youtubeConfigured() },
    tiktok: { ...tt, appConfigured: tiktok.tiktokConfigured() },
    threads: { ...th, accounts: (th.accounts || []).map(withAccountGroup), appConfigured: threads.threadsConfigured() },
    bluesky: bs,
    tumblr: tb,
    mastodon: md,
    // Pinterest se conecta en Publicaciones → Pinterest; aquí solo se informa si hay cuenta
    pinterest: { connected: !!pin.connected, username: pin.account?.username || null },
  });
});

// 6b. YouTube: URL para autorizar el canal (el frontend la abre en una ventana nueva)
router.get('/youtube/auth', requireAuth, requireAdmin, (req, res) => {
  try { res.json({ url: youtube.getAuthUrl() }); } catch (error) { res.status(400).json({ error: error.message }); }
});

// 6c. YouTube: Google redirige aquí tras autorizar (ruta pública, protegida por el parámetro state)
router.get('/youtube/callback', async (req, res) => {
  const page = (title, text, ok) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head>
    <body style="background:#09090b;color:#fff;font-family:sans-serif;text-align:center;padding-top:60px;">
      <h2 style="color:${ok ? '#22c55e' : '#f87171'}">${title}</h2><p>${text}</p>
      ${ok ? '<script>setTimeout(() => window.close(), 3000)</script>' : ''}
    </body></html>`;
  try {
    if (req.query.error) return res.status(400).send(page('YouTube no se conectó', `Google respondió: ${String(req.query.error).replace(/[<>]/g, '')}`, false));
    const channel = await youtube.handleCallback({ code: req.query.code, state: req.query.state });
    res.send(page('¡YouTube conectado!', `Canal: <b>${String(channel.title || '').replace(/[<>]/g, '')}</b>. Ya puedes cerrar esta ventana y volver al Reels Publisher.`, true));
  } catch (error) {
    console.error('[REELS][YOUTUBE] Callback:', error.message);
    res.status(400).send(page('YouTube no se conectó', String(error.message).replace(/[<>]/g, ''), false));
  }
});

// 6d. YouTube: desconectar el canal
router.post('/youtube/disconnect', requireAuth, requireAdmin, async (req, res) => {
  try { await youtube.disconnect(req.body?.channelId || null); res.json({ success: true }); } catch (error) { sendError(res, error); }
});

// 6e. TikTok: URL para autorizar la cuenta (el frontend la abre en una ventana nueva)
router.get('/tiktok/auth', requireAuth, requireAdmin, (req, res) => {
  try { res.json({ url: tiktok.getAuthUrl() }); } catch (error) { res.status(400).json({ error: error.message }); }
});

// 6f. TikTok: redirige aquí tras autorizar (ruta pública, protegida por el parámetro state)
router.get('/tiktok/callback', async (req, res) => {
  const page = (title, text, ok) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head>
    <body style="background:#09090b;color:#fff;font-family:sans-serif;text-align:center;padding-top:60px;">
      <h2 style="color:${ok ? '#22c55e' : '#f87171'}">${title}</h2><p>${text}</p>
      ${ok ? '<script>setTimeout(() => window.close(), 3000)</script>' : ''}
    </body></html>`;
  try {
    if (req.query.error) return res.status(400).send(page('TikTok no se conectó', `TikTok respondió: ${String(req.query.error_description || req.query.error).replace(/[<>]/g, '')}`, false));
    const account = await tiktok.handleCallback({ code: req.query.code, state: req.query.state });
    res.send(page('¡TikTok conectado!', `Cuenta: <b>${String(account.displayName || '').replace(/[<>]/g, '')}</b>. Ya puedes cerrar esta ventana y volver al Reels Publisher.`, true));
  } catch (error) {
    console.error('[REELS][TIKTOK] Callback:', error.message);
    res.status(400).send(page('TikTok no se conectó', String(error.message).replace(/[<>]/g, ''), false));
  }
});

// 6g. TikTok: desconectar la cuenta (revoca el token y lo borra)
router.post('/tiktok/disconnect', requireAuth, requireAdmin, async (req, res) => {
  try { await tiktok.disconnect(); res.json({ success: true }); } catch (error) { sendError(res, error); }
});

// 6h. TikTok: datos del creador que hay que mostrar antes de publicar (cuenta, privacidades permitidas…)
router.get('/tiktok/creator-info', requireAuth, requireAdmin, async (req, res) => {
  try { res.json(await tiktok.creatorInfo()); } catch (error) { res.status(400).json({ error: error.message }); }
});

// 6i. Threads: URL para autorizar la cuenta
router.get('/threads/auth', requireAuth, requireAdmin, (req, res) => {
  try { res.json({ url: threads.getAuthUrl() }); } catch (error) { res.status(400).json({ error: error.message }); }
});

// 6j. Threads: redirige aquí tras autorizar (ruta pública, protegida por el parámetro state).
// Meta también llama a esta URL al desinstalar o pedir borrar datos (POST con signed_request): se responde OK.
router.post('/threads/callback', (req, res) => res.json({ success: true }));
router.get('/threads/callback', async (req, res) => {
  const page = (title, text, ok) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head>
    <body style="background:#09090b;color:#fff;font-family:sans-serif;text-align:center;padding-top:60px;">
      <h2 style="color:${ok ? '#22c55e' : '#f87171'}">${title}</h2><p>${text}</p>
      ${ok ? '<script>setTimeout(() => window.close(), 3000)</script>' : ''}
    </body></html>`;
  try {
    if (req.query.error) return res.status(400).send(page('Threads no se conectó', `Threads respondió: ${String(req.query.error_description || req.query.error).replace(/[<>]/g, '')}`, false));
    const account = await threads.handleCallback({ code: req.query.code, state: req.query.state });
    res.send(page('¡Threads conectado!', `Cuenta: <b>@${String(account.username || '').replace(/[<>]/g, '')}</b>. Ya puedes cerrar esta ventana y volver al Reels Publisher.`, true));
  } catch (error) {
    console.error('[REELS][THREADS] Callback:', error.message);
    res.status(400).send(page('Threads no se conectó', String(error.message).replace(/[<>]/g, ''), false));
  }
});

// 6k. Threads: desconectar únicamente la cuenta indicada.
router.post('/threads/disconnect', requireAuth, requireAdmin, async (req, res) => {
  try { await threads.disconnect(req.body?.accountId); res.json({ success: true }); } catch (error) { sendError(res, error); }
});

// 6l. Bluesky: conectar con usuario + contraseña de aplicación (se valida iniciando sesión)
router.post('/bluesky/connect', requireAuth, requireAdmin, async (req, res) => {
  try { res.json({ success: true, account: await bluesky.connect({ identifier: req.body?.identifier, appPassword: req.body?.appPassword }) }); }
  catch (error) { res.status(error.status || 400).json({ error: error.message }); }
});

// 6m. Bluesky: desconectar la cuenta
router.post('/bluesky/disconnect', requireAuth, requireAdmin, async (req, res) => {
  try { await bluesky.disconnect(); res.json({ success: true }); } catch (error) { sendError(res, error); }
});

// 6n. Tumblr: guardar la app registrada en tumblr.com/oauth/apps (Consumer Key y Secret Key)
router.post('/tumblr/app', requireAuth, requireAdmin, async (req, res) => {
  try { await tumblr.saveApp({ clientId: req.body?.clientId, clientSecret: req.body?.clientSecret }); res.json({ success: true }); }
  catch (error) { res.status(error.status || 400).json({ error: error.message }); }
});

// 6o. Tumblr: URL para autorizar el blog (el frontend la abre en una ventana)
router.get('/tumblr/auth', requireAuth, requireAdmin, async (req, res) => {
  try { res.json({ url: await tumblr.getAuthUrl() }); } catch (error) { res.status(error.status || 400).json({ error: error.message, code: error.code }); }
});

// 6p. Tumblr: vuelve aquí tras autorizar (ruta pública, protegida por el parámetro state)
router.get('/tumblr/callback', async (req, res) => {
  const page = (title, text, ok) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head>
    <body style="background:#09090b;color:#fff;font-family:sans-serif;text-align:center;padding-top:60px;">
      <h2 style="color:${ok ? '#22c55e' : '#f87171'}">${title}</h2><p>${text}</p>
      ${ok ? '<script>setTimeout(() => window.close(), 3000)</script>' : ''}
    </body></html>`;
  try {
    if (req.query.error) return res.status(400).send(page('Tumblr no se conectó', `Tumblr respondió: ${String(req.query.error_description || req.query.error).replace(/[<>]/g, '')}`, false));
    const account = await tumblr.handleCallback({ code: req.query.code, state: req.query.state });
    res.send(page('¡Tumblr conectado!', `Blog: <b>${String(account.blog || '').replace(/[<>]/g, '')}</b>. Ya puedes cerrar esta ventana y volver al Reels Publisher.`, true));
  } catch (error) {
    console.error('[REELS][TUMBLR] Callback:', error.message);
    res.status(400).send(page('Tumblr no se conectó', String(error.message).replace(/[<>]/g, ''), false));
  }
});

// 6q. Tumblr: desconectar el blog
router.post('/tumblr/disconnect', requireAuth, requireAdmin, async (req, res) => {
  try { await tumblr.disconnect(); res.json({ success: true }); } catch (error) { sendError(res, error); }
});

// 6r. Mastodon: conectar con el servidor + token de acceso (se valida con el servidor)
router.post('/mastodon/connect', requireAuth, requireAdmin, async (req, res) => {
  try { res.json({ success: true, account: await mastodon.connect({ instance: req.body?.instance, token: req.body?.token }) }); }
  catch (error) { res.status(error.status && error.status < 500 ? error.status : 400).json({ error: error.message }); }
});

// 6s. Mastodon: desconectar la cuenta
router.post('/mastodon/disconnect', requireAuth, requireAdmin, async (req, res) => {
  try { await mastodon.disconnect(); res.json({ success: true }); } catch (error) { sendError(res, error); }
});

// 7. Rellenar los próximos días libres con la bandeja
// 7b. Añadir una red (p. ej. Pinterest) a los reels sin publicar que no la tienen
router.get('/missing-platform/:platform', requireAuth, requireAdmin, async (req, res) => {
  try { res.json({ pending: (await reels.reelsMissingPlatform(String(req.params.platform))).length }); } catch (error) { sendError(res, error); }
});
router.post('/missing-platform/:platform', requireAuth, requireAdmin, async (req, res) => {
  try { res.json(await reels.addPlatformToPending(String(req.params.platform))); } catch (error) { sendError(res, error); }
});

router.post('/auto-fill', requireAuth, requireAdmin, async (req, res) => {
  try { res.json(await reels.autoFill()); } catch (error) { sendError(res, error); }
});

// 8. Datos de un asset (para vincularlo a mano)
router.get('/asset/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return res.status(400).json({ error: 'ID inválido' });
    const asset = await prisma.asset.findUnique({ where: { id }, select: { id: true, title: true, titleEn: true, slug: true } });
    if (!asset) return res.status(404).json({ error: 'Asset no encontrado' });
    res.json({ asset: { ...asset, link: assetLink(asset, req.query.lang) } });
  } catch (error) { sendError(res, error); }
});

// 9. Asignar día ({ day: 'YYYY-MM-DD' } o { day: null } para devolverlo a la bandeja)
router.post('/:id/assign', requireAuth, requireAdmin, async (req, res) => {
  try { res.json({ post: await reels.assignDay(parseInt(req.params.id, 10), req.body.day || null) }); }
  catch (error) { sendError(res, error); }
});

// 10. Regenerar textos con IA (opcionalmente con notas, idioma o asset nuevo)
router.post('/:id/ai', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const existing = await prisma.reelPost.findUnique({ where: { id } });
    if (!existing) return res.status(404).json({ error: 'Reel no encontrado' });
    if (isOriginal(existing) || hasRealResults(existing) || existing.publishing) return res.status(409).json({ error: 'Reel protegido' });
    if (hasBase(existing) && req.body.replaceTexts !== true) return res.status(409).json({ error: 'Confirma el reemplazo del texto existente' });
    const { notes, language, assetId } = req.body;
    if (assetId !== undefined) await prisma.reelPost.update({ where: { id, updatedAt: existing.updatedAt }, data: { assetId: assetId ? parseInt(assetId, 10) : null, assetTitle: null, link: null } });
    const post = await reels.processReelAi(id, { notes, language });
    if (!post) return res.status(404).json({ error: 'Reel no encontrado' });
    if (post.aiStatus === 'ERROR') return res.status(500).json({ error: post.aiError, post });
    res.json({ post });
  } catch (error) { sendError(res, error); }
});

// 11. Editar textos, redes, hora, asset o aprobación
router.put('/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const existing = await prisma.reelPost.findUnique({ where: { id } });
    if (!existing) return res.status(404).json({ error: 'Reel no encontrado' });
    if (hasRealResults(existing)) return res.status(400).json({ error: 'Un reel publicado no se puede editar' });
    if (existing.publishing) return res.status(409).json({ error: 'El reel se está publicando ahora mismo' });

    const b = req.body;
    const text = (v) => (v?.trim() ? v.trim() : null);
    const data = {
      ...(b.caption !== undefined && { caption: text(b.caption) }),
      ...(b.facebookCaption !== undefined && { facebookCaption: text(b.facebookCaption) }),
      ...(b.tiktokCaption !== undefined && { tiktokCaption: text(b.tiktokCaption)?.slice(0, 2200) ?? null }),
      ...(b.tiktokOptions !== undefined && { tiktokOptions: normalizeTiktokOptions(b.tiktokOptions) }),
      ...(b.title !== undefined && { title: text(b.title) }),
      ...(b.youtubeDescription !== undefined && { youtubeDescription: text(b.youtubeDescription) }),
      ...(b.pinterestTitle !== undefined && { pinterestTitle: text(b.pinterestTitle)?.slice(0, 100) ?? null }),
      ...(b.pinterestDescription !== undefined && { pinterestDescription: text(b.pinterestDescription)?.slice(0, 500) ?? null }),
      ...(b.facebookPages !== undefined && { facebookPages: Array.isArray(b.facebookPages) ? b.facebookPages.map(String).slice(0, 10) : null }),
      ...(b.facebookVariants !== undefined && { facebookVariants: normalizeFacebookVariants(b.facebookVariants) }),
      ...(b.instagramAccounts !== undefined && { instagramAccounts: Array.isArray(b.instagramAccounts) ? b.instagramAccounts.map(String).slice(0, 10) : null }),
      ...(b.instagramVariants !== undefined && { instagramVariants: normalizeFacebookVariants(b.instagramVariants) }),
      ...(b.youtubeChannels !== undefined && { youtubeChannels: Array.isArray(b.youtubeChannels) ? b.youtubeChannels.map(String).slice(0, 10) : null }),
      ...(b.youtubeVariants !== undefined && { youtubeVariants: normalizeYoutubeVariants(b.youtubeVariants) }),
      ...(b.onScreenText !== undefined && { onScreenText: text(b.onScreenText)?.slice(0, 120) ?? null }),
      ...(b.hashtags !== undefined && { hashtags: normalizeHashtags(b.hashtags) }),
    };
    // Modo de textos: auto (con tendencias, se generan solos antes de publicar) o manual (los del editor)
    if (b.textMode !== undefined) {
      if (!['auto', 'manual'].includes(b.textMode)) return res.status(400).json({ error: 'Modo de textos inválido' });
      data.textMode = b.textMode;
      if (b.textMode === 'auto' && existing.textMode === 'manual' && hasBase(existing)) {
        return res.status(409).json({ error: 'El texto manual está protegido. Mantén el modo manual para conservarlo.' });
      }
      // Solo los borradores vacíos pueden activar generación automática
      if (b.textMode === 'auto' && existing.textMode !== 'auto') Object.assign(data, { autoTextsAt: null, trendInfo: null });
    }
    if (manualChanges(existing, data)) Object.assign(data, {
      textMode: 'manual', aiGenerated: false, autoTextsAt: null,
      ...(!isOriginal(existing) && { trendInfo: null }),
      ...(existing.aiStatus === 'PROCESSING' && { aiStatus: 'NONE' }),
    });
    if (b.platforms !== undefined) {
      const targets = normalizePlatforms(b.platforms);
      if (!targets.length) return res.status(400).json({ error: 'Elige al menos una red' });
      data.platforms = targets;
    }
    if (isOriginal(existing) && b.time !== undefined && b.time !== assertDestination(existing).time) {
      return res.status(409).json({ error: 'El original conserva la hora de Bogotá del manifiesto' });
    }
    if (!isOriginal(existing) && b.time !== undefined) {
      if (!existing.scheduledAt) return res.status(400).json({ error: 'Asigna primero un día' });
      if (!/^\d{2}:\d{2}$/.test(b.time)) return res.status(400).json({ error: 'Hora inválida' });
      const [hh, mm] = b.time.split(':').map(Number);
      const d = new Date(existing.scheduledAt);
      d.setHours(hh, mm, 0, 0);
      data.scheduledAt = d;
    }
    if (b.assetId !== undefined) {
      const asset = b.assetId ? await prisma.asset.findUnique({ where: { id: parseInt(b.assetId, 10) } }) : null;
      if (b.assetId && !asset) return res.status(404).json({ error: 'Asset no encontrado' });
      Object.assign(data, { assetId: asset?.id ?? null, assetTitle: asset ? (asset.titleEn || asset.title) : null, link: assetLink(asset, existing.language) });
    }
    if (isOriginal(existing)) {
      assertDestination({ ...existing, ...data });
      if (b.approved && (!existing.scheduledAt || +existing.scheduledAt <= Date.now())) {
        return res.status(409).json({ error: 'Asigna un día futuro antes de aprobar el original' });
      }
      if (manualChanges(existing, data) && existing.trendInfo.review) {
        data.trendInfo = { ...existing.trendInfo, review: { ...existing.trendInfo.review, state:'edited' } };
      }
      if (b.hybrid !== undefined && b.hybrid !== !!existing.trendInfo.plan.hybrid) {
        if (typeof b.hybrid !== 'boolean') return res.status(400).json({ error:'Modo inválido' });
        data.trendInfo = { ...existing.trendInfo, review:null, plan:{ ...existing.trendInfo.plan, hybrid:b.hybrid } };
      }
      // Guardar cambios (incluidos los permisos de TikTok) exige revisar de nuevo.
      data.approved = false;
    }
    if (b.approved !== undefined) {
      if (typeof b.approved !== 'boolean') return res.status(400).json({ error: 'Aprobación inválida' });
      if (b.approved) {
        const missing = reels.missingFields({ ...existing, ...data });
        if (missing.length) return res.status(400).json({ error: `Antes de aprobar falta: ${missing.join(', ')}` });
      }
      data.approved = !!b.approved;
      if (existing.status === 'FAILED') Object.assign(data, { status: 'PENDING', errorMessage: null });
    }
    const post = await prisma.reelPost.update({ where: { id, updatedAt: existing.updatedAt, publishing: false }, data });
    res.json({ post });
  } catch (error) { sendError(res, error); }
});

// 12b. Publicar un reel (aunque ya esté publicado) solo en una red nueva de una cuenta (Bluesky, Threads)
router.post('/:id/publish-extra/:platform', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Id inválido' });
    res.json({ post: await reels.publishExtraPlatform(id, String(req.params.platform)) });
  } catch (error) { sendError(res, error); }
});

// 12c. Generar ya los textos automáticos con las tendencias de hoy (normalmente se hace solo ~3 h antes de publicar)
router.post('/:id/auto-texts', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const existing = await prisma.reelPost.findUnique({ where: { id } });
    if (!existing) return res.status(404).json({ error: 'Reel no encontrado' });
    if (existing.status === 'PUBLISHED' || existing.publishing) return res.status(400).json({ error: 'Este reel ya se publicó o se está publicando' });
    res.json({ post: await reels.generateAutoTexts(id) });
  } catch (error) { sendError(res, error); }
});

// 12d. Tendencias de hoy y fechas próximas (las que usan los textos automáticos)
router.get('/trends', requireAuth, requireAdmin, async (req, res) => {
  try { res.json({ trends: await trends.latestTrends(), events: trends.upcomingEvents() }); } catch (error) { sendError(res, error); }
});

// 12. Publicar ahora (también sirve para reintentar un reel con error)
router.post('/:id/publish', requireAuth, requireAdmin, async (req, res) => {
  try {
    const post = await prisma.reelPost.findUnique({ where: { id: parseInt(req.params.id, 10) } });
    if (!post) return res.status(404).json({ error: 'Reel no encontrado' });
    if (isOriginal(post) && post.status === 'FAILED' && post.platforms?.[0] === 'pinterest') {
      return res.json({ post: await retryPinterestOriginal(post) });
    }
    if (isOriginal(post)) return res.status(409).json({ error: 'Los originales solo salen con programación y aprobación explícitas' });
    if (post.status === 'PUBLISHED') return res.status(400).json({ error: 'Este reel ya está publicado' });
    if (post.publishing) return res.status(409).json({ error: 'Este reel ya se está publicando' });
    const missing = reels.missingFields(post);
    if (missing.length) return res.status(400).json({ error: `Falta: ${missing.join(', ')}` });

    // Reintento de un reel que ya salió en alguna red (p. ej. falló solo una): se queda en su día y no toca el de hoy
    if (Object.values(post.results || {}).some(r => r?.id && !r.simulated) && post.scheduledAt) {
      await prisma.reelPost.update({ where: { id: post.id }, data: { publishing: true, approved: true, errorMessage: null } });
      reels.publishInBackground({ ...post, approved: true, publishing: true });
      return res.json({ post: { ...post, approved: true, publishing: true } });
    }

    // Publicar ahora ocupa el día de hoy: si hoy tenía otro reel sin publicar, vuelve a la bandeja
    const now = new Date();
    await prisma.reelPost.updateMany({
      where: { ...legacyOnly, id: { not: post.id }, status: { not: 'PUBLISHED' }, publishing: false, scheduledAt: { gte: new Date(now.getFullYear(), now.getMonth(), now.getDate()), lt: new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1) } },
      data: { scheduledAt: null },
    });
    const dated = await prisma.reelPost.update({ where: { id: post.id }, data: { scheduledAt: now, approved: true } });

    // En real la subida tarda (Instagram procesa el video): se lanza en segundo plano y la interfaz consulta el estado
    await prisma.reelPost.update({ where: { id: post.id }, data: { publishing: true, errorMessage: null } });
    reels.publishInBackground({ ...dated, publishing: true });
    res.json({ post: { ...dated, publishing: true } });
  } catch (error) { sendError(res, error); }
});

// 13. Eliminar (borra también el video)
router.delete('/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    await reels.deleteReel(parseInt(req.params.id, 10));
    res.json({ success: true });
  } catch (error) { sendError(res, error); }
});

export default router;
