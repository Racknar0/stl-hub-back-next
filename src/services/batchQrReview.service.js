import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { inspectBatchPhotoImage } from './batchPhotoOcr.service.js';
import { blurBatchQrImage } from './batchQrDetector.service.js';
import { linkText, planPhotoReview, riskFor } from './batchPhotoPolicy.js';

const uploadsRoot = path.resolve('uploads');
const dataDir = path.resolve('tmp', 'batch-qr');
const jobs = new Map();
const waiting = [];
const MAX_SCANS = 2;
let active = 0;
const locks = new Map();

function validateItem(item) {
  const id = Number(item?.id);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Item inválido');
  if (item.images != null && !Array.isArray(item.images)) throw new Error('Lista de imágenes inválida');
  const paths = (item.images || []).map(normalizeBatchImagePath);
  return { id, paths: [...new Set(paths)] };
}

export function normalizeBatchImagePath(image) {
  if (typeof image !== 'string' || !image.trim()) throw new Error('Ruta de imagen inválida');
  const relative = image.trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/^uploads\//i, '');
  if (!relative || relative.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error('Ruta de imagen inválida');
  }
  const full = path.resolve(uploadsRoot, relative);
  if (!full.startsWith(uploadsRoot + path.sep)) throw new Error('Ruta fuera de uploads');
  return relative;
}

function visiblePaths(paths, record) {
  if (!record?.exclusions?.length) return paths;
  const excluded = new Set(record.exclusions.map((image) => image.path));
  return paths.filter((relative) => !excluded.has(relative));
}

function validBox(box, width, height) {
  return box && ['left', 'top', 'width', 'height'].every((key) => Number.isSafeInteger(box[key])) &&
    box.left >= 0 && box.top >= 0 && box.width > 0 && box.height > 0 &&
    box.left + box.width <= width && box.top + box.height <= height;
}

function fileFor(id) {
  return path.join(dataDir, String(id) + '.json');
}

async function serialized(id, task) {
  const previous = locks.get(id) || Promise.resolve();
  const result = previous.catch(() => {}).then(task);
  locks.set(id, result);
  try {
    return await result;
  } finally {
    if (locks.get(id) === result) locks.delete(id);
  }
}

