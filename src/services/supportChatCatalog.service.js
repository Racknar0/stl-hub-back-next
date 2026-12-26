import { PrismaClient } from '@prisma/client';
import { enrichFreebieStatus, getTodayDateStr } from '../utils/freebieHelper.js';
import { buildPublishedSafeWhere } from './nsfwPublishedIndex.service.js';
import qdrantMultimodalService from './qdrantMultimodal.service.js';
import { reserveSupportChatWork } from './supportChatGemini.service.js';

const prisma = new PrismaClient();
const cardCount = 3;
const select = { id: true, slug: true, title: true, titleEn: true, images: true, isPremium: true };

function relationFilter(field, value) {
  const terms = value?.split(',').map((entry) => entry.trim()).filter(Boolean);
  if (!terms?.length) return {};
  return { [field]: { some: { OR: [{ slug: { in: terms } }, { slugEn: { in: terms } }] } } };
}

async function createWhere({ plan, categories, tags }) {
  const visibility = await buildPublishedSafeWhere({ user: null });
  const where = { ...visibility, ...relationFilter('categories', categories), ...relationFilter('tags', tags) };
  const date = getTodayDateStr();
  if (plan === 'free') where.dailyFreebies = { some: { date } };
  if (plan === 'premium') where.dailyFreebies = { none: { date } };
  return where;
}

async function semanticSearch(q, where) {
  const hits = await qdrantMultimodalService.searchByImage(null, null, q, 200);
  const ids = [...new Set(hits.map((hit) => Number(hit.id)).filter((id) => Number.isSafeInteger(id) && id > 0))];
  if (!ids.length) return [];
  const assets = await prisma.asset.findMany({ where: { ...where, id: { in: ids } }, select });
  const byId = new Map(assets.map((asset) => [asset.id, asset]));
  return ids.flatMap((id) => byId.has(id) ? [byId.get(id)] : []).slice(0, cardCount);
}

async function keywordSearch(q, where) {
  const tokens = q.split(/\s+/u).filter((word) => word.length >= 2).slice(0, 8);
  const words = tokens.length ? tokens : [q];
  const matchFields = (fields, word) => ({ OR: fields.map((field) => ({ [field]: { contains: word } })) });
  const relationMatches = (field) => ({
    AND: words.map((word) => ({ [field]: { some: matchFields(['slug', 'slugEn', 'name', 'nameEn'], word) } })),
  });
  const filters = [
    { AND: words.map((word) => matchFields(['title', 'titleEn', 'archiveName'], word)) },
    relationMatches('tags'),
    relationMatches('categories'),
    { AND: words.map((word) => matchFields(['description', 'descriptionEn'], word)) },
  ];
  const assets = [];
  for (const filter of filters) {
    if (assets.length >= cardCount) break;
    const matches = await prisma.asset.findMany({
      where: { ...where, id: { notIn: assets.map((asset) => asset.id) }, AND: [...where.AND, filter] },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: cardCount - assets.length,
      select,
    });
    assets.push(...matches);
  }
  return assets;
}

export async function searchSupportCatalog(search, locale) {
  const where = await createWhere(search);
  const key = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  let isAi = search.isAi && Boolean(key) && reserveSupportChatWork('embedding');
  let assets;
  if (isAi) {
    try {
      assets = await semanticSearch(search.q, where);
    } catch {
      isAi = false;
    }
  }
  if (!isAi) assets = await keywordSearch(search.q, where);
  const enriched = await enrichFreebieStatus(assets, prisma);
  return {
    search: { ...search, isAi },
    results: enriched.filter((asset) => search.plan !== 'premium' || asset.isPremium === true).map((asset) => ({
      id: asset.id,
      slug: asset.slug,
      title: locale === 'en' && asset.titleEn ? asset.titleEn : asset.title,
      image: Array.isArray(asset.images) && typeof asset.images[0] === 'string' ? asset.images[0] : null,
      isPremium: asset.isPremium,
    })),
  };
}
