import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { assertDestination, hasRealResults, invalid, isOriginal, ORIGINAL_PREFIX } from '../utils/reelOriginals.js';

const root = () => path.resolve('uploads');
export const acceptsCoverFile = platform => platform === 'youtube' || platform === 'instagram';
export function localCover(rel) {
  if (!/^reels\/cover-[a-f0-9-]{36}\.jpg$/.test(rel)) throw invalid('Ruta de miniatura inválida');
  return path.resolve(root(), rel);
}

export async function normalizeCover(bytes) {
  if (!bytes?.length || bytes.length > 5 * 1024 * 1024) throw invalid('La miniatura debe pesar hasta 5 MB');
  try {
    const image = sharp(bytes, { limitInputPixels: 18000000, failOn: 'warning' });
    const { format, width, height, orientation, pages } = await image.metadata();
    const [w,h] = orientation >= 5 ? [height,width] : [width,height];
    if (!['jpeg', 'png'].includes(format) || pages > 1 || h < 640 || Math.abs(w/h - 9/16) > .012) throw invalid('Usa JPG o PNG vertical 9:16 de al menos 640 px de alto');
    const jpeg = await image.rotate().resize(1080,1920,{ fit:'cover', withoutEnlargement:true }).jpeg({ quality:88 }).toBuffer();
    if (jpeg.length > 2000000) throw invalid('Miniatura demasiado compleja para YouTube');
    return jpeg;
  } catch (err) {
    if (err.status === 400) throw err;
    throw invalid('No se puede leer la miniatura');
  }
}

export async function storeCover(jpeg) {
  const rel = 'reels/cover-' + randomUUID() + '.jpg';
  const file = localCover(rel);
  await fs.mkdir(path.dirname(file), { recursive:true });
  await fs.writeFile(file, jpeg, { flag:'wx' });
  return rel;
}
export async function removeCover(rel) {
  if (rel) await fs.rm(localCover(rel), { force:true }).catch(() => {});
}

export async function replaceCover(prisma, id, bytes) {
  const row = await prisma.reelPost.findUnique({ where: { id } });
  if (!isOriginal(row) || hasRealResults(row) || row.publishing) throw invalid('Original no editable',409);
  const plan = assertDestination(row);
  if (!acceptsCoverFile(plan.platform)) throw invalid('Este destino no envía una portada personalizada',400);
  const cover = bytes ? await storeCover(await normalizeCover(bytes)) : null;
  try {
    const result = await prisma.reelPost.update({
      where: { id, updatedAt: row.updatedAt, publishing:false },
      data: { approved:false, trendInfo: { ...row.trendInfo, plan: { ...plan, cover, frameMs:null } } },
    });
    await removeCover(plan.cover);
    return result;
  } catch (error) {
    await removeCover(cover);
    throw error;
  }
}

// Segundo trabajo duradero. Nunca vuelve a subir un vídeo ya entregado.
export async function runCovers(prisma, send, now = Date.now()) {
  const posts = await prisma.reelPost.findMany({ where: {
    videoPath: { startsWith: ORIGINAL_PREFIX }, status: 'PUBLISHED', publishing:false,
    trendInfo: { path: '$.coverJob.state', equals: 'pending' },
  } });
  for (const post of posts) {
    const job = post.trendInfo.coverJob;
    if (job.next > now) continue;
    const plan = assertDestination(post);
    const videoId = post.results?.['youtube:' + plan.accountId]?.id;
    const next = { ...job, attempts: job.attempts+1, next: now + 60000 * Math.min(30, 2 ** job.attempts) };
    try {
      if (!videoId || plan.platform !== 'youtube' || !plan.cover) throw invalid('Falta ID o miniatura',400);
      const state = await send({ channelId:plan.accountId, videoId, filename:localCover(plan.cover) });
      if (state === 'done') next.state = 'done';
      else if (state === 'failed') next.state = 'failed';
    } catch (e) {
      if ([400,403,404].includes(e.status)) next.state = 'failed';
    }
    if (next.attempts >= 12 && next.state !== 'done') next.state = 'failed';
    await prisma.reelPost.updateMany({
      where: { id:post.id, updatedAt:post.updatedAt, status:'PUBLISHED' },
      data: { trendInfo: { ...post.trendInfo, coverJob: next } },
    });
  }
}
