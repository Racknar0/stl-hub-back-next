import { assertDestination, bogotaDay, bogotaTime, checkSlot, hasRealResults, invalid, isOriginal, ORIGINAL_PREFIX } from '../utils/reelOriginals.js';
import { directTerms } from '../utils/reelCopy.js';

const dayMs = 86400000;
export const slotKey = p => JSON.stringify([p.platform, p.accountId]);
const dayStart = day => +bogotaTime(day, '00:00');
const fail = message => { throw invalid(message, 409); };

// Reservar únicamente borradores de este lote. Sin reprogramar ni aprobar filas existentes.
export async function applyMonth(prisma, items, now = Date.now()) {
  if (!Array.isArray(items) || !items.length || items.length > 1800) throw invalid('Lote vacío o demasiado grande');
  const wanted = new Map(items.map(i => [i?.id, i]));
  if (wanted.size !== items.length || items.some(i => !Number.isSafeInteger(i?.id) || !i.updatedAt)) throw invalid('Lista de borradores inválida');
  return prisma.$transaction(async tx => {
    const rows = await tx.reelPost.findMany({ where: { id: { in: [...wanted.keys()] } } });
    if (rows.length !== items.length) fail('Faltan borradores. Actualiza el calendario.');
    const slots = new Map();
    const days = new Set();
    for (const row of rows) {
      if (!isOriginal(row) || row.publishing || row.approved || row.scheduledAt || row.status !== 'PENDING' ||
          hasRealResults(row) || +new Date(row.updatedAt) !== +new Date(wanted.get(row.id).updatedAt)) fail('Borrador modificado o programado: ' + row.id);
      const plan = assertDestination(row);
      const at = bogotaTime(plan.day, plan.time);
      if (+at <= now) fail('Fecha vencida: ' + plan.day + ' ' + plan.time);
      const key = slotKey(plan) + plan.day + plan.time;
      if (slots.has(key)) fail('Cuenta y hora repetidas: ' + plan.accountId + ' · ' + plan.day);
      slots.set(key, { row, plan, at });
      days.add(dayStart(plan.day));
    }
    const existing = await tx.reelPost.findMany({
      where: { scheduledAt: { gte: new Date(Math.min(...days)), lt: new Date(Math.max(...days) + dayMs) } },
    });
    const byDay = new Map([...days].map(d => [bogotaDay(d), []]));
    for (const row of existing) byDay.get(bogotaDay(row.scheduledAt))?.push(row);
    for (const { row, plan, at } of slots.values()) {
      const peers = byDay.get(plan.day);
      checkSlot(row, at, peers);
      peers.push({ ...row, scheduledAt:at });
    }
    for (const { row, at } of slots.values()) {
      await tx.reelPost.update({
        where: { id: row.id, updatedAt: row.updatedAt, approved: false, publishing: false, scheduledAt: null },
        data: { scheduledAt: at, approved: false, overdueNotifiedAt: null },
      });
    }
    return { scheduled: rows.length };
  }, { isolationLevel: 'Serializable', timeout: 30000 });
}

// Días completos desde hoy en Bogotá. Una fila sin aprobar nunca cubre un hueco.
export function coverage(rows, now = Date.now()) {
  const today = dayStart(bogotaDay(now));
  const channels = new Map();
  for (const post of rows) {
    if (!post.scheduledAt) continue;
    const day = bogotaDay(post.scheduledAt);
    if (dayStart(day) < today) continue;
    const plan = post.trendInfo?.plan;
    const targets = plan ? [[plan.platform, plan.accountId]] : [];
    if (!plan) {
      for (const platform of post.platforms || []) {
        if (platform === 'tiktok') continue;
        const field = { youtube:'youtubeChannels', facebook:'facebookPages', instagram:'instagramAccounts' }[platform];
        const ids = post[field];
        if (Array.isArray(ids)) {
          for (const id of ids) targets.push([platform,id]);
        } else if (post.status !== 'PUBLISHED' || post.results?.[platform]?.id) {
          targets.push([platform,'*']);
        }
      }
      for (const [key, result] of Object.entries(post.results || {})) {
        if (result?.id && !result.simulated && key.includes(':')) targets.push(key.split(/:(.*)/s).slice(0, 2));
      }
    }
    for (const [platform, accountId] of targets) {
      const key = slotKey({ platform, accountId });
      if (!channels.has(key)) channels.set(key, { platform, accountId, dates: new Set(), review: new Set() });
      const channel = channels.get(key);
      if (post.status === 'PUBLISHED' || (post.status === 'PENDING' && post.approved)) channel.dates.add(day);
      else if (post.status === 'PENDING') channel.review.add(day);
    }
  }
  return [...channels.values()].map(({ platform, accountId, dates, review }) => {
    let days = 0;
    while (dates.has(bogotaDay(today + days * dayMs))) days++;
    return { platform, accountId, days, nextGap: bogotaDay(today + days * dayMs), review: review.size, coveredDates:[...dates], reviewDates:[...review] };
  });
}

export function suggestTag(post, asset, topics) {
  const plan = assertDestination(post);
  const existing = new Set((post.hashtags || []).map(h => h.toLowerCase()));
  if (existing.size >= 5) return null;
  // Solo etiquetas de la ficha en el idioma del destino y presentes en fuentes recientes.
  const names = (asset?.tags || []).map(t => plan.language === 'en' ? t.nameEn : t.name).filter(Boolean);
  const terms = directTerms({ tags: names.map(name => ({ name })) }, topics, {});
  for (const term of terms) {
    const tag = term.replace(/[^\p{L}\p{N}_]/gu, '');
    if (tag.length < 4 || tag.length > 60 || existing.has(tag.toLowerCase())) continue;
    if ([post.caption, post.youtubeDescription, post.facebookCaption, post.tiktokCaption, post.pinterestDescription]
      .some(s => s?.toLowerCase().includes('#' + tag.toLowerCase()))) continue;
    return { term, tag };
  }
  return null;
}

export async function reviewHybrid(prisma, latest, now = Date.now()) {
  const rows = await prisma.reelPost.findMany({ where: {
    videoPath: { startsWith: ORIGINAL_PREFIX }, scheduledAt: { gt: new Date(now), lte: new Date(now + 3 * 3600000) },
    publishing: false, status: 'PENDING', textMode: 'manual',
  } });
  const pending = rows.filter(p => p.trendInfo?.plan?.hybrid && !hasRealResults(p) &&
    p.trendInfo?.review?.slot !== new Date(p.scheduledAt).toISOString());
  if (!pending.length) return;
  let topics;
  try { topics = await latest(); } catch { topics = null; }
  for (const post of pending) {
    const review = { slot: new Date(post.scheduledAt).toISOString(), checkedAt: new Date(now).toISOString(), state: 'failed' };
    try {
      if (topics) {
        const asset = await prisma.asset.findUnique({ where: { id: post.assetId }, include: { tags: true } });
        const suggestion = suggestTag(post, asset, topics);
        review.state = suggestion ? 'suggested' : 'unrelated';
        if (suggestion) Object.assign(review, suggestion);
      }
    } catch { review.state = 'failed'; }
    await prisma.reelPost.updateMany({
      where: { id: post.id, updatedAt: post.updatedAt, status: 'PENDING', publishing: false },
      data: { trendInfo: { ...post.trendInfo, review } },
    });
  }
}
