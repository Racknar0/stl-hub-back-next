// Los originales usan una ruta propia. Si falta el plan, siguen excluidos del flujo antiguo.
export const ORIGINAL_PREFIX = 'reels/original-';
export const legacyOnly = { NOT: { videoPath: { startsWith: ORIGINAL_PREFIX } } };
export const isOriginal = post => post?.videoPath?.startsWith(ORIGINAL_PREFIX) === true;
export const hasRealResults = post => !!post.publishedAt || post.status === 'PUBLISHED' ||
  Object.values(post.results || {}).some(r => r?.id && !r.simulated);
export const invalid = (message, status = 400) => Object.assign(new Error(message), { status });

const selection = { youtube: 'youtubeChannels', facebook: 'facebookPages', instagram: 'instagramAccounts' };
const platforms = ['youtube', 'instagram', 'facebook', 'threads', 'bluesky', 'mastodon', 'tumblr', 'pinterest'];

export function bogotaTime(day, time) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw invalid('Fecha u hora inválida en Bogotá');
  const date = new Date(day + 'T' + time + ':00-05:00');
  if (isNaN(+date) || bogotaDay(date) !== day) throw invalid('Fecha inválida en Bogotá');
  return date;
}

export const bogotaDay = date => new Date(+new Date(date) - 5 * 3600000).toISOString().slice(0, 10);

function required(value, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw invalid('Campo obligatorio o demasiado largo (máx. ' + max + ')');
  return value.trim();
}

export function parseManifest(manifest, filename) {
  const { file, assetId, destinations } = manifest || {};
  if (file !== filename || !/\.mp4$/i.test(filename) || filename.length > 255 || /compilacion-10s|sin-texto/i.test(filename)) throw invalid('Selecciona el MP4 final indicado en el manifiesto');
  if (!Number.isSafeInteger(assetId) || assetId < 1 || assetId > 2147483647) throw invalid('ID de modelo inválido');
  if (!Array.isArray(destinations) || !destinations.length || destinations.length > platforms.length) throw invalid('Faltan destinos o hay demasiados');
  const used = new Set();
  return destinations.map(dest => {
    const { platform, language, day, time, hashtags = [] } = dest || {};
    if (!platforms.includes(platform) || used.has(platform)) throw invalid('Red desconocida o repetida en el mismo vídeo');
    used.add(platform);
    const accountId = required(dest.accountId, 180);
    if (!['es', 'en'].includes(language)) throw invalid('Idioma inválido');
    bogotaTime(day, time);
    const title = required(dest.title, 100);
    const description = required(dest.description, platform === 'pinterest' ? 500 : 2200);
    if (!Array.isArray(hashtags) || hashtags.length > 5 || hashtags.some(h => typeof h !== 'string' || !/^[\p{L}\p{N}_]{1,60}$/u.test(h))) throw invalid('Etiquetas inválidas');
    if (dest.hybrid !== undefined && typeof dest.hybrid !== 'boolean') throw invalid('Modo híbrido inválido');
    if (dest.frameMs != null && (!['instagram','pinterest'].includes(platform) || !Number.isInteger(dest.frameMs) || dest.frameMs < 0 || dest.frameMs > 2147483647)) throw invalid('Fotograma inválido');
    return { assetId, platform, accountId, language, day, time, title, description, hashtags,
      ...(dest.hybrid && { hybrid: true }), ...(dest.frameMs != null && { frameMs:dest.frameMs }) };
  });
}

export function assertDestination(post) {
  const plan = post.trendInfo?.plan;
  const field = selection[plan?.platform];
  if (!plan?.accountId || !platforms.includes(plan.platform) || post.textMode !== 'manual' ||
    post.platforms?.length !== 1 || post.platforms[0] !== plan.platform ||
    (field && (post[field]?.length !== 1 || post[field][0] !== plan.accountId)) ||
    post.language !== plan.language || post.assetId !== plan.assetId ||
    ['youtubeVariants', 'instagramVariants', 'facebookVariants'].some(k => Object.keys(post[k] || {}).length)) {
    throw invalid('El destino, modelo e idioma del original deben coincidir con el plan de importación', 409);
  }
  return plan;
}

