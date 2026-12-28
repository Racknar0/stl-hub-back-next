import { acceptsCoverFile, normalizeCover, storeCover, removeCover } from './reelCovers.service.js';
import { createHash } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import path from 'node:path';
import { listFacebookPages, listInstagramAccounts } from './metaReels.service.js';
import youtube from './youtube.service.js';
import threads from './threads.service.js';
import bluesky from './bluesky.service.js';
import tumblr from './tumblr.service.js';
import mastodon from './mastodon.service.js';
import pinterest from './pinterest.service.js';
import { ORIGINAL_PREFIX, draftData, invalid, parseManifest } from '../utils/reelOriginals.js';

export async function connectedAccount({ platform, accountId }) {
  const list = {
    facebook: () => listFacebookPages({ fresh: true }),
    instagram: () => listInstagramAccounts(),
    youtube: async () => (await youtube.connectionStatus()).channels,
    threads: async () => (await threads.connectionStatus()).accounts,
  };
  if (list[platform]) return (await list[platform]())?.find(a => a.id === accountId);
  const status = platform === 'pinterest' ? await pinterest.testConnection()
    : await ({ bluesky, tumblr, mastodon })[platform].connectionStatus();
  const field = { pinterest: 'username', bluesky: 'did', tumblr: 'uuid', mastodon: 'acct' }[platform];
  return status.connected && status.account?.[field] === accountId ? { id: accountId } : null;
}

export async function importOriginal({ prisma, file, manifest, meta, thumbnail, assetLink, lookup = connectedAccount }) {
  const originalName = Buffer.from(file.originalname, 'latin1').toString('utf8');
  const entries = parseManifest(manifest, originalName);
  if (manifest.thumbnail != null && (typeof manifest.thumbnail !== 'string' || !/^[^/\\]+\.(?:jpe?g|png)$/i.test(manifest.thumbnail))) throw invalid('Nombre de miniatura inválido');
  if ((manifest.thumbnail || thumbnail) && (!thumbnail || Buffer.from(thumbnail.originalname, 'latin1').toString('utf8') !== manifest.thumbnail)) throw invalid('La miniatura no coincide con el manifiesto');
  if (entries.some(e => e.frameMs != null && !(e.frameMs < Number(meta?.durationSec)*1000))) throw invalid('Fotograma fuera del vídeo');
  const jpeg = thumbnail ? await normalizeCover(thumbnail.buffer) : null;
  const coverHash = jpeg ? createHash('sha256').update(jpeg).digest('hex') : '';
  const asset = await prisma.asset.findUnique({
    where: { id: manifest.assetId }, select: { id: true, slug: true, title: true, titleEn: true },
  });
  if (!asset) throw invalid('Modelo no encontrado', 404);
  for (const entry of entries) {
    if (!(await lookup(entry))) throw invalid('Cuenta desconocida o desconectada en ' + entry.platform, 409);
  }
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file.path)) hash.update(chunk);
  const prefix = ORIGINAL_PREFIX + hash.digest('hex') + '-';
  const videoPath = prefix + file.filename;
  const target = path.join(path.dirname(file.path), path.basename(videoPath));
  await fs.rename(file.path, target);
  let keep = false;
  const covers = [];
  try {
    const result = await prisma.$transaction(async tx => {
      // La misma pieza se almacena una vez y cada destino conserva sus textos, revisión y hora.
      const previous = await tx.reelPost.findMany({ where: { videoPath: { startsWith: prefix } } });
      const posts = [];
      let created = 0;
      for (const entry of entries) {
        const fingerprint = createHash('sha256').update(JSON.stringify(entry)).update(coverHash).digest('hex');
        const match = previous.find(p => p.platforms.includes(entry.platform));
        if (match) {
          if (match.trendInfo?.plan?.fingerprint !== fingerprint) throw invalid('El MP4 ya tiene otro plan en ' + entry.platform, 409);
          posts.push(match);
          continue;
        }
        if (previous.some(p => p.assetId !== asset.id)) throw invalid('El MP4 ya está asociado a otro modelo', 409);
        if (jpeg && entry.frameMs == null && acceptsCoverFile(entry.platform)) {
          entry.cover = await storeCover(jpeg);
          covers.push(entry.cover);
        }
        posts.push(await tx.reelPost.create({ data: {
          ...draftData(entry, fingerprint),
          videoPath: previous[0]?.videoPath || videoPath, originalName, fileSizeB: file.size,
          durationSec: Number(meta?.durationSec) || null, width: Number(meta?.width) || null, height: Number(meta?.height) || null,
          assetTitle: asset.titleEn || asset.title, link: assetLink(asset, entry.language),
        } }));
        created++;
      }
      return { posts, created };
    }, { isolationLevel: 'Serializable' });
    keep = result.posts.some(p => p.videoPath === videoPath);
    return result;
  } catch (error) {
    await Promise.all(covers.map(removeCover));
    throw error;
  } finally {
    if (!keep) await fs.rm(target, { force: true });
  }
}
