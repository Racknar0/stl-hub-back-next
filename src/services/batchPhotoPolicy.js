import { blurRegions } from './batchQrDetector.service.js';

export function linkText(f) {
  return f.kind === 'text' && /^(?:https?:\/\/)?(?:t\.me|telegram\.me)\/[a-z\d_+-]{3,}/i.test(f.text?.trim());
}

export function riskFor(image, single) {
  const {width, height} = image;
  const regions = blurRegions(image);
  // Suma conservadora. Si dos zonas se solapan es preferible revisar.
  const area = regions.reduce((sum, r) => sum + r.width * r.height, 0) / (width * height);
  if (area > (single ? 0.05 : 0.1)) return 'El desenfoque cubriría el ' + Math.ceil(area * 100) + '% de la foto';
  if (regions.some(r => r.left < width * .75 && r.left + r.width > width * .25 &&
      r.top < height * .75 && r.top + r.height > height * .25)) return 'Zona sobre el centro de la figura';
  return '';
}

// Solo se ejecuta al pedir una revisión Codex. Se respetan las decisiones guardadas.
export function planPhotoReview(record, overrides = {}) {
  if (!record.images.length) throw Error('Falta una foto utilizable');
  const touched = new Set();
  const reasons = new Set();
  for (const image of record.images) {
    const fresh = [];
    for (const f of image.findings) {
      if (f.decision != null) continue;
      const override = overrides[f.id];
      if (override) touched.add(f.id);
      if (override === 'review') { reasons.add('Comprobar zona detectada'); continue; }
      if (override === 'discard' && f.kind !== 'decoded') { f.decision = 'discard'; continue; }
      if (override && override !== 'blur') throw Error('Decisión no permitida');
      if (!override && f.kind === 'text' && !linkText(f)) {
        if (f.textType === 'telegramLink' || /https?:|t\.me\//i.test(f.text)) {
          reasons.add('Enlace incompleto'); continue;
        }
        f.decision = 'discard'; // Se descarta el aviso, se conserva la fotografía con su marca.
        continue;
      }
      if (!override && f.kind === 'possible') { reasons.add('QR sin confirmar'); continue; }
      f.decision = 'blur';
      fresh.push(f);
    }
    const risk = riskFor(image, record.images.length === 1);
    if (risk && fresh.length) {
      for (const f of fresh) f.decision = null;
      reasons.add(risk);
    }
  }
  if (touched.size !== Object.keys(overrides).length) throw Error('Hallazgo inexistente o ya revisado');
  const clean = record.images.find(im => !im.findings.length) ||
    record.images.find(im => im.findings.every(f => f.decision === 'discard'));
  if (!record.cover && clean) record.cover = clean.path;
  record.codexPhoto = { reason: [...reasons].join(' · '), at: new Date().toISOString() };
  return record;
}

export function coverFirst(paths, cover) {
  if (!cover || !paths?.includes(cover)) return paths;
  return [cover, ...paths.filter(p => p !== cover)];
}