export function draftData(dest, fingerprint) {
  const { assetId, language, day, time, platform, accountId, title, description, hashtags } = dest;
  const field = selection[platform];
  return {
    assetId, language, platforms: [platform], ...(field && { [field]: [accountId] }),
    title, hashtags, caption: description,
    ...(platform === 'youtube' && { youtubeDescription: description }),
    ...(platform === 'facebook' && { facebookCaption: description }),
    ...(platform === 'pinterest' && { pinterestTitle: title, pinterestDescription: description }),
    approved: false, scheduledAt: null, status: 'PENDING', textMode: 'manual', aiStatus: 'READY',
    trendInfo: { plan: { assetId, language, platform, accountId, day, time, fingerprint, ...(dest.hybrid && { hybrid:true }), ...(dest.cover && { cover:dest.cover }), ...(dest.frameMs != null && { frameMs:dest.frameMs }) } },
  };
}

export function conflictsWith(original, other) {
  const { platform, accountId } = assertDestination(original);
  if (!other.platforms?.includes(platform)) return false;
  if (isOriginal(other)) return assertDestination(other).accountId === accountId;
  const chosen = other[selection[platform]];
  return !Array.isArray(chosen) || chosen.includes(accountId);
}

export const multiSlot = platform => ['pinterest','bluesky','mastodon','tumblr'].includes(platform);
export function checkSlot(post, at, rows) {
  const plan = assertDestination(post);
  const same = rows.filter(other => bogotaDay(other.scheduledAt) === bogotaDay(at) && conflictsWith(post, other));
  const limit = multiSlot(plan.platform) ? 3 : 1;
  const label = plan.platform + ' · ' + plan.accountId + ' · ' + bogotaDay(at);
  if (same.length >= limit) throw invalid('Ese destino ya tiene ' + (limit === 1 ? 'un reel' : 'tres reels') + ' ese día: ' + label, 409);
  if (same.some(other => Math.floor(+new Date(other.scheduledAt)/60000) === Math.floor(+at/60000) ||
    (other.videoPath && other.videoPath === post.videoPath))) throw invalid('Hora o vídeo repetido: ' + label, 409);
}

// Una operación explícita por destino. Nunca intercambiar, aprobar ni desplazar otros reels.
export async function scheduleOriginal(prisma, post, day, time = assertDestination(post).time) {
  if (post.publishing || hasRealResults(post)) throw invalid('No se puede mover un reel en publicación o ya publicado', 409);
  const scheduledAt = day ? bogotaTime(day, time) : null;
  if (scheduledAt && +scheduledAt <= Date.now()) throw invalid('Elige una fecha y hora futuras en Bogotá');
  return prisma.$transaction(async tx => {
    if (scheduledAt) {
      const from = bogotaTime(day, '00:00');
      const rows = await tx.reelPost.findMany({
        where: { id: { not: post.id }, scheduledAt: { gte: from, lt: new Date(+from + 86400000) } },
      });
      checkSlot(post, scheduledAt, rows);
    }
    return tx.reelPost.update({
      where: { id: post.id, updatedAt: post.updatedAt, publishing: false },
      data: { scheduledAt, status: 'PENDING', approved: false, overdueNotifiedAt: null,
        trendInfo: { ...post.trendInfo, review: null, plan: { ...assertDestination(post), ...(day && { day }), time } } },
    });
  }, { isolationLevel: 'Serializable' });
}

export function originalTarget(post, account) {
  const { platform, accountId } = assertDestination(post);
  if (account?.id !== accountId) throw invalid('Cuenta desconectada o cambiada en ' + platform, 409);
  return {
    key: platform + ':' + accountId, channelIndex: 0, delayMin: 0,
    ...(platform === 'youtube' && { channelId: accountId, channelTitle: account.title, title: post.title, description: post.youtubeDescription }),
    ...(platform === 'instagram' && { igUserId: accountId, username: account.username, caption: post.caption }),
    ...(platform === 'facebook' && { pageId: accountId, pageName: account.name, caption: post.facebookCaption }),
    ...(platform === 'threads' && { accountId, username: account.username, caption: post.caption }),
  };
}