async function readSidecar(id) {
  try {
    const record = JSON.parse(await fs.promises.readFile(fileFor(id), 'utf8'));
    if (record?.version !== 1 || record.itemId !== id || !Array.isArray(record.images)) {
      throw new Error('Revisión guardada inválida');
    }
    return record;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function writeSidecar(id, data, expected) {
  await fs.promises.mkdir(dataDir, { recursive: true });
  const target = fileFor(id);
  const temp = target + '.' + crypto.randomUUID() + '.tmp';
  try {
    await fs.promises.writeFile(temp, JSON.stringify(data), { encoding: 'utf8', flag: 'wx' });
    const lock = target + '.lock';
    const fd = await fs.promises.open(lock, 'wx');
    try {
      if (expected && JSON.stringify(await readSidecar(id)) !== expected) throw Error('La revisión cambió. Vuelve a cargarla.');
      await fs.promises.rename(temp, target);
    } finally {
      await fd.close();
      await fs.promises.unlink(lock);
    }
  } finally {
    await fs.promises.unlink(temp).catch(() => {});
  }
}

async function sourceInfo(relative, withHash = false) {
  const root = await fs.promises.realpath(uploadsRoot);
  const full = path.resolve(uploadsRoot, relative);
  const resolved = await fs.promises.realpath(full);
  if (!resolved.startsWith(root + path.sep)) throw new Error('La imagen está fuera de uploads');
  const before = await fs.promises.stat(resolved);
  if (!before.isFile()) throw new Error('La imagen no es un archivo');
  const fingerprint = { size: before.size, mtimeMs: before.mtimeMs };
  if (withHash) {
    const hash = crypto.createHash('sha256');
    await new Promise((resolve, reject) => {
      const stream = fs.createReadStream(resolved);
      stream.on('data', (chunk) => hash.update(chunk));
      stream.on('error', reject);
      stream.on('end', resolve);
    });
    const after = await fs.promises.stat(resolved);
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw new Error('La imagen cambió durante la lectura');
    fingerprint.sha256 = hash.digest('hex');
  }
  return { full: resolved, fingerprint };
}

function samePaths(record, paths) {
  return record && record.images.length === paths.length &&
    record.images.every((image, index) => image.path === paths[index]);
}

export function normalizeBatchQrHandle(text) {
  const match = typeof text === 'string' && text.trim().match(/^@\s*([a-z0-9_]{4,32})$/i);
  return match ? '@' + match[1].toLowerCase() : null;
}

function pendingHandle(finding) {
  return finding.kind === 'text' && finding.decision == null ? normalizeBatchQrHandle(finding.text) : null;
}

function publicReview(record, status = null) {
  const images = (record?.images || []).map((image) => ({
    ...image,
    findings: image.findings.map((finding) => finding.manualBox
      ? { ...finding, detectedBox: finding.box, box: finding.manualBox } : finding),
  }));
  const pending = images.reduce((sum, image) => sum + image.findings.filter((finding) => finding.decision == null).length, 0);
  const corrected = images.reduce((sum, image) => sum + image.findings.filter((finding) => finding.decision === 'blur').length, 0);
  const pendingHandles = {};
  for (const image of images) {
    for (const finding of image.findings) {
      const handle = pendingHandle(finding);
      if (handle) pendingHandles[handle] = (pendingHandles[handle] || 0) + 1;
    }
  }
  const result = {
    status: status || (pending ? 'review' : 'ready'),
    pending, corrected, images, pendingHandles,
    exclusions: record?.exclusions || [],
    textScanned: record?.textScanned === true,
    cover: record?.cover || null,
    codexPhoto: record?.codexPhoto || null,
  };
  if (record?.error) result.error = record.error;
  return result;
}

async function recordIsCurrent(record, paths, checkHash = false) {
  if (!samePaths(record, paths) || record.error) return false;
  for (const image of record.images) {
    if (!Array.isArray(image.findings) ||
        image.findings.some((finding) => finding.kind === 'decoded' && !['blur', null].includes(finding.decision))) return false;
    const { fingerprint } = await sourceInfo(image.path, checkHash);
    if (fingerprint.size !== image.fingerprint?.size || fingerprint.mtimeMs !== image.fingerprint?.mtimeMs ||
        (checkHash && fingerprint.sha256 !== image.fingerprint?.sha256)) return false;
  }
  return true;
}

function pump() {
  while (active < MAX_SCANS && waiting.length) {
    const job = waiting.shift();
    active++;
    jobs.set(job.id, 'scanning');
    serialized(job.id, async () => {
      const previous = await readSidecar(job.id);
      const paths = visiblePaths(job.paths, previous);
      try {
        const images = [];
        for (const relative of paths) {
          const first = await sourceInfo(relative, true);
          const inspected = await inspectBatchPhotoImage(first.full);
          if (!Number.isSafeInteger(inspected.width) || inspected.width <= 0 ||
              !Number.isSafeInteger(inspected.height) || inspected.height <= 0 || !Array.isArray(inspected.findings)) {
            throw new Error('Dimensiones o hallazgos del detector inválidos');
          }
          const last = await sourceInfo(relative, true);
          if (first.fingerprint.sha256 !== last.fingerprint.sha256 || first.fingerprint.size !== last.fingerprint.size ||
              first.fingerprint.mtimeMs !== last.fingerprint.mtimeMs) throw new Error('La imagen cambió durante el análisis');
          const old = previous?.images?.find((image) => image.path === relative && image.fingerprint?.sha256 === first.fingerprint.sha256);
          const findings = (inspected.findings || []).map((finding, index) => {
            if (!['decoded', 'possible', 'text'].includes(finding.kind) ||
                !validBox(finding.box, inspected.width, inspected.height)) {
              throw new Error('Resultado del detector inválido');
            }
            const signature = [relative, first.fingerprint.sha256, finding.kind, finding.box, index];
            if (finding.kind === 'text') signature.push(finding.text);
            const id = crypto.createHash('sha256').update(JSON.stringify(signature)).digest('hex').slice(0, 24);
            const prior = old?.findings?.find((entry) => entry.id === id);
            const decision = finding.kind === 'decoded' && !prior ? 'blur' : (prior?.decision ?? null);
            const manualBox = validBox(prior?.manualBox, inspected.width, inspected.height) ? prior.manualBox : undefined;
            return { ...finding, id, decision, manualBox };
          });
          const image = { path: relative, width: inspected.width, height: inspected.height, fingerprint: first.fingerprint, findings };
          if (riskFor(image, paths.length === 1)) {
            for (const f of findings) {
              if (f.kind === 'decoded' && !old?.findings?.some(prev => prev.id === f.id)) f.decision = null;
            }
          }
          images.push(image);
        }
        await writeSidecar(job.id, { version: 1, itemId: job.id, required: previous?.required === true, exclusions: previous?.exclusions,
          cover: paths.includes(previous?.cover) ? previous.cover : null, textScanned: true, images });
      } catch (error) {
        await writeSidecar(job.id, { version: 1, itemId: job.id, required: previous?.required === true, exclusions: previous?.exclusions,
          textScanned: previous?.textScanned, images: previous?.images || [], requestedPaths: paths, error: String(error?.message || error) });
      }
    }).catch((error) => console.error('[BATCH QR] Error guardando revisión:', error)).finally(() => {
      jobs.delete(job.id);
      active--;
      pump();
    });
  }
}

export async function queueBatchQrReview(item) {
  const { id, paths } = validateItem(item);
  if (jobs.has(id)) return;
  jobs.set(id, 'pending');
  waiting.push({ id, paths });
  setImmediate(pump);
}

async function inspectSaved(item, checkHash = false) {
  const { id, paths } = validateItem(item);
  let record;
  try {
    record = await readSidecar(id);
    const activePaths = visiblePaths(paths, record);
    if (jobs.has(id)) return publicReview(record, jobs.get(id));
    if (record?.rescanRequested) {
      await queueBatchQrReview(item);
      return publicReview(record, 'pending');
    }
    if (record?.error && (samePaths(record, activePaths) ||
        JSON.stringify(record.requestedPaths) === JSON.stringify(activePaths))) return publicReview(record, 'error');
    if (await recordIsCurrent(record, activePaths, checkHash)) return publicReview(record);
    await queueBatchQrReview(item);
    return publicReview({ exclusions: record?.exclusions }, 'pending');
  } catch (error) {
    return publicReview({ exclusions: record?.exclusions, error: String(error?.message || error) }, 'error');
  }
}

export async function getBatchQrReview(item) {
  return inspectSaved(item);
}

function summarizeReview({ status, pending, corrected, exclusions, pendingHandles, codexPhoto, cover }) {
  return { status, pending, corrected, pendingHandles, codexPhoto, cover, excludedPaths: exclusions.map((image) => image.path) };
}

export async function getBatchQrReviewSummary(item) {
  return summarizeReview(await getBatchQrReview(item));
}

export async function getBatchGalleryExcludedPaths(item) {
  const record = await readSidecar(Number(item.id));
  return record?.exclusions?.map((image) => image.path) || [];
}

export async function getValidatedBatchQrReview(item) {
  return inspectSaved(item, true);
}

export async function batchQrReviewRequired(item) {
  const id = Number(item?.id);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Item inválido');
  const record = await readSidecar(id);
  return record?.required === true;
}

export async function getBlockedBatchQrReviews(items, checkHash = false) {
  const blocked = [];
  for (const item of items) {
    const review = await inspectSaved(item, checkHash).catch(() => ({ status: 'error', pending: 0 }));
    if (review.status !== 'ready') blocked.push({ itemId: item.id, status: review.status, pending: review.pending });
  }
  return blocked;
}

export async function requireBatchQrReviewsForQueue(items, enqueue) {
  const ordered = [...items].sort((a, b) => a.id - b.id);

  async function withLocks(index) {
    if (index < ordered.length) {
      const { id } = ordered[index];
      const status = jobs.get(id);
      if (status) return [{ itemId: id, status, pending: 0 }];
      return serialized(id, () => withLocks(index + 1));
    }

    const rejectedQrReview = await getBlockedBatchQrReviews(ordered, true);
    if (rejectedQrReview.length) return rejectedQrReview;
    for (const { id } of ordered) {
      const record = await readSidecar(id);
      if (!record) return [{ itemId: id, status: 'pending', pending: 0 }];
      if (!record.required) await writeSidecar(id, { ...record, required: true });
    }

    await enqueue();
    return [];
  }

  return withLocks(0);
}

export async function retryBatchQrReview(item, { force = false, assertEditable } = {}) {
  const { id } = validateItem(item);
  const runningStatus = jobs.get(id);
  if (runningStatus) return publicReview(await readSidecar(id), runningStatus);
  return serialized(id, async () => {
    if (jobs.has(id)) return publicReview(await readSidecar(id), jobs.get(id));
    const record = await readSidecar(id);
    if (force || record?.error) {
      await assertEditable?.();
      const { error, ...withoutError } = record || {};
      const requested = { version: 1, itemId: id, images: [], ...withoutError, rescanRequested: true };
      await writeSidecar(id, requested);
      await queueBatchQrReview(item);
      return publicReview(requested, 'pending');
    }
    return inspectSaved(item);
  });
}

export async function rescanBatchPhotos(items, assertEditable) {
  const itemIds = [];
  const failedIds = [];
  for (const item of items) {
    if (!Array.isArray(item.images) || item.images.length === 0) continue;
    try {
      await retryBatchQrReview(item, { force: true, assertEditable: () => assertEditable(item.id) });
      itemIds.push(item.id);
    } catch (error) {
      failedIds.push(item.id);
      console.warn('[BATCH QR] No se pudo programar el reescaneo del item', item.id, error.message);
    }
  }
  return { itemIds, failedIds };
}

async function editBatchQrRecord(item, assertEditable, edit) {
  const { id, paths } = validateItem(item);
  const running = jobs.get(id);
  if (running) throw new Error('La revisión de fotos está en curso');
  return serialized(id, async () => {
    const record = await readSidecar(id);
    if (!record || jobs.has(id) || record.rescanRequested ||
        !await recordIsCurrent(record, visiblePaths(paths, record), true)) {
      throw new Error('La revisión cambió; vuelve a cargarla');
    }
    const expected = JSON.stringify(record);
    const changed = await edit(record);
    if (changed) {
      await assertEditable?.();
      await writeSidecar(id, record, expected);
    }
    return { changed, review: publicReview(record) };
  });
}

export async function selectBatchCover(item, photo, assertEditable) {
  const { review } = await editBatchQrRecord(item, assertEditable, record => {
    if (!record.images.some(image => image.path === photo)) throw Error('Portada no disponible');
    record.cover = photo;
    return true;
  });
  return review;
}

export async function codexPhotoReview(item, { token, overrides, preview }, assertEditable) {
  let digest;
  const { review } = await editBatchQrRecord(item, assertEditable, async record => {
    const original = JSON.stringify(record);
    digest = crypto.createHash('sha256').update(JSON.stringify([record, overrides || {}])).digest('hex');
    if (!preview && token !== digest) throw Error('Cambió la revisión. Repite la vista previa.');
    if (!record.textScanned) throw Error('Falta escanear el texto');
    planPhotoReview(record, overrides);
    for (const image of record.images) {
      if (!image.findings.some(f => f.decision === 'blur')) continue;
      const { full } = await sourceInfo(image.path, true);
      const buffer = await blurBatchQrImage(full, publicReview({images:[image]}).images[0]);
      if (buffer && preview) await preview(image.path, buffer);
    }
    if (!preview) {
      const latest = await readSidecar(item.id);
      if (JSON.stringify(latest) !== original ||
          !await recordIsCurrent(latest, visiblePaths(validateItem(item).paths, latest), true)) throw Error('Fotos modificadas');
    }
    return !preview;
  });
  return { review, token: digest };
}

export async function decideBatchQrFinding(item, body, assertEditable) {
  if (!body || !['blur', 'discard'].includes(body.decision)) throw new Error('Decisión inválida');
  const isGroup = Array.isArray(body.findingIds);
  const ids = new Set(isGroup ? body.findingIds : [body.findingId]);
  if (!ids.size || [...ids].some((id) => typeof id !== 'string' || !id) ||
      (body.path !== undefined && typeof body.path !== 'string') ||
      (body.path === undefined && (!isGroup || body.decision !== 'blur' || body.box !== undefined))) {
    throw new Error('Decisión inválida');
  }

  const { review } = await editBatchQrRecord(item, assertEditable, (record) => {
    const images = body.path === undefined ? record.images : record.images.filter((image) => image.path === body.path);
    const findings = images.flatMap((image) => image.findings.filter((finding) => ids.has(finding.id)));
    if (findings.length !== ids.size) throw new Error('La revisión cambió; vuelve a cargarla');
    if (body.decision === 'discard' && findings.some((finding) => finding.kind === 'decoded')) {
      throw new Error('Un QR leído debe difuminarse');
    }

    if (body.box !== undefined) {
      const [image] = images;
      if (body.decision !== 'blur' || !validBox(body.box, image.width, image.height)) {
        throw new Error('Dibuja un recuadro válido dentro de la imagen');
      }
      const { left, top, width, height } = body.box;
      for (const finding of findings) {
        // Una zona ajustada corresponde a todos los hallazgos activos del sello.
        if (isGroup && finding.decision === 'discard') continue;
        finding.manualBox = { left, top, width, height };
        finding.decision = 'blur';
      }
      return true;
    }

    const editable = isGroup ? findings.filter((finding) => finding.decision == null) : findings;
    for (const finding of editable) finding.decision = body.decision;
    return editable.length > 0;
  });
  return review;
}

export async function approveBatchQrHandle(items, rawHandle, assertEditable) {
  const handle = normalizeBatchQrHandle(rawHandle);
  if (!handle) throw new Error('Nombre de Telegram inválido');
  return approveMatchingBatchQrFindings(items, assertEditable, (finding) => pendingHandle(finding) === handle, true);
}

export async function approveAllPendingBatchQrFindings(items, assertEditable) {
  return approveMatchingBatchQrFindings(items, assertEditable, () => true);
}

async function approveMatchingBatchQrFindings(items, assertEditable, matchesFinding, explicitHandle = false) {
  const approved = [];
  const skipped = [];
  let count = 0;
  for (const item of items) {
    try {
      const { changed, review } = await editBatchQrRecord(item, () => assertEditable(item.id), (record) => {
        const matches = record.images.flatMap((image) => {
          const candidates = image.findings.filter(f => f.decision == null && matchesFinding(f));
          const projected = image.findings.map(f => candidates.includes(f) ? { ...f, decision: 'blur' } : f);
          if (record.codexPhoto?.reason || riskFor({ ...image, findings:projected }, record.images.length === 1)) return [];
          return candidates.filter(f => explicitHandle || f.kind === 'decoded' || linkText(f));
        });
        for (const finding of matches) finding.decision = 'blur';
        return matches.length;
      });
      count += changed;
      approved.push({ itemId: item.id, review: summarizeReview(review) });
    } catch (error) {
      skipped.push(item.id);
      console.warn('[BATCH QR] No se pudieron aprobar hallazgos del item', item.id, error.message);
    }
  }
  return { approved, skipped, count };
}

export async function excludeBatchGalleryImage(item, imagePath, assertEditable) {
  const { id, paths } = validateItem(item);
  const relative = normalizeBatchImagePath(imagePath);
  if (!paths.includes(relative)) throw new Error('La imagen no pertenece a este modelo');

  await serialized(id, async () => {
    const record = await readSidecar(id);
    const exclusions = record?.exclusions || [];
    if (exclusions.some((image) => image.path === relative)) return;
    if (visiblePaths(paths, record).length <= 1) throw Error('Conserva al menos una foto');

    const source = await sourceInfo(relative, true).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    await assertEditable?.();
    await writeSidecar(id, {
      version: 1,
      itemId: id,
      required: record?.required === true,
      exclusions: [...exclusions, { path: relative, sha256: source?.fingerprint.sha256 }],
      cover: record?.cover === relative ? null : record?.cover,
      codexPhoto: record?.codexPhoto,
      textScanned: record?.textScanned,
      rescanRequested: record?.rescanRequested,
      images: (record?.images || []).filter((image) => image.path !== relative),
    });
  });

  return getBatchQrReview(item);
}
