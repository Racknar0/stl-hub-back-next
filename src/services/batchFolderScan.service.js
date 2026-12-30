import fs from 'fs';
import path from 'path';
import { normalizeBatchImagePath } from './batchQrReview.service.js';
import { isAppleDouble } from './batchSourceFolder.js';

export function collectFolderStats(dirPath, uploadsDir) {
  const images = [];
  let fileCount = 0;
  let totalBytes = 0;

  const walk = (dir) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      fileCount += 1;
      try {
        totalBytes += fs.statSync(abs).size;
        if (/\.(jpe?g|png|webp|gif)$/i.test(entry.name) && !isAppleDouble(abs)) {
          images.push(path.relative(uploadsDir, abs).replace(/\\/g, '/'));
        }
      } catch {}
    }
  };

  walk(dirPath);
  return { fileCount, totalBytes, images };
}

// Las exclusiones viven en el registro de revisión. Nunca quitar fotos ni cambiar la portada.
export function newBatchPhotos(item, discovered) {
  if (!['DRAFT', 'FAILED'].includes(item.status) || !discovered.length) return [];
  const seen = new Set((item.images ?? []).map(normalizeBatchImagePath));
  return discovered.filter((image) => {
    const key = normalizeBatchImagePath(image);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
