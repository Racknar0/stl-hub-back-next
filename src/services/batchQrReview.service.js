import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { inspectBatchQrImage } from './batchQrDetector.service.js';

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
  const paths = (item.images || []).map((image) => {
    if (typeof image !== 'string' || !image.trim()) throw new Error('Ruta de imagen inválida');
    const relative = image.trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/^uploads\//i, '');
    if (!relative || relative.split('/').some((part) => !part || part === '.' || part === '..')) {
      throw new Error('Ruta de imagen inválida');
    }
    const full = path.resolve(uploadsRoot, relative);
    if (!full.startsWith(uploadsRoot + path.sep)) throw new Error('Ruta fuera de uploads');
    return relative;
  });
  return { id, paths: [...new Set(paths)] };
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

async function writeSidecar(id, data) {
  await fs.promises.mkdir(dataDir, { recursive: true });
  const target = fileFor(id);
  const temp = target + '.' + crypto.randomUUID() + '.tmp';
  try {
    await fs.promises.writeFile(temp, JSON.stringify(data), { encoding: 'utf8', flag: 'wx' });
    await fs.promises.rename(temp, target);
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

function publicReview(record, status = null) {
  const images = record?.images || [];
  const pending = images.reduce((sum, image) => sum + image.findings.filter((finding) => finding.decision == null).length, 0);
  const corrected = images.reduce((sum, image) => sum + image.findings.filter((finding) => finding.decision === 'blur').length, 0);
  const result = { status: status || (pending ? 'review' : 'ready'), pending, corrected, images };
  if (record?.error) result.error = record.error;
  return result;
}

async function recordIsCurrent(record, paths, checkHash = false) {
  if (!samePaths(record, paths) || record.error) return false;
  for (const image of record.images) {
    if (!Array.isArray(image.findings) ||
        image.findings.some((finding) => finding.kind === 'decoded' && finding.decision !== 'blur')) return false;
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
      try {
        const images = [];
        for (const relative of job.paths) {
          const first = await sourceInfo(relative, true);
          const inspected = await inspectBatchQrImage(first.full);
          if (!Number.isSafeInteger(inspected.width) || inspected.width <= 0 ||
              !Number.isSafeInteger(inspected.height) || inspected.height <= 0 || !Array.isArray(inspected.findings)) {
            throw new Error('Dimensiones o hallazgos del detector inválidos');
          }
          const last = await sourceInfo(relative, true);
          if (first.fingerprint.sha256 !== last.fingerprint.sha256 || first.fingerprint.size !== last.fingerprint.size ||
              first.fingerprint.mtimeMs !== last.fingerprint.mtimeMs) throw new Error('La imagen cambió durante el análisis');
          const old = previous?.images?.find((image) => image.path === relative && image.fingerprint?.sha256 === first.fingerprint.sha256);
          const findings = (inspected.findings || []).map((finding, index) => {
            if (!['decoded', 'possible'].includes(finding.kind) || !finding.box ||
                !['left', 'top', 'width', 'height'].every((key) => Number.isSafeInteger(finding.box[key])) ||
                finding.box.left < 0 || finding.box.top < 0 || finding.box.width <= 0 || finding.box.height <= 0 ||
                finding.box.left + finding.box.width > inspected.width ||
                finding.box.top + finding.box.height > inspected.height) {
              throw new Error('Resultado del detector inválido');
            }
            const id = crypto.createHash('sha256').update(JSON.stringify([relative, first.fingerprint.sha256, finding.kind, finding.box, index])).digest('hex').slice(0, 24);
            const decision = finding.kind === 'decoded' ? 'blur' : (old?.findings?.find((entry) => entry.id === id)?.decision ?? null);
            return { id, kind: finding.kind, box: finding.box, decision };
          });
          images.push({ path: relative, width: inspected.width, height: inspected.height, fingerprint: first.fingerprint, findings });
        }
        await writeSidecar(job.id, { version: 1, itemId: job.id, required: previous?.required === true, images });
      } catch (error) {
        await writeSidecar(job.id, { version: 1, itemId: job.id, required: previous?.required === true, images: previous?.images || [], requestedPaths: job.paths, error: String(error?.message || error) });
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
    if (jobs.has(id)) return publicReview(record, jobs.get(id));
    if (record?.error && (samePaths(record, paths) ||
        JSON.stringify(record.requestedPaths) === JSON.stringify(paths))) return publicReview(record, 'error');
    if (await recordIsCurrent(record, paths, checkHash)) return publicReview(record);
    await queueBatchQrReview(item);
    return publicReview(null, 'pending');
  } catch (error) {
    return { status: 'error', pending: 0, corrected: 0, images: [], error: String(error?.message || error) };
  }
}

export async function getBatchQrReview(item) {
  return inspectSaved(item);
}

export async function getBatchQrReviewSummary(item) {
  const { status, pending, corrected } = await getBatchQrReview(item);
  return { status, pending, corrected };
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

export async function requireBatchQrReviewForQueue(item) {
  const { id } = validateItem(item);
  return serialized(id, async () => {
    const review = await inspectSaved(item, true);
    if (review.status !== 'ready') return review;
    if (jobs.has(id)) return publicReview(await readSidecar(id), jobs.get(id));
    const record = await readSidecar(id);
    if (!record) return { status: 'pending', pending: 0, corrected: 0, images: [] };
    await writeSidecar(id, { ...record, required: true });
    return review;
  });
}

export async function retryBatchQrReview(item) {
  const { id } = validateItem(item);
  return serialized(id, async () => {
    if (jobs.has(id)) return publicReview(await readSidecar(id), jobs.get(id));
    const record = await readSidecar(id);
    if (record?.error) {
      const { error, ...withoutError } = record;
      await writeSidecar(id, withoutError);
      await queueBatchQrReview(item);
      return publicReview(withoutError, 'pending');
    }
    return inspectSaved(item);
  });
}

export async function decideBatchQrFinding(item, body) {
  const { id, paths } = validateItem(item);
  if (!body || typeof body.path !== 'string' || typeof body.findingId !== 'string' ||
      !['blur', 'discard'].includes(body.decision)) throw new Error('Decisión inválida');
  return serialized(id, async () => {
    const record = await readSidecar(id);
    if (!record || jobs.has(id) || !await recordIsCurrent(record, paths, true)) {
      throw new Error('La revisión cambió; vuelve a cargarla');
    }
    const image = record.images.find((entry) => entry.path === body.path);
    const finding = image?.findings.find((entry) => entry.id === body.findingId);
    if (!finding) throw new Error('Hallazgo no encontrado');
    if (finding.kind === 'decoded' && body.decision !== 'blur') throw new Error('Un QR leído debe difuminarse');
    finding.decision = body.decision;
    await writeSidecar(id, record);
    return publicReview(record);
  });
}
