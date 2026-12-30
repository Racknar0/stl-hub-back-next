import { PrismaClient, Prisma } from '@prisma/client';
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { requestBatchProxySwitch, requestBatchStop } from '../utils/batchProxySwitch.js';
import { buildBatchScanRequestData } from '../helpers/batchAi/buildBatchScanRequestData.js';
import { callGoogleBatchScan } from '../helpers/batchAi/callGoogleBatchScan.js';
import { extractArchiveWithFallback, isUnsupportedArchiveMethodError } from '../utils/archiveExtractor.js';
import sharp from 'sharp';
import { coverFirst } from '../services/batchPhotoPolicy.js';
import { selectBatchCover } from '../services/batchQrReview.service.js';
import { readReviews, changeReviews, recordDecision, blockedByCodex, cleanupReviews } from '../services/batchCodex.service.js';
import { afterMove, batchTransition, linkBatch } from '../services/telegramFileHistory.service.js';
import { collectFolderStats, newBatchPhotos } from '../services/batchFolderScan.service.js';
import { clearBatchPackage, prepareBatchPackage } from '../services/batchPackage.service.js';
import qdrantMultimodalService from '../services/qdrantMultimodal.service.js';
import { batchAccountLimitMb, batchAccountFreeMb, isActiveBatchBackup } from '../utils/batchAccountCapacity.js';
import { getBatchQrReview, getBatchQrReviewSummary, getBlockedBatchQrReviews, requireBatchQrReviewsForQueue, decideBatchQrFinding, approveBatchQrHandle, approveAllPendingBatchQrFindings, normalizeBatchQrHandle, queueBatchQrReview, retryBatchQrReview, rescanBatchPhotos, excludeBatchGalleryImage, normalizeBatchImagePath, getBatchGalleryExcludedPaths } from '../services/batchQrReview.service.js';

const prisma = new PrismaClient();
const UPLOADS_DIR = path.resolve('uploads');
const BATCH_DIR = path.join(UPLOADS_DIR, 'batch_imports');
const TELEGRAM_DIR = path.join(UPLOADS_DIR, 'telegram_downloads_organized');
const ARCHIVES_DIR = path.join(UPLOADS_DIR, 'archives');
const ARCHIVE_EXTS = ['.rar', '.zip', '.7z', '.tar', '.gz', '.tgz'];
const TITLE_PREFIX_RE = /^\s*STL\s*-\s*/i;

let batchScanRunSeq = 0;
let batchScanStatus = {
  runId: 0,
  status: 'idle',
  phase: 'idle',
  message: 'Sin escaneo en ejecución.',
  current: 0,
  total: 0,
  percent: 0,
  startedAt: null,
  updatedAt: Date.now(),
  finishedAt: null,
  error: null,
  counters: {
    archives: { done: 0, total: 0 },
    folders: { done: 0, total: 0 },
    items: { done: 0, total: 0 },
  },
  result: null,
};

function sanitizeCounterPair(raw = {}, fallback = {}) {
  const doneRaw = Number(raw?.done ?? fallback?.done ?? 0);
  const totalRaw = Number(raw?.total ?? fallback?.total ?? 0);
  const done = Number.isFinite(doneRaw) ? Math.max(0, Math.floor(doneRaw)) : 0;
  const total = Number.isFinite(totalRaw) ? Math.max(0, Math.floor(totalRaw)) : 0;
  return { done, total };
}

function computePercent(current, total) {
  const c = Number(current || 0);
  const t = Number(total || 0);
  if (!Number.isFinite(t) || t <= 0) return 0;
  if (!Number.isFinite(c) || c <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((c / t) * 100)));
}

function setBatchScanStatus(patch = {}, options = {}) {
  const prev = batchScanStatus;
  const next = {
    ...prev,
    ...patch,
    counters: {
      archives: sanitizeCounterPair(patch?.counters?.archives, prev?.counters?.archives),
      folders: sanitizeCounterPair(patch?.counters?.folders, prev?.counters?.folders),
      items: sanitizeCounterPair(patch?.counters?.items, prev?.counters?.items),
    },
    updatedAt: Date.now(),
  };

  if (!Number.isFinite(Number(next.current))) next.current = Number(prev.current || 0);
  if (!Number.isFinite(Number(next.total))) next.total = Number(prev.total || 0);

  if (patch?.percent == null) {
    next.percent = computePercent(next.current, next.total);
  } else {
    const explicit = Number(patch.percent);
    next.percent = Number.isFinite(explicit) ? Math.max(0, Math.min(100, Math.round(explicit))) : computePercent(next.current, next.total);
  }

  batchScanStatus = next;

  if (options?.log) {
    console.info(
      `[BATCH SCAN][STATUS] run=${next.runId} status=${next.status} phase=${next.phase} ` +
      `pct=${next.percent}% step=${next.current}/${next.total} msg=${next.message}`
    );
  }

  return batchScanStatus;
}

function beginBatchScanStatus() {
  batchScanRunSeq += 1;
  batchScanStatus = {
    runId: batchScanRunSeq,
    status: 'running',
    phase: 'initializing',
    message: 'Iniciando escaneo de batch_imports...',
    current: 0,
    total: 1,
    percent: 0,
    startedAt: Date.now(),
    updatedAt: Date.now(),
    finishedAt: null,
    error: null,
    counters: {
      archives: { done: 0, total: 0 },
      folders: { done: 0, total: 0 },
      items: { done: 0, total: 0 },
    },
    result: null,
  };
  console.info(`[BATCH SCAN][STATUS] run=${batchScanStatus.runId} status=running phase=initializing`);
  return batchScanStatus;
}

function completeBatchScanStatus(patch = {}, status = 'done') {
  return setBatchScanStatus(
    {
      status,
      phase: status,
      finishedAt: Date.now(),
      ...(patch || {}),
    },
    { log: true }
  );
}

function normalizeBaseTitle(raw, fallback = 'Asset') {
  const cleaned = String(raw || '')
    .replace(TITLE_PREFIX_RE, '')
    // Quitar extensiones típicas de archivos comprimidos al final del título.
    .replace(/\.(zip|rar|7z|7zs|tar|gz|tgz)(\d+)?$/i, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || fallback;
}

function normalizeBilingualTitlePair(rawEs, rawEn, fallback = 'Asset') {
  const es = normalizeBaseTitle(rawEs, '');
  const en = normalizeBaseTitle(rawEn, '');
  const base = es || en || normalizeBaseTitle(fallback, 'Asset');
  return {
    es: es || base,
    en: en || base,
  };
}

function buildDefaultBilingualDescription(rawEs, rawEn, fallback = 'asset') {
  const pair = normalizeBilingualTitlePair(rawEs, rawEn, fallback);
  const esBase = String(pair.es || fallback || 'asset').trim();
  const enBase = String(pair.en || esBase || fallback || 'asset').trim();
  return {
    es: `Modelo STL de ${esBase}.`,
    en: `STL model of ${enBase}.`,
  };
}

function normalizeTitleKey(raw) {
  return normalizeBaseTitle(raw, '').toLowerCase();
}

function toTitleCase(raw) {
  return String(raw || '')
    .split(' ')
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')
    .trim();
}

function beautifySuggestedTitle(raw, fallback = 'Asset') {
  const normalized = normalizeBaseTitle(raw, fallback)
    .replace(/[\[\](){}]/g, ' ')
    .replace(/\b(v\d+|final|fix|stl|3d|model|modelo|pack|bundle|archivo|file)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return toTitleCase(normalized || normalizeBaseTitle(fallback, 'Asset'));
}

function buildAssetTitle(baseTitle) {
  return `STL - ${String(baseTitle || '').trim()}`;
}

function normalizeTagLabel(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function normalizeTagSlug(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function normalizeBatchTagEntry(raw) {
  if (typeof raw === 'string') {
    const label = normalizeTagLabel(raw);
    if (!label) return null;
    return {
      name: label,
      nameEn: label,
      es: label,
      en: label,
      slug: normalizeTagSlug(label),
      slugEn: normalizeTagSlug(label),
    };
  }

  if (!raw || typeof raw !== 'object') return null;

  const id = Number(raw.id || 0);
  const es = normalizeTagLabel(raw.es || raw.name || raw.label || '');
  const en = normalizeTagLabel(raw.en || raw.nameEn || es);
  const slug = normalizeTagSlug(raw.slug || en || es);
  const slugEn = normalizeTagSlug(raw.slugEn || en || es);

  if (!id && !es && !en && !slug) return null;

  return {
    ...(id > 0 ? { id } : {}),
    ...(es ? { name: es, es } : {}),
    ...(en ? { nameEn: en, en } : {}),
    ...(slug ? { slug } : {}),
    ...(slugEn ? { slugEn } : {}),
  };
}

function normalizeBatchTags(rawTags, max = 3) {
  const input = Array.isArray(rawTags) ? rawTags : [];
  const out = [];
  const seen = new Set();

  for (const entry of input) {
    const tag = normalizeBatchTagEntry(entry);
    if (!tag) continue;
    const key =
      normalizeTagSlug(tag.slug) ||
      normalizeTagSlug(tag.slugEn) ||
      normalizeTagSlug(tag.es) ||
      normalizeTagSlug(tag.en) ||
      normalizeTagSlug(tag.name) ||
      normalizeTagSlug(tag.nameEn) ||
      String(tag.id || '').trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= max) break;
  }

  return out;
}

async function assetTitleExists(baseTitle) {
  const full = buildAssetTitle(baseTitle);
  const existing = await prisma.asset.findFirst({
    where: {
      OR: [{ title: full }, { titleEn: full }],
    },
    select: { id: true },
  });
  return !!existing;
}

async function buildReservedBatchTitleSet(skipIds = []) {
  const skip = Array.isArray(skipIds) ? skipIds.map(Number).filter((n) => Number.isFinite(n) && n > 0) : [];
  const existingItems = await prisma.batchImportItem.findMany({
    where: {
      id: skip.length ? { notIn: skip } : undefined,
      status: { in: ['DRAFT', 'QUEUED', 'PROCESSING', 'COMPLETED'] },
    },
    select: { title: true, folderName: true },
  });

  const used = new Set();
  for (const row of existingItems) {
    const key = normalizeTitleKey(row?.title || row?.folderName || '');
    if (key) used.add(key);
  }
  return used;
}

async function ensureUniqueBatchTitle(rawTitle, reservedKeys) {
  const base = normalizeBaseTitle(rawTitle);
  let attempt = 1;
  while (attempt <= 500) {
    const candidate = attempt === 1 ? base : `${base} ${attempt}`;
    const key = normalizeTitleKey(candidate);
    const usedByBatch = key && reservedKeys?.has(key);
    const usedByAsset = await assetTitleExists(candidate);

    if (!usedByBatch && !usedByAsset) {
      if (key) reservedKeys?.add(key);
      return candidate;
    }
    attempt += 1;
  }
  throw new Error('No se pudo generar un título único para batch');
}



async function withTimeout(promise, timeoutMs, timeoutCode = 'OP_TIMEOUT') {
  const ms = Number(timeoutMs);
  if (!Number.isFinite(ms) || ms <= 0) return promise;

  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error(timeoutCode), { code: timeoutCode })), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function directoryHasEntries(dirPath) {
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    return Array.isArray(entries) && entries.length > 0;
  } catch {
    return false;
  }
}

function getShallowDirSnapshot(dirPath) {
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    let dirs = 0;
    let files = 0;
    for (const e of entries) {
      if (e.isDirectory()) dirs += 1;
      else if (e.isFile()) files += 1;
    }
    return {
      exists: true,
      entries: entries.length,
      dirs,
      files,
    };
  } catch {
    return {
      exists: false,
      entries: 0,
      dirs: 0,
      files: 0,
    };
  }
}

function removeDirIfEmpty(absDir) {
  try {
    if (!fs.existsSync(absDir)) return;
    const entries = fs.readdirSync(absDir);
    if (entries.length === 0) fs.rmSync(absDir, { recursive: true, force: true });
  } catch {}
}

// Copia local del comprimido (uploads/archives/<slug>/...) que el worker guarda para reintentar backups.
// Al borrar el item ya no se reintentará, así que la copia sobra.
async function deleteLocalArchiveForItem(item) {
  try {
    if (!item?.createdAssetId) return false;
    const asset = await prisma.asset.findUnique({ where: { id: Number(item.createdAssetId) }, select: { archiveName: true } });
    const rel = String(asset?.archiveName || '').replace(/^\/+/, '');
    if (!rel) return false;
    const abs = path.resolve(ARCHIVES_DIR, rel);
    if (!abs.startsWith(path.resolve(ARCHIVES_DIR) + path.sep) || !fs.existsSync(abs)) return false;
    fs.rmSync(abs, { force: true });
    removeDirIfEmpty(path.dirname(abs));
    console.log(`[BATCH DELETE] Copia local borrada: ${rel}`);
    return true;
  } catch (e) {
    console.warn(`[BATCH DELETE] Warn al borrar copia local del item ${item?.id}: ${e.message}`);
    return false;
  }
}

function unpackAiScanResult(rawValue) {
  if (Array.isArray(rawValue)) {
    return { suggestions: rawValue, stats: null };
  }
  if (!rawValue || typeof rawValue !== 'object') {
    return { suggestions: [], stats: null };
  }

  const suggestions = Array.isArray(rawValue.suggestions)
    ? rawValue.suggestions
    : Array.isArray(rawValue.items)
      ? rawValue.items
      : [];
  const stats = rawValue.stats && typeof rawValue.stats === 'object' ? rawValue.stats : null;

  return { suggestions, stats };
}

async function applyAiSuggestionsToBatchItems(rawSuggestions, { source = 'manual-retry-ai' } = {}) {
  const aiSuggestions = Array.isArray(rawSuggestions) ? rawSuggestions : [];
  if (aiSuggestions.length <= 0) {
    console.log(`[BATCH][AI][APPLY] source=${source} sugerencias=0`);
    return { applied: 0, skipped: 0, failed: 0, total: 0 };
  }

  const suggestionItemIds = Array.from(new Set(
    aiSuggestions
      .map((s) => Number(s?.itemId || 0))
      .filter((n) => Number.isFinite(n) && n > 0)
  ));
  const reservedKeys = await buildReservedBatchTitleSet(suggestionItemIds);

  let applied = 0;
  let skipped = 0;
  let failed = 0;

  for (const suggestion of aiSuggestions) {
    const itemId = Number(suggestion?.itemId || 0);
    if (!itemId) continue;

    const current = await prisma.batchImportItem.findUnique({
      where: { id: itemId },
      select: { id: true, status: true, title: true, titleEn: true, folderName: true },
    });

    if (!current) {
      skipped += 1;
      continue;
    }

    const statusNow = String(current.status || '').toUpperCase();
    if (!['DRAFT', 'FAILED', 'PENDING'].includes(statusNow)) {
      skipped += 1;
      continue;
    }

    const nameEs = String(suggestion?.nombre?.es || '').trim();
    const nameEn = String(suggestion?.nombre?.en || '').trim();
    const fallbackBase = current.title || current.folderName || 'Asset';
    let safeName = normalizeBilingualTitlePair(nameEs, nameEn, fallbackBase);
    if (normalizeTitleKey(safeName.es) === normalizeTitleKey(fallbackBase)) {
      const pretty = beautifySuggestedTitle(fallbackBase, 'Asset');
      safeName = normalizeBilingualTitlePair(pretty, safeName.en || pretty, pretty);
    }

    const uniqueEs = await ensureUniqueBatchTitle(safeName.es, reservedKeys);
    safeName = normalizeBilingualTitlePair(uniqueEs, safeName.en || uniqueEs, uniqueEs);

    const tags = Array.isArray(suggestion?.tags)
      ? suggestion.tags.slice(0, 3)
      : [];

    const categoryObj = suggestion?.categoria && typeof suggestion.categoria === 'object'
      ? suggestion.categoria
      : null;

    const data = {
      title: safeName.es,
      titleEn: safeName.en,
    };

    const descEs = String(suggestion?.descripcion?.es || '').trim();
    const descEn = String(suggestion?.descripcion?.en || '').trim();
    if (descEs) data.description = descEs;
    if (descEn) data.descriptionEn = descEn;

    const normalizedTags = normalizeBatchTags(tags, 3);
    if (normalizedTags.length > 0) data.tags = normalizedTags;
    if (categoryObj && (categoryObj.id || categoryObj.slug)) {
      data.categories = [categoryObj];
    }

    try {
      await prisma.batchImportItem.update({
        where: { id: itemId },
        data,
      });
      applied += 1;
    } catch (applyErr) {
      failed += 1;
      console.error('[BATCH][AI][APPLY_WARN]', applyErr?.message || applyErr);
      console.error('[BATCH][AI][APPLY_WARN][ITEM]', {
        itemId,
        hasTags: Array.isArray(data.tags) ? data.tags.length : 0,
        hasCategories: Array.isArray(data.categories) ? data.categories.length : 0,
        hasDescription: !!(data.description || data.descriptionEn),
      });
    }
  }

  console.log(`[BATCH][AI][APPLY] source=${source} sugerencias aplicadas=${applied} skip=${skipped} fail=${failed} total=${aiSuggestions.length}`);
  return { applied, skipped, failed, total: aiSuggestions.length };
}

function buildAiScanItemFromBatchItem(item) {
  const batchFolder = String(item?.batch?.folderName || '').trim();
  const itemFolder = String(item?.folderName || '').trim();
  const sourcePathHint = itemFolder
    ? (batchFolder ? `${batchFolder}/${itemFolder}` : itemFolder)
    : (batchFolder || itemFolder || 'batch-item');

  const sourceTitle = String(item?.title || itemFolder || batchFolder || `Asset ${item?.id || ''}`).trim() || 'Asset';
  const sourceTitleEn = String(item?.titleEn || sourceTitle).trim() || sourceTitle;
  const imagePaths = Array.isArray(item?.images)
    ? item.images.map((img) => String(img || '').trim()).filter(Boolean)
    : [];

  return {
    itemId: Number(item?.id || 0) || null,
    batchFolder,
    itemFolder: itemFolder || '(root)',
    assetName: sourceTitle,
    sourceTitle,
    sourceTitleEn,
    sourcePathHint,
    sizeMB: Number(item?.pesoMB || 0),
    imagesCount: imagePaths.length,
    imagePaths,
    imageNameHints: imagePaths.slice(0, 4).map((img) => String(img || '').split('/').pop()).filter(Boolean),
    existingStatus: String(item?.status || 'DRAFT'),
  };
}

// POST /api/batch-imports/scan
export const scanLocalDirectory = async (req, res) => {
  const extractedArchivesThisRun = [];
  const skippedPackages = [];
  const preserveArchives = new Set();
  let stopScanWatchdog = () => {};

  // Determinar directorio fuente: 'telegram' usa la carpeta del Organizer, default usa batch_imports (SCP)
  const source = String(req?.query?.source || req?.body?.source || '').toLowerCase();
  const isTelegramSource = source === 'telegram';
  const EFFECTIVE_DIR = isTelegramSource ? TELEGRAM_DIR : BATCH_DIR;

  try {
    if (String(batchScanStatus?.status || '').toLowerCase() === 'running') {
      return res.status(409).json({
        success: false,
        message: 'Ya existe un escaneo en progreso.',
        scan: batchScanStatus,
      });
    }

    const startedStatus = beginBatchScanStatus();
    const activeRunId = Number(startedStatus?.runId || 0);
    const scanStartedAt = Number(startedStatus?.startedAt || Date.now());
    const warnAfterSecRaw = Number(process.env.BATCH_SCAN_STALL_WARN_S || 40);
    const errorAfterSecRaw = Number(process.env.BATCH_SCAN_STALL_ERROR_S || 120);
    const watchdogEveryMsRaw = Number(process.env.BATCH_SCAN_WATCHDOG_MS || 10000);
    const warnAfterSec = Number.isFinite(warnAfterSecRaw) && warnAfterSecRaw > 0 ? Math.floor(warnAfterSecRaw) : 40;
    const errorAfterSec = Number.isFinite(errorAfterSecRaw) && errorAfterSecRaw > warnAfterSec ? Math.floor(errorAfterSecRaw) : 120;
    const watchdogEveryMs = Number.isFinite(watchdogEveryMsRaw) && watchdogEveryMsRaw >= 2000 ? Math.floor(watchdogEveryMsRaw) : 10000;

    let stallNotified = false;
    const watchdogId = setInterval(() => {
      const snap = batchScanStatus;
      if (Number(snap?.runId || 0) !== activeRunId) return;

      const now = Date.now();
      const staleSec = Math.max(0, Math.floor((now - Number(snap?.updatedAt || now)) / 1000));
      const elapsedSec = Math.max(0, Math.floor((now - scanStartedAt) / 1000));
      const line =
        `[BATCH SCAN][HEARTBEAT] run=${snap.runId} phase=${snap.phase} status=${snap.status} ` +
        `step=${snap.current}/${snap.total} pct=${snap.percent}% ` +
        `archives=${snap?.counters?.archives?.done || 0}/${snap?.counters?.archives?.total || 0} ` +
        `folders=${snap?.counters?.folders?.done || 0}/${snap?.counters?.folders?.total || 0} ` +
        `items=${snap?.counters?.items?.done || 0}/${snap?.counters?.items?.total || 0} ` +
        `lastUpdate=${staleSec}s elapsed=${elapsedSec}s msg=${snap.message}`;

      if (staleSec >= errorAfterSec) {
        console.error(line.replace('[HEARTBEAT]', '[STALL]'));
        if (!stallNotified) {
          stallNotified = true;
          prisma.notification.create({
            data: {
              title: 'Escaneo de lote atascado (Stall)',
              body: `El escaneo del lote (runId: ${snap.runId}) se ha detectado como atascado en la fase "${snap.phase}". Última actualización hace ${staleSec}s. Progreso: ${snap.percent}%.`,
              status: 'UNREAD',
              type: 'BATCH_UPLOADER',
              typeStatus: 'ERROR'
            }
          }).catch(e => console.error('[WATCHDOG][NOTIF][WARN]', e.message));
        }
      } else if (staleSec >= warnAfterSec) {
        console.warn(line.replace('[HEARTBEAT]', '[SLOW]'));
      } else {
        console.info(line);
      }
    }, watchdogEveryMs);

    stopScanWatchdog = () => {
      try { clearInterval(watchdogId); } catch {}
    };

    if (!fs.existsSync(EFFECTIVE_DIR)) {
      fs.mkdirSync(EFFECTIVE_DIR, { recursive: true });
    }

    setBatchScanStatus(
      {
        phase: 'initializing',
        message: isTelegramSource ? 'Directorio telegram_downloads_organized preparado.' : 'Directorio batch_imports preparado.',
        current: 1,
        total: 1,
      },
      { log: true }
    );

    // ─── STEP 0: Auto-descomprimir archivos sueltos en batch_imports/ ───
    const topEntries = fs.readdirSync(EFFECTIVE_DIR, { withFileTypes: true });
    const topArchives = topEntries
      .filter(e => e.isFile() && ARCHIVE_EXTS.includes(path.extname(e.name).toLowerCase()));

    setBatchScanStatus(
      {
        phase: topArchives.length > 0 ? 'decompress' : 'discovery',
        message: topArchives.length > 0
          ? `Descomprimiendo ${topArchives.length} archivo(s) detectados...`
          : 'Sin comprimidos sueltos. Iniciando discovery...',
        current: 0,
        total: Math.max(topArchives.length, 1),
        counters: {
          archives: { done: 0, total: topArchives.length },
        },
      },
      { log: true }
    );

    console.info(`[BATCH SCAN][START] batchDir=${EFFECTIVE_DIR} source=${isTelegramSource ? 'telegram' : 'scp'} archives=${topArchives.length}`);

    let archivesDone = 0;
    const rawExtractTimeout = Number(process.env.BATCH_SCAN_EXTRACT_TIMEOUT_MS || 0);
    const extractTimeoutMs = Number.isFinite(rawExtractTimeout) && rawExtractTimeout > 0 ? rawExtractTimeout : 0;

    for (const arc of topArchives) {
      const arcStartedAt = Date.now();
      const arcPath = path.join(EFFECTIVE_DIR, arc.name);
      const extractDir = path.join(EFFECTIVE_DIR, path.parse(arc.name).name);
      const extractDirExistedBefore = fs.existsSync(extractDir);
      const extractDirHasEntries = extractDirExistedBefore && directoryHasEntries(extractDir);
      let arcSizeMB = 0;
      try {
        arcSizeMB = Number((Number(fs.statSync(arcPath).size || 0) / (1024 * 1024)).toFixed(2));
      } catch {}
      const nextArchiveNumber = archivesDone + 1;
      const startPct = topArchives.length > 0
        ? Math.round((archivesDone / topArchives.length) * 100)
        : 100;
      console.info(`[BATCH SCAN][DECOMPRESS] ${startPct}% (${nextArchiveNumber}/${topArchives.length}) iniciando ${arc.name} sizeMB=${arcSizeMB}`);

      if (extractDirHasEntries) {
        archivesDone += 1;
        const elapsedMs = Date.now() - arcStartedAt;
        const donePct = topArchives.length > 0
          ? Math.round((archivesDone / topArchives.length) * 100)
          : 100;
        console.info(`[BATCH SCAN][DECOMPRESS] ${donePct}% (${archivesDone}/${topArchives.length}) skip ${arc.name} (destino ya extraído) ms=${elapsedMs}`);
        setBatchScanStatus(
          {
            phase: 'decompress',
            message: `Saltando ${arc.name}: carpeta destino ya contiene archivos`,
            current: archivesDone,
            total: Math.max(topArchives.length, 1),
            counters: {
              archives: { done: archivesDone, total: topArchives.length },
            },
          },
          { log: true }
        );
        continue;
      }

      console.log(`[BATCH SCAN] Descomprimiendo ${arc.name} → ${extractDir}`);
      try {
        fs.mkdirSync(extractDir, { recursive: true });
        const decompressStartAt = Date.now();
        const heartbeat = setInterval(() => {
          const elapsedSec = Math.max(1, Math.floor((Date.now() - decompressStartAt) / 1000));
          const shouldLogHeartbeat = elapsedSec % 30 === 0;
          const partial = getShallowDirSnapshot(extractDir);
          const currentPercentRaw = Number(batchScanStatus?.percent);
          const currentPercent = Number.isFinite(currentPercentRaw)
            ? Math.max(0, Math.min(100, Math.floor(currentPercentRaw)))
            : 0;
          setBatchScanStatus(
            {
              phase: 'decompress',
              message: `Descomprimiendo ${arc.name} (${nextArchiveNumber}/${topArchives.length}) · ${elapsedSec}s · outDirs=${partial.dirs} outFiles=${partial.files}`,
              current: archivesDone,
              total: Math.max(topArchives.length, 1),
              percent: currentPercent,
              counters: {
                archives: { done: archivesDone, total: topArchives.length },
              },
            },
            { log: shouldLogHeartbeat }
          );
        }, 5000);

        let extraction;
        let lastExtractPercent = -1;
        let lastProgressLogAt = 0;
        let lastProgressFile = '';
        try {
          extraction = await withTimeout(
            extractArchiveWithFallback(arcPath, extractDir, {
              onProgress: (progress) => {
                const now = Date.now();
                const pctRaw = Number(progress?.percent);
                const pct = Number.isFinite(pctRaw) ? Math.max(0, Math.min(100, Math.floor(pctRaw))) : null;
                const file = String(progress?.file || '').trim();

                const shouldUpdateByPct = pct != null && pct !== lastExtractPercent;
                const shouldUpdateByTime = now - lastProgressLogAt >= 8000;
                const shouldUpdateByFile = !!file && file !== lastProgressFile;
                if (!shouldUpdateByPct && !shouldUpdateByTime && !shouldUpdateByFile) return;

                if (pct != null) lastExtractPercent = pct;
                if (file) lastProgressFile = file;
                lastProgressLogAt = now;

                const elapsedSec = Math.max(1, Math.floor((now - decompressStartAt) / 1000));
                const partial = getShallowDirSnapshot(extractDir);
                const globalPercent = topArchives.length > 0
                  ? Math.max(0, Math.min(100, Math.round(((archivesDone + ((pct ?? 0) / 100)) / topArchives.length) * 100)))
                  : (pct ?? 0);

                const fileHint = file ? ` · file=${file}` : '';
                setBatchScanStatus(
                  {
                    phase: 'decompress',
                    message: `Descomprimiendo ${arc.name} (${nextArchiveNumber}/${topArchives.length}) · ${pct != null ? `${pct}%` : 'trabajando'}${fileHint} · ${elapsedSec}s · outDirs=${partial.dirs} outFiles=${partial.files}`,
                    current: archivesDone,
                    total: Math.max(topArchives.length, 1),
                    percent: globalPercent,
                    counters: {
                      archives: { done: archivesDone, total: topArchives.length },
                    },
                  },
                  { log: pct != null ? (pct % 10 === 0) : shouldUpdateByTime }
                );

                if (shouldUpdateByPct || shouldUpdateByFile) {
                  console.info(
                    `[BATCH SCAN][DECOMPRESS][PROGRESS] arc=${arc.name} ` +
                    `pct=${pct != null ? `${pct}%` : '-'} elapsed=${elapsedSec}s file=${file || '-'} outDirs=${partial.dirs} outFiles=${partial.files}`
                  );
                }
              }
            }),
            extractTimeoutMs,
            'BATCH_SCAN_EXTRACT_TIMEOUT'
          );
        } finally {
          clearInterval(heartbeat);
        }

        extractedArchivesThisRun.push({
          archiveName: arc.name,
          arcPath,
          extractDir,
          extractDirExistedBefore,
        });
        archivesDone += 1;
        const elapsedMs = Date.now() - arcStartedAt;
        const donePct = topArchives.length > 0
          ? Math.round((archivesDone / topArchives.length) * 100)
          : 100;
        console.info(`[BATCH SCAN][DECOMPRESS] ${donePct}% (${archivesDone}/${topArchives.length}) completado ${arc.name} tool=${extraction.tool} ms=${elapsedMs}`);
        console.log(`[BATCH SCAN] OK ${arc.name} (tool=${extraction.tool})`);
        setBatchScanStatus(
          {
            phase: 'decompress',
            message: `Descompresión ${archivesDone}/${topArchives.length}: ${arc.name}`,
            current: archivesDone,
            total: Math.max(topArchives.length, 1),
            counters: {
              archives: { done: archivesDone, total: topArchives.length },
            },
          },
          { log: true }
        );
      } catch (e) {
        archivesDone += 1;
        const elapsedMs = Date.now() - arcStartedAt;
        const donePct = topArchives.length > 0
          ? Math.round((archivesDone / topArchives.length) * 100)
          : 100;
        console.warn(`[BATCH SCAN][DECOMPRESS] ${donePct}% (${archivesDone}/${topArchives.length}) fallo ${arc.name} ms=${elapsedMs}`);
        const isExtractTimeout = String(e?.code || e?.message || '').includes('BATCH_SCAN_EXTRACT_TIMEOUT');
        const errMsg = isExtractTimeout
          ? `Timeout descomprimiendo ${arc.name}. Ajusta BATCH_SCAN_EXTRACT_TIMEOUT_MS si necesitas más tiempo.`
          : `Error descomprimiendo ${arc.name}: ${e.message}`;
        console.error(`[BATCH SCAN] ${errMsg}`);
        setBatchScanStatus(
          {
            phase: 'decompress',
            message: `${isExtractTimeout ? 'Timeout' : 'Fallo'} al descomprimir ${arc.name} (${archivesDone}/${topArchives.length})`,
            current: archivesDone,
            total: Math.max(topArchives.length, 1),
            counters: {
              archives: { done: archivesDone, total: topArchives.length },
            },
          },
          { log: true }
        );
        try {
          if (!extractDirExistedBefore && fs.existsSync(extractDir)) {
            fs.rmSync(extractDir, { recursive: true, force: true });
          }
        } catch {}
      }
    }

    // ─── STEP 1: Leer carpetas resultantes ───
    const entries = fs.readdirSync(EFFECTIVE_DIR, { withFileTypes: true });
    const folders = entries.filter(e => e.isDirectory()).map(e => e.name);
    console.info(`[BATCH SCAN][DISCOVERY] carpetas detectadas=${folders.length}`);

    const folderPlans = folders.map((folder) => {
      const batchPath = path.join(EFFECTIVE_DIR, folder);
      let subEntries = [];
      try {
        subEntries = fs.readdirSync(batchPath, { withFileTypes: true });
      } catch {
        subEntries = [];
      }
      const assetFolders = subEntries.filter((e) => e.isDirectory()).map((e) => e.name);
      // El Organizer ya agrupó cada entrega. Sus subcarpetas son piezas de esa entrega.
      const foldersToProcess = !isTelegramSource && assetFolders.length > 0 ? assetFolders : [''];
      return { folder, batchPath, foldersToProcess };
    });

    const totalDiscoveryItems = folderPlans.reduce((acc, p) => acc + p.foldersToProcess.length, 0);

    setBatchScanStatus(
      {
        phase: 'discovery',
        message: `Discovery de ${folderPlans.length} lote(s) y ${totalDiscoveryItems} carpeta(s) de assets...`,
        current: 0,
        total: Math.max(totalDiscoveryItems, 1),
        counters: {
          archives: { done: archivesDone, total: topArchives.length },
          folders: { done: 0, total: folderPlans.length },
          items: { done: 0, total: totalDiscoveryItems },
        },
      },
      { log: true }
    );

    if (folders.length === 0) {
      completeBatchScanStatus({
        message: isTelegramSource
          ? 'No se encontraron carpetas en telegram_downloads_organized.'
          : 'No se encontraron carpetas en batch_imports.',
        current: 1,
        total: 1,
        percent: 100,
        result: {
          newlyQueuedCount: 0,
          scannedItemsCount: 0,
          deletedArchivesCount: 0,
          processedArchivesCount: extractedArchivesThisRun.length,
        },
      });
      return res.json({ success: true, message: 'No folders found in batch_imports', count: 0 });
    }

    let newlyQueuedCount = 0;
    const reservedStartedAt = Date.now();
    setBatchScanStatus(
      {
        phase: 'discovery',
        message: 'Discovery · DB: cargando títulos reservados del batch...',
      },
      { log: true }
    );
    const reservedKeys = await buildReservedBatchTitleSet();
    console.info(`[BATCH SCAN][DISCOVERY] reservedTitles=${reservedKeys.size} ms=${Date.now() - reservedStartedAt}`);
    const aiScannedItems = [];

    let processedDiscoveryItems = 0;
    for (let folderIdx = 0; folderIdx < folderPlans.length; folderIdx += 1) {
      const folderStartedAt = Date.now();
      const { folder, batchPath, foldersToProcess } = folderPlans[folderIdx];
      console.info(`[BATCH SCAN][FOLDER][START] (${folderIdx + 1}/${folderPlans.length}) folder=${folder} items=${foldersToProcess.length}`);
      setBatchScanStatus(
        {
          phase: 'discovery',
          message: `Batch ${folder} · DB: buscando/creando cabecera de lote`,
          counters: {
            folders: { done: folderIdx, total: folderPlans.length },
            items: { done: processedDiscoveryItems, total: totalDiscoveryItems },
            archives: { done: archivesDone, total: topArchives.length },
          },
        },
        { log: false }
      );
      // Find or create the master BatchImport record
      let batch = await prisma.batchImport.findUnique({
        where: { folderName: folder }
      });

      if (!batch) {
        batch = await prisma.batchImport.create({
          data: {
            folderName: folder,
            status: 'PENDING'
          }
        });
      }

      let itemsCount = 0;

      for (const assetFolder of foldersToProcess) {
        const itemStartedAt = Date.now();
        processedDiscoveryItems += 1;
        const phaseItemLabel = assetFolder ? `${folder}/${assetFolder}` : `${folder}/(root)`;
        console.info(`[BATCH SCAN][ITEM][START] step=${processedDiscoveryItems}/${Math.max(totalDiscoveryItems, 1)} path=${phaseItemLabel}`);
        const shouldLogProgress =
          processedDiscoveryItems === 1 ||
          processedDiscoveryItems === totalDiscoveryItems ||
          (processedDiscoveryItems % 25 === 0);
        setBatchScanStatus(
          {
            phase: 'discovery',
            message: `Procesando ${phaseItemLabel} · FS: leyendo contenido de carpeta`,
            current: processedDiscoveryItems,
            total: Math.max(totalDiscoveryItems, 1),
            counters: {
              folders: { done: folderIdx, total: folderPlans.length },
              items: { done: processedDiscoveryItems, total: totalDiscoveryItems },
              archives: { done: archivesDone, total: topArchives.length },
            },
          },
          { log: shouldLogProgress }
        );

        const assetPath = path.join(batchPath, assetFolder);
        const stats = collectFolderStats(assetPath, UPLOADS_DIR);
        let statsMB = Number(stats.totalBytes || 0) / (1024 * 1024);
        console.info(`[BATCH SCAN][ITEM][STATS] path=${phaseItemLabel} files=${Number(stats.fileCount || 0)} sizeMB=${statsMB}`);
        const isEmptyAssetFolder = Number(stats.fileCount || 0) <= 0;

        // Create an item if it doesn't exist
        setBatchScanStatus(
          {
            phase: 'discovery',
            message: `Procesando ${phaseItemLabel} · DB: buscando item existente`,
            current: processedDiscoveryItems,
            total: Math.max(totalDiscoveryItems, 1),
            counters: {
              folders: { done: folderIdx, total: folderPlans.length },
              items: { done: processedDiscoveryItems, total: totalDiscoveryItems },
              archives: { done: archivesDone, total: topArchives.length },
            },
          },
          { log: false }
        );
        const existingItem = await prisma.batchImportItem.findFirst({
          where: { batchId: batch.id, folderName: assetFolder }
        });

        if (isEmptyAssetFolder) {
          // Evitar basura en cola: carpeta vacía no se procesa.
          if (existingItem && ['DRAFT', 'FAILED', 'PENDING'].includes(String(existingItem.status || '').toUpperCase())) {
            setBatchScanStatus(
              {
                phase: 'discovery',
                message: `Procesando ${phaseItemLabel} · DB: eliminando item vacío id=${existingItem.id}`,
              },
              { log: false }
            );
            await prisma.batchImportItem.delete({ where: { id: existingItem.id } }).catch(() => {});
            console.info(`[BATCH SCAN][DB][DELETE_EMPTY] id=${existingItem.id} path=${phaseItemLabel}`);
          }

          if (assetFolder) {
            try { if (fs.existsSync(assetPath)) fs.rmSync(assetPath, { recursive: true, force: true }); } catch {}
          } else {
            removeDirIfEmpty(batchPath);
          }

          console.info(`[BATCH SCAN][ITEM][SKIP_EMPTY] path=${phaseItemLabel} ms=${Date.now() - itemStartedAt}`);
          continue;
        }

        // Inspeccionar antes de ofrecer la ficha a Auto distribuir. Un fallo en una
        // entrega no elimina su origen ni cancela las demás del lote.
        if (!existingItem || ['DRAFT', 'FAILED'].includes(existingItem.status)) {
          try {
            const prepared = await prepareBatchPackage(assetPath);
            stats.images = prepared.images;
            statsMB = prepared.bytes / (1024 * 1024);
          } catch (error) {
            const reason = error.code != null ? 'No se pudo comprobar el contenido del paquete' :
              String(error.message).split('\n')[0].slice(0, 180);
            skippedPackages.push({ folder: phaseItemLabel, reason });
            preserveArchives.add(batchPath);
            console.warn('[BATCH SCAN][SKIP]', phaseItemLabel, reason);
            if (existingItem) itemsCount++;
            continue;
          }
        }

        const rawBaseTitle = assetFolder ? assetFolder.replace(/_/g, ' ') : folder.replace(/_/g, ' ');

        if (existingItem) {
          if (isTelegramSource && !assetFolder) await linkBatch(prisma, folder, existingItem.id);
          // Si ya existe en DRAFT o FAILED, corregir nombre y dejarlo listo para reintento.
          if (existingItem.status === 'DRAFT' || existingItem.status === 'FAILED') {
            const ownTitle = String(existingItem.title || rawBaseTitle || '').trim();
            const currentKey = normalizeTitleKey(ownTitle);
            if (currentKey) reservedKeys.delete(currentKey);
            const uniqueTitle = await ensureUniqueBatchTitle(ownTitle || rawBaseTitle, reservedKeys);
            const bilingualTitle = normalizeBilingualTitlePair(uniqueTitle, existingItem.titleEn || uniqueTitle, rawBaseTitle);

            const updateData = {
              title: bilingualTitle.es,
              titleEn: bilingualTitle.en,
              description: String(existingItem.description || '').trim() || buildDefaultBilingualDescription(bilingualTitle.es, bilingualTitle.en, rawBaseTitle).es,
              descriptionEn: String(existingItem.descriptionEn || '').trim() || buildDefaultBilingualDescription(bilingualTitle.es, bilingualTitle.en, rawBaseTitle).en,
            };

            if (existingItem.status === 'FAILED') {
              updateData.status = 'DRAFT';
              updateData.error = null;
              updateData.mainStatus = 'PENDING';
              updateData.backupStatus = 'PENDING';
              updateData.mainProgress = 0;
            }

            setBatchScanStatus(
              {
                phase: 'discovery',
                message: `Procesando ${phaseItemLabel} · DB: actualizando item existente id=${existingItem.id}`,
              },
              { log: false }
            );
            const additions = newBatchPhotos(existingItem, stats.images);
            updateData.pesoMB = statsMB;
            if (additions.length) {
              updateData.images = [...(existingItem.images ?? []), ...additions];
            }

            // Si alguien editó o encoló el modelo durante el escaneo, respetar su versión.
            const { count } = await prisma.batchImportItem.updateMany({
              where: { id: existingItem.id, status: existingItem.status, updatedAt: existingItem.updatedAt },
              data: updateData,
            });
            if (count) existingItem.pesoMB = statsMB;
            if (count && additions.length) {
              existingItem.images = updateData.images;
              queueBatchQrReview(existingItem).catch((error) => {
                console.error('[BATCH QR] No se pudo programar revisión:', error.message);
              });
            }
            console.info(`[BATCH SCAN][ITEM][EXISTING_UPDATE] id=${existingItem.id} statusPrev=${existingItem.status} path=${phaseItemLabel} updated=${count} addedPhotos=${count ? additions.length : 0}`);
          }

          aiScannedItems.push({
            itemId: existingItem.id,
            batchFolder: folder,
            itemFolder: assetFolder || '(root)',
            assetName: rawBaseTitle,
            sourceTitle: existingItem.title || rawBaseTitle,
            sourceTitleEn: existingItem.titleEn || existingItem.title || rawBaseTitle,
            sourcePathHint: assetFolder ? `${folder}/${assetFolder}` : folder,
            sizeMB: Number(existingItem.pesoMB || 0),
            imagesCount: Array.isArray(existingItem.images) ? existingItem.images.length : 0,
            imagePaths: Array.isArray(existingItem.images)
              ? existingItem.images.map((img) => String(img || '').trim()).filter(Boolean)
              : [],
            imageNameHints: Array.isArray(existingItem.images)
              ? existingItem.images.slice(0, 4).map((img) => String(img || '').split('/').pop()).filter(Boolean)
              : [],
            existingStatus: existingItem.status,
          });
          console.info(
            `[BATCH SCAN][ITEM][EXISTING] id=${existingItem.id} status=${existingItem.status} ` +
            `imgs=${Array.isArray(existingItem.images) ? existingItem.images.length : 0} sizeMB=${Number(existingItem.pesoMB || 0)} ` +
            `path=${phaseItemLabel} ms=${Date.now() - itemStartedAt}`
          );
          itemsCount++;
          continue;
        }

        if (!existingItem) {
          const uniqueTitle = await ensureUniqueBatchTitle(rawBaseTitle, reservedKeys);
          const bilingualTitle = normalizeBilingualTitlePair(uniqueTitle, uniqueTitle, rawBaseTitle);

          const pesoMB = statsMB;
          const images = stats.images;

          setBatchScanStatus(
            {
              phase: 'discovery',
              message: `Procesando ${phaseItemLabel} · DB: creando item nuevo`,
            },
            { log: false }
          );
          const createdItem = await prisma.batchImportItem.create({
            data: {
              batchId: batch.id,
              folderName: assetFolder, // Si es '', el worker apuntará directo al batchFolder
              title: bilingualTitle.es,
              titleEn: bilingualTitle.en,
              description: buildDefaultBilingualDescription(bilingualTitle.es, bilingualTitle.en, rawBaseTitle).es,
              descriptionEn: buildDefaultBilingualDescription(bilingualTitle.es, bilingualTitle.en, rawBaseTitle).en,
              pesoMB,
              images: images.length > 0 ? images : [],
              // Fase 2 (preview): todavía no seteamos categorías/tags desde IA.
              status: 'DRAFT',
              mainStatus: 'PENDING',
              backupStatus: 'PENDING',
              mainProgress: 0
            }
          });
          if (isTelegramSource && !assetFolder) await linkBatch(prisma, folder, createdItem.id);
          queueBatchQrReview(createdItem).catch((error) => {
            console.error('[BATCH QR] No se pudo programar revisión:', error.message);
          });

          aiScannedItems.push({
            itemId: createdItem.id,
            batchFolder: folder,
            itemFolder: assetFolder || '(root)',
            assetName: rawBaseTitle,
            sourceTitle: bilingualTitle.es,
            sourceTitleEn: bilingualTitle.en,
            sourcePathHint: assetFolder ? `${folder}/${assetFolder}` : folder,
            sizeMB: Number(pesoMB || 0),
            imagesCount: Array.isArray(images) ? images.length : 0,
            imagePaths: Array.isArray(images)
              ? images.map((img) => String(img || '').trim()).filter(Boolean)
              : [],
            imageNameHints: Array.isArray(images)
              ? images.slice(0, 4).map((img) => String(img || '').split('/').pop()).filter(Boolean)
              : [],
            existingStatus: 'NEW',
          });
          console.info(
            `[BATCH SCAN][ITEM][NEW] id=${createdItem.id} title="${bilingualTitle.es}" ` +
            `imgs=${images.length} sizeMB=${pesoMB} path=${phaseItemLabel} ms=${Date.now() - itemStartedAt}`
          );
          newlyQueuedCount++;
        }
        itemsCount++;
      }

      await prisma.batchImport.update({
        where: { id: batch.id },
        data: { totalItems: itemsCount }
      });
      console.info(`[BATCH SCAN][DB][BATCH_TOTAL] batchId=${batch.id} folder=${folder} totalItems=${itemsCount}`);

      setBatchScanStatus(
        {
          phase: 'discovery',
          message: `Batch ${folder} completado (${folderIdx + 1}/${folderPlans.length})`,
          counters: {
            folders: { done: folderIdx + 1, total: folderPlans.length },
            items: { done: processedDiscoveryItems, total: totalDiscoveryItems },
            archives: { done: archivesDone, total: topArchives.length },
          },
        },
        { log: true }
      );
      console.info(`[BATCH SCAN][FOLDER][DONE] (${folderIdx + 1}/${folderPlans.length}) folder=${folder} items=${itemsCount} ms=${Date.now() - folderStartedAt}`);
    }

    console.info(`[BATCH SCAN][DISCOVERY] items detectados=${aiScannedItems.length} nuevos=${newlyQueuedCount}`);

    // Solo borramos comprimidos originales cuando TODO el scan terminó correctamente.
    setBatchScanStatus(
      {
        phase: 'cleanup',
        message: extractedArchivesThisRun.length > 0
          ? `Limpiando ${extractedArchivesThisRun.length} comprimido(s) originales...`
          : 'Sin comprimidos por limpiar.',
        current: 0,
        total: Math.max(extractedArchivesThisRun.length, 1),
        counters: {
          folders: { done: folderPlans.length, total: folderPlans.length },
          items: { done: processedDiscoveryItems, total: totalDiscoveryItems },
          archives: { done: archivesDone, total: topArchives.length },
        },
      },
      { log: true }
    );

    let deletedArchivesCount = 0;
    let cleanupProgress = 0;
    for (const extracted of extractedArchivesThisRun) {
      try {
        if (!preserveArchives.has(extracted.extractDir) && fs.existsSync(extracted.arcPath)) {
          fs.unlinkSync(extracted.arcPath);
          deletedArchivesCount += 1;
        }
      } catch (e) {
        console.warn(`[BATCH SCAN] Warn borrando comprimido ${extracted.archiveName}: ${e.message}`);
      }

      cleanupProgress += 1;
      const shouldLogCleanup = cleanupProgress === extractedArchivesThisRun.length || (cleanupProgress % 25 === 0);
      setBatchScanStatus(
        {
          phase: 'cleanup',
          message: `Limpieza de comprimidos ${cleanupProgress}/${extractedArchivesThisRun.length}`,
          current: cleanupProgress,
          total: Math.max(extractedArchivesThisRun.length, 1),
        },
        { log: shouldLogCleanup }
      );
    }

    console.info(`[BATCH SCAN][DONE] nuevos=${newlyQueuedCount} comprimidos-borrados=${deletedArchivesCount}/${extractedArchivesThisRun.length} itemsDetectados=${aiScannedItems.length}`);

    completeBatchScanStatus({
      message: `Escaneo completado: detectados=${aiScannedItems.length}, nuevos=${newlyQueuedCount}, omitidos=${skippedPackages.length}`,
      current: 1,
      total: 1,
      percent: 100,
      counters: {
        archives: { done: archivesDone, total: topArchives.length },
        folders: { done: folderPlans.length, total: folderPlans.length },
        items: { done: processedDiscoveryItems, total: totalDiscoveryItems },
      },
      result: {
        newlyQueuedCount,
        scannedItemsCount: aiScannedItems.length,
        skippedPackages,
        deletedArchivesCount,
        processedArchivesCount: extractedArchivesThisRun.length,
      },
    });

    return res.json({
      success: true,
      message: `Escaneo completado. Se detectaron ${aiScannedItems.length} y se encolaron ${newlyQueuedCount} nuevos. Omitidos por inspección: ${skippedPackages.length}.`,
      newlyQueuedCount,
      scannedItemsCount: aiScannedItems.length,
      skippedPackages,
      deletedArchivesCount,
      processedArchivesCount: extractedArchivesThisRun.length,
    });

  } catch (error) {
    // Fallo global: limpiar solo lo extraído en esta corrida y conservar comprimidos para reintento.
    for (const extracted of extractedArchivesThisRun) {
      try {
        if (!extracted.extractDirExistedBefore && fs.existsSync(extracted.extractDir)) {
          fs.rmSync(extracted.extractDir, { recursive: true, force: true });
        }
      } catch (cleanupErr) {
        console.warn(`[BATCH SCAN] Rollback warn ${extracted.extractDir}: ${cleanupErr.message}`);
      }
    }

    console.error('[BATCH IMPORT SCAN ERROR]', error);
    try {
      const stackHead = String(error?.stack || '').split('\n').slice(0, 8).join(' | ');
      if (stackHead) console.error('[BATCH IMPORT SCAN ERROR][STACK]', stackHead);
    } catch {}
    completeBatchScanStatus(
      {
        message: `Escaneo falló: ${error?.message || error}`,
        error: String(error?.message || error),
      },
      'error'
    );
    return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
  } finally {
    stopScanWatchdog();
  }
};

// GET /api/batch-imports/scan-status
export const getScanStatus = async (_req, res) => {
  return res.json({ success: true, scan: batchScanStatus });
};

// GET /api/batch-imports
export const getBatchQueue = async (req, res) => {
  try {
    const reviews = readReviews();
    const limitRaw = Number(req?.query?.limit);
    const take = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 5000) : undefined;
    const queue = await prisma.batchImportItem.findMany({
      include: {
        batch: true
      },
      // Por id (clave primaria, mismo orden que createdAt): ordenar por createdAt sin índice hacía un
      // filesort con las columnas JSON grandes y MySQL fallaba con "Out of sort memory" (error 1038).
      orderBy: { id: 'desc' },
      ...(take ? { take } : {})
    });
    const items = [];
    for (const item of queue) {
      const qrReview = ['DRAFT', 'FAILED', 'PENDING', 'QUEUED'].includes(item.status)
        ? await getBatchQrReviewSummary(item)
        : null;
      const excluded = new Set(qrReview?.excludedPaths ?? await getBatchGalleryExcludedPaths(item));
      const images = excluded.size && Array.isArray(item.images)
        ? item.images.filter((image) => !excluded.has(normalizeBatchImagePath(image)))
        : item.images;
      items.push({ ...item, images: coverFirst(images, qrReview?.cover), qrReview, codex: reviews.items[item.id] ?? null });
    }
    return res.json({ success: true, items, codexHistory: reviews.history });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

export const getBatchItemQr = async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ success: false, message: 'id inválido' });
    const item = await prisma.batchImportItem.findUnique({ where: { id } });
    if (!item) return res.status(404).json({ success: false, message: 'Item no encontrado' });
    return res.json({ success: true, review: await getBatchQrReview(item) });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

const PHOTO_EDITABLE_STATUSES = ['DRAFT', 'FAILED', 'PENDING'];

async function assertBatchPhotoEditable(id) {
  const current = await prisma.batchImportItem.findUnique({ where: { id }, select: { status: true } });
  if (!current || !PHOTO_EDITABLE_STATUSES.includes(current.status)) {
    throw new Error('El modelo ya no se puede editar');
  }
}

export const excludeBatchItemGalleryImage = async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ success: false, message: 'id inválido' });
    const item = await prisma.batchImportItem.findUnique({ where: { id } });
    if (!item) return res.status(404).json({ success: false, message: 'Item no encontrado' });
    if (!['DRAFT', 'FAILED', 'PENDING'].includes(item.status)) {
      return res.status(409).json({ success: false, message: 'El modelo ya no se puede editar' });
    }
    const review = await excludeBatchGalleryImage(item, req.body?.path, () => assertBatchPhotoEditable(id));
    return res.json({ success: true, review });
  } catch (error) {
    return res.status(400).json({ success: false, message: error.message });
  }
};

export const decideBatchItemQr = async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ success: false, message: 'id inválido' });
    const item = await prisma.batchImportItem.findUnique({ where: { id } });
    if (!item) return res.status(404).json({ success: false, message: 'Item no encontrado' });
    if (!['DRAFT', 'FAILED', 'PENDING'].includes(item.status)) {
      return res.status(409).json({ success: false, message: 'El item no está disponible para revisión' });
    }
    const review = req.body?.action === 'cover'
      ? await selectBatchCover(item, req.body.path, () => assertBatchPhotoEditable(id))
      : await decideBatchQrFinding(item, req.body, () => assertBatchPhotoEditable(id));
    return res.json({ success: true, review });
  } catch (error) {
    return res.status(400).json({ success: false, message: error.message });
  }
};

export const approveBatchItemQrHandle = (req, res) => {
  const handle = normalizeBatchQrHandle(req.body?.handle);
  if (!handle) {
    return res.status(400).json({ success: false, message: 'Nombre de Telegram inválido' });
  }
  return approveBatchItemQrFindings(req, res, (items, assertEditable) => approveBatchQrHandle(items, handle, assertEditable));
};

export const approveBatchItemQrPending = (req, res) =>
  approveBatchItemQrFindings(req, res, approveAllPendingBatchQrFindings);

async function approveBatchItemQrFindings(req, res, approve) {
  const { itemIds } = req.body || {};
  if (!Array.isArray(itemIds) || !itemIds.length ||
      itemIds.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
    return res.status(400).json({ success: false, message: 'Modelos inválidos' });
  }

  try {
    const ids = [...new Set(itemIds)];
    const items = await prisma.batchImportItem.findMany({
      where: { id: { in: ids }, status: { in: PHOTO_EDITABLE_STATUSES } },
      select: { id: true, images: true },
    });
    const result = await approve(items, assertBatchPhotoEditable);
    const editableIds = new Set(items.map((item) => item.id));
    const skipped = [...result.skipped, ...ids.filter((id) => !editableIds.has(id))];
    return res.json({ success: true, ...result, skipped });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export const rescanBatchItemPhotos = async (req, res) => {
  try {
    const { itemIds } = req.body || {};
    if (!Array.isArray(itemIds) || itemIds.length === 0 ||
        itemIds.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
      return res.status(400).json({ success: false, message: 'itemIds inválido' });
    }
    const items = await prisma.batchImportItem.findMany({
      where: { id: { in: [...new Set(itemIds)] }, status: { in: PHOTO_EDITABLE_STATUSES } },
      select: { id: true, images: true },
      orderBy: { id: 'asc' },
    });
    const result = await rescanBatchPhotos(items, assertBatchPhotoEditable);
    return res.status(202).json({ success: true, ...result });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const retryBatchItemQr = async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ success: false, message: 'id inválido' });
    const item = await prisma.batchImportItem.findUnique({ where: { id } });
    if (!item) return res.status(404).json({ success: false, message: 'Item no encontrado' });
    if (!['DRAFT', 'FAILED', 'PENDING'].includes(item.status)) {
      return res.status(409).json({ success: false, message: 'El item no está disponible para revisión' });
    }
    return res.json({
      success: true,
      review: await retryBatchQrReview(item, { force: req.body?.force === true, assertEditable: () => assertBatchPhotoEditable(id) }),
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ══════════════════════════════════════════════════════════════════════════════
// GENERACIÓN DE METADATOS CON IA (ASÍNCRONO / NON-BLOCKING)
// ══════════════════════════════════════════════════════════════════════════════

let aiMetadataStatus = {
  running: false,
  total: 0,
  processed: 0,
  currentItemTitle: '',
  errors: 0,
  startedAt: null,
  finishedAt: null,
  message: 'Sin proceso de metadatos IA en ejecución.',
};

export const getAiMetadataStatus = async (_req, res) => {
  return res.json({ success: true, status: aiMetadataStatus });
};

// POST /api/batch-imports/retry-ai  y  POST /api/batch-imports/ai-metadata
export const retryBatchAiFailedItems = async (req, res) => {
  try {
    const rawIds = Array.isArray(req?.body?.itemIds) ? req.body.itemIds : [];
    const requestedIds = Array.from(new Set(rawIds.map(Number).filter((n) => Number.isFinite(n) && n > 0)));
    if (!requestedIds.length) {
      return res.status(400).json({ success: false, message: 'itemIds requerido' });
    }

    if (aiMetadataStatus.running) {
      return res.json({
        success: true,
        message: 'La generación de metadatos IA ya está en ejecución.',
        status: aiMetadataStatus,
      });
    }

    const items = await prisma.batchImportItem.findMany({
      where: { id: { in: requestedIds } },
      include: { batch: { select: { folderName: true } } },
      orderBy: { createdAt: 'asc' },
    });

    const targets = items.filter((item) => ['DRAFT', 'FAILED', 'PENDING'].includes(String(item?.status || '').toUpperCase()));
    if (!targets.length) {
      return res.json({
        success: true,
        message: 'No hay items elegibles para generación de metadatos IA.',
        requestedCount: requestedIds.length,
        targetCount: 0,
      });
    }

    aiMetadataStatus = {
      running: true,
      total: targets.length,
      processed: 0,
      currentItemTitle: '',
      errors: 0,
      startedAt: Date.now(),
      finishedAt: null,
      message: `Iniciando metadatos IA para ${targets.length} ítems...`,
    };

    // Responder de inmediato para evitar que Nginx corte la conexión con 504 Time-out
    res.json({
      success: true,
      message: `Generación de metadatos IA iniciada en segundo plano para ${targets.length} ítems.`,
      targetCount: targets.length,
      status: aiMetadataStatus,
    });

    // Ejecutar en segundo plano
    (async () => {
      try {
        console.info(`[BATCH][AI] Iniciando metadatos IA para ${targets.length} ítems en segundo plano...`);
        const aiScannedItems = targets.map(buildAiScanItemFromBatchItem);
        const [categoriesCatalog, tagsCatalog] = await Promise.all([
          prisma.category.findMany({
            orderBy: { name: 'asc' },
            select: { id: true, name: true, slug: true, nameEn: true, slugEn: true },
          }),
          prisma.tag.findMany({
            orderBy: { name: 'asc' },
            select: { id: true, name: true, slug: true, nameEn: true, slugEn: true },
          }),
        ]);

        const aiPayload = buildBatchScanRequestData(req, {
          foldersCount: 0,
          newlyQueuedCount: 0,
          scannedItems: aiScannedItems,
        }, {
          categories: categoriesCatalog,
          tags: tagsCatalog,
        });

        aiPayload.onProgress = ({ done, total, item }) => {
          aiMetadataStatus.processed = done;
          aiMetadataStatus.total = total;
          if (item) {
            aiMetadataStatus.currentItemTitle = item.sourceTitle || item.assetName || '';
          }
        };

        const aiResultRaw = await callGoogleBatchScan(aiPayload);
        const { suggestions, stats } = unpackAiScanResult(aiResultRaw);
        await applyAiSuggestionsToBatchItems(suggestions, { source: 'manual-retry-ai' });

        aiMetadataStatus.running = false;
        aiMetadataStatus.finishedAt = Date.now();
        aiMetadataStatus.message = `Metadatos IA completados sobre ${targets.length} ítems.`;
        console.info(`[BATCH][AI] Metadatos IA completados exitosamente sobre ${targets.length} ítems.`);

        // Encadenamiento automático: disparar pre-cálculo de similares
        console.info('[BATCH][AI] Iniciando automáticamente pre-cálculo de similares tras completar metadatos...');
        // Solo los ítems que acaba de procesar la IA, no toda la tanda pendiente.
        await runPrecalculateSimilarsInternal({ itemIds: targets.map((t) => t.id) }).catch((simErr) => {
          console.error('[BATCH][AI] Error iniciando pre-cálculo automático:', simErr?.message || simErr);
        });
      } catch (err) {
        console.error('[BATCH][AI] Error en proceso de metadatos IA:', err);
        aiMetadataStatus.running = false;
        aiMetadataStatus.finishedAt = Date.now();
        aiMetadataStatus.message = `Error en metadatos IA: ${err.message}`;
      }
    })().catch((bgErr) => {
      console.error('[BATCH][AI] Error no capturado en background de metadatos:', bgErr);
      aiMetadataStatus.running = false;
      aiMetadataStatus.finishedAt = Date.now();
    });
  } catch (error) {
    console.error('[BATCH][AI] Error al iniciar metadatos:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

// PATCH /api/batch-imports/items/:id  — Actualizar campos de un item
export const updateBatchItem = async (req, res) => {
  try {
    const { id } = req.params;
    const itemId = Number(id);
    if (!Number.isFinite(itemId) || itemId <= 0) {
      return res.status(400).json({ success: false, message: 'id invalido' });
    }

    const { targetAccount, title, titleEn, description, descriptionEn, tags, categories, similarityApproved } = req.body;

    const current = await prisma.batchImportItem.findUnique({
      where: { id: itemId },
      select: { id: true, status: true, title: true, titleEn: true, folderName: true },
    });

    if (!current) {
      return res.status(404).json({ success: false, message: 'Item no encontrado' });
    }

    const data = {};
    if (targetAccount !== undefined) data.targetAccount = Number(targetAccount) || null;

    const hasIncomingTitle = title !== undefined || titleEn !== undefined;
    if (hasIncomingTitle) {
      const statusNow = String(current.status || '').toUpperCase();
      const shouldEnsureUnique = ['DRAFT', 'FAILED', 'PENDING', 'QUEUED'].includes(statusNow);
      const requestedBase = String(
        title !== undefined
          ? title
          : (titleEn !== undefined ? titleEn : (current.title || current.folderName || 'Asset'))
      ).trim();

      if (shouldEnsureUnique) {
        const reservedKeys = await buildReservedBatchTitleSet([itemId]);
        const uniqueEs = await ensureUniqueBatchTitle(requestedBase, reservedKeys);
        const pair = normalizeBilingualTitlePair(uniqueEs, String(titleEn ?? current.titleEn ?? uniqueEs).trim(), uniqueEs);
        data.title = pair.es;
        data.titleEn = pair.en;
      } else {
        if (title !== undefined) data.title = title;
        if (titleEn !== undefined) data.titleEn = titleEn;
      }
    }

    if (description !== undefined) data.description = String(description || '').trim() || null;
    if (descriptionEn !== undefined) data.descriptionEn = String(descriptionEn || '').trim() || null;
    if (tags !== undefined) data.tags = normalizeBatchTags(tags, 3);
    if (categories !== undefined) data.categories = categories;
    if (similarityApproved !== undefined) data.similarityApproved = !!similarityApproved;

    const updated = await prisma.batchImportItem.update({
      where: { id: itemId },
      data
    });

    return res.json({ success: true, item: updated });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

let batchQueueMutation = Promise.resolve();
let batchStopVersion = 0;

function withBatchQueueMutation(mutate) {
  const result = batchQueueMutation.then(mutate);
  batchQueueMutation = result.catch(() => {});
  return result;
}

function removeCodexReviews(ids) {
  changeReviews(data => {
    for (const id of ids) delete data.items[id];
    cleanupReviews(data, new Set(Object.keys(data.items).map(Number)));
  });
}

export const decideCodexReview = (req, res) => withBatchQueueMutation(async () => {
  const id = Number(req.params.id);
  const { action, version } = req.body || {};
  if (!Number.isSafeInteger(id) || id <= 0 || !version || !['review', 'keep', 'discard'].includes(action)) {
    return res.status(400).json({ success:false, message:'Decisión inválida' });
  }
  try {
    const item = await prisma.batchImportItem.findUnique({ where:{ id }, select:{ status:true } });
    if (item?.status !== 'DRAFT') return res.status(409).json({ success:false, message:'El borrador ya no está disponible.' });
    const codex = changeReviews(data => recordDecision(data, id, action, version));
    await afterMove(batchTransition(prisma, [id], action === 'discard' ? 'DISCARDED' : 'DRAFT'));
    return res.json({ success:true, codex });
  } catch (error) {
    return res.status(409).json({ success:false, message:error.message });
  }
});

// POST /api/batch-imports/confirm  — Confirmar items para Worker
export const confirmBatchItems = (req, res) => {
  const stopVersion = batchStopVersion;
  const assertStillConfirming = () => {
    if (stopVersion !== batchStopVersion || res.destroyed) {
      throw Object.assign(new Error('La confirmación del lote fue cancelada.'), { code: 'BATCH_CONFIRM_CANCELLED' });
    }
  };
  return withBatchQueueMutation(async () => {
    try {
      assertStillConfirming();
      const { itemIds } = req.body || {};
      const normalizedIds = Array.isArray(itemIds)
        ? [...new Set(itemIds.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))]
        : [];
      if (!normalizedIds.length) {
        return res.status(400).json({ success: false, message: 'itemIds inválido' });
      }

      const items = await prisma.batchImportItem.findMany({
        where: { id: { in: normalizedIds }, status: { in: PHOTO_EDITABLE_STATUSES } },
        orderBy: { createdAt: 'asc' },
      });
      const candidates = items.filter((item) => item.targetAccount);
      const reviews = readReviews();
      if (candidates.some(item => blockedByCodex(reviews.items[item.id]))) {
        return res.status(409).json({ success:false, message:'Hay dudosos o descartados de Codex. Actualiza el lote antes de subir.' });
      }
      const blocked = await getBlockedBatchQrReviews(candidates);
      if (blocked.length) {
        return res.json({ success: true, confirmed: 0, confirmedIds: [], renamed: [], rejectedOverLimit: [], rejectedQrReview: blocked });
      }

      const targetAccountIds = [...new Set(candidates.map((item) => Number(item.targetAccount)))];
      const accountRows = targetAccountIds.length
        ? await prisma.megaAccount.findMany({
            where: { id: { in: targetAccountIds } },
            select: {
              id: true, alias: true, storageUsedMB: true, storageTotalMB: true,
              backups: { select: { backupAccount: { select: { id: true, alias: true, status: true, storageUsedMB: true, storageTotalMB: true } } } },
            },
          })
        : [];
      const accountById = new Map(accountRows.map((a) => [Number(a.id), a]));
      const plannedExtraByAccount = new Map();
      const involvedAccounts = (acc) => [acc, ...(acc.backups || []).map((b) => b.backupAccount).filter(isActiveBatchBackup)];
      const alreadyQueued = targetAccountIds.length
        ? await prisma.batchImportItem.groupBy({
            by: ['targetAccount'],
            where: { status: { in: ['QUEUED', 'PROCESSING'] }, targetAccount: { in: targetAccountIds } },
            _sum: { pesoMB: true },
          })
        : [];
      for (const row of alreadyQueued) {
        const acc = accountById.get(Number(row.targetAccount));
        const mb = Number(row._sum?.pesoMB || 0);
        if (!acc || !(mb > 0)) continue;
        for (const a of involvedAccounts(acc)) {
          plannedExtraByAccount.set(Number(a.id), Number(plannedExtraByAccount.get(Number(a.id)) || 0) + mb);
        }
      }

      const reservedKeys = candidates.length ? await buildReservedBatchTitleSet(candidates.map(({ id }) => id)) : new Set();
      const plan = [];
      const rejectedOverLimit = [];
      for (const item of candidates) {
        assertStillConfirming();
        const accountId = Number(item.targetAccount);
        const acc = accountById.get(accountId);
        if (!acc) continue;

        const incomingMb = Number(item.pesoMB || 0);
        const involved = involvedAccounts(acc);
        const blocker = involved.find((a) => incomingMb > batchAccountFreeMb(a, plannedExtraByAccount.get(Number(a.id)) || 0));
        if (blocker) {
          const usedMb = Number(blocker.storageUsedMB || 0);
          const plannedMb = Number(plannedExtraByAccount.get(Number(blocker.id)) || 0);
          rejectedOverLimit.push({
            itemId: item.id,
            accountId,
            accountAlias: acc.alias,
            blockedByAlias: blocker.alias,
            usedMb,
            incomingMb,
            projectedMb: usedMb + plannedMb + incomingMb,
            limitMb: batchAccountLimitMb(blocker.storageTotalMB),
          });
          continue;
        }

        const desired = String(item.title || item.titleEn || item.folderName || `Asset ${item.id}`).trim();
        const uniqueTitle = await ensureUniqueBatchTitle(desired, reservedKeys);
        plan.push({ item, desired, uniqueTitle });
        for (const a of involved) {
          plannedExtraByAccount.set(Number(a.id), Number(plannedExtraByAccount.get(Number(a.id)) || 0) + incomingMb);
        }
      }

      const rejectedQrReview = await requireBatchQrReviewsForQueue(plan.map(({ item }) => item), async () => {
        assertStillConfirming();
        if (!plan.length) return;

        await prisma.$transaction(plan.map(({ item, uniqueTitle }) => prisma.batchImportItem.update({
          where: {
            id: item.id,
            status: { in: PHOTO_EDITABLE_STATUSES },
            targetAccount: item.targetAccount,
            updatedAt: item.updatedAt,
          },
          data: {
            title: uniqueTitle,
            status: 'QUEUED',
            error: null,
            mainStatus: 'PENDING',
            backupStatus: 'PENDING',
            mainProgress: 0,
          },
          select: { id: true },
        })));
      });
      const queued = rejectedQrReview.length ? [] : plan;
      const confirmed = queued.length;
      const confirmedIds = queued.map(({ item }) => item.id);
      const renamed = queued
        .filter(({ desired, uniqueTitle }) => uniqueTitle !== desired)
        .map(({ item, desired, uniqueTitle }) => ({ id: item.id, from: desired, to: uniqueTitle }));
      const message = rejectedOverLimit.length
        ? `Confirmados ${confirmed}. Rechazados por falta de espacio (tope 95 % en main o backup): ${rejectedOverLimit.length}`
        : undefined;

      return res.json({ success: true, confirmed, confirmedIds, renamed, rejectedOverLimit, rejectedQrReview, message });
    } catch (error) {
      if (error.code === 'BATCH_CONFIRM_CANCELLED') {
        return res.status(409).json({ success: false, message: error.message });
      }
      if (error.code === 'P2025') {
        return res.status(409).json({ success: false, message: 'El lote cambió durante la confirmación. Revisa el estado actualizado e inténtalo de nuevo.' });
      }
      console.error('[BATCH CONFIRM] Error al confirmar el lote:', error);
      return res.status(500).json({ success: false, message: 'No se pudo confirmar el lote.', error: error.message });
    }
  });
};

// POST /api/batch-imports/stop-and-draft
// - Intenta detener uploads activos
// - Devuelve toda la cola no-DRAFT a DRAFT
// - Si MAIN ya fue subido, marca backup en ERROR para identificar/reintentar
export const stopAndResetBatchToDraft = (_req, res) => {
  batchStopVersion += 1;
  return withBatchQueueMutation(async () => {
    try {
      const items = await prisma.batchImportItem.findMany({
        where: {
          status: { not: 'DRAFT' },
        },
        select: {
          id: true,
          status: true,
          mainStatus: true,
          backupStatus: true,
          createdAssetId: true,
        },
        orderBy: { createdAt: 'asc' },
      });

      if (!items.length) {
        return res.json({
          success: true,
          resetCount: 0,
          stopSignals: 0,
          mainUploadedMarked: 0,
          message: 'No hay items para reiniciar.',
        });
      }

      let resetCount = 0;
      let stopSignals = 0;
      let mainUploadedMarked = 0;

      for (const item of items) {
        const status = String(item?.status || '').toUpperCase();
        const mainStatus = String(item?.mainStatus || '').toUpperCase();
        const backupStatus = String(item?.backupStatus || '').toUpperCase();
        const hasCreatedAsset = Number(item?.createdAssetId || 0) > 0;

        const isInFlight =
          status === 'PROCESSING' ||
          mainStatus === 'UPLOADING' ||
          backupStatus === 'UPLOADING';

        if (isInFlight) {
          const stopResult = requestBatchStop(item.id, 'stop-and-draft');
          if (stopResult?.ok) stopSignals += 1;
        }

        const mainAlreadyUploaded = hasCreatedAsset || mainStatus === 'OK' || status === 'COMPLETED';

        const nextData = mainAlreadyUploaded
          ? {
              status: 'DRAFT',
              mainStatus: 'OK',
              backupStatus: 'ERROR',
              error: 'Main ya subido. Backup marcado en error para identificar y reintentar.',
            }
          : {
              status: 'DRAFT',
              mainStatus: 'PENDING',
              backupStatus: 'PENDING',
              mainProgress: 0,
              createdAssetId: null,
              error: null,
            };

        await prisma.batchImportItem.update({
          where: { id: item.id },
          data: nextData,
        });

        resetCount += 1;
        if (mainAlreadyUploaded) mainUploadedMarked += 1;
      }

      return res.json({
        success: true,
        resetCount,
        stopSignals,
        mainUploadedMarked,
        message: `Batch reiniciado: ${resetCount} item(s) en borrador.${mainUploadedMarked > 0 ? ` ${mainUploadedMarked} con main subido quedaron marcados con error en backup.` : ''}`,
      });
    } catch (error) {
      return res.status(500).json({ success: false, error: error.message });
    }
  });
};

// DELETE /api/batch-imports/items/:id  — Borrar item + carpeta del disco
export const deleteBatchItem = async (req, res) => {
  try {
    const { id } = req.params;
    const item = await prisma.batchImportItem.findUnique({
      where: { id: Number(id) },
      include: { batch: true }
    });

    if (!item) return res.status(404).json({ success: false, message: 'Item no encontrado' });

    // Borrar carpeta del disco (buscar en ambas fuentes: SCP y Telegram Organizer)
    const candidates = [
      path.join(BATCH_DIR, item.batch.folderName, item.folderName),
      path.join(TELEGRAM_DIR, item.batch.folderName, item.folderName),
    ];
    for (const folderPath of candidates) {
      try {
        if (fs.existsSync(folderPath)) {
          fs.rmSync(folderPath, { recursive: true, force: true });
          await clearBatchPackage(folderPath);
          console.log(`[BATCH DELETE] Carpeta borrada: ${folderPath}`);
          break;
        }
      } catch (e) {
        console.warn(`[BATCH DELETE] Warn al borrar carpeta: ${e.message}`);
      }
    }

    await deleteLocalArchiveForItem(item);

    // Borrar de BD
    await prisma.batchImportItem.delete({ where: { id: Number(id) } });
    await afterMove(batchTransition(prisma, [Number(id)], 'DISCARDED'));
    removeCodexReviews([Number(id)]);

    // Actualizar totalItems del batch padre
    const remaining = await prisma.batchImportItem.count({ where: { batchId: item.batchId } });
    await prisma.batchImport.update({
      where: { id: item.batchId },
      data: { totalItems: remaining }
    });

    return res.json({ success: true, message: 'Item eliminado y carpeta borrada' });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

// DELETE /api/batch-imports/purge-all
export const purgeAll = async (req, res) => {
  try {
    // 1. Borrar todos los items y batches de la BD
    const deletedItems = await prisma.batchImportItem.deleteMany({});
    await afterMove(prisma.telegramFileHistory.updateMany({
      where: { status: 'DRAFT', assetId: null },
      data: { status: 'DISCARDED' },
    }));
    const deletedBatches = await prisma.batchImport.deleteMany({});
    changeReviews(data => cleanupReviews(data, new Set()));

    // 2. Vaciar las carpetas solicitadas del disco
    const UPLOADS_DIR = path.resolve('uploads');
    const foldersToClear = ['batch_imports', 'tmp', 'sync-cache', 'batch_staging', 'batch_previews', 'archives'];
    await fs.promises.rm(path.resolve('tmp', 'batch-packages'), { recursive: true, force: true });

    for (const folderName of foldersToClear) {
      const folderPath = path.join(UPLOADS_DIR, folderName);
      if (fs.existsSync(folderPath)) {
        const entries = fs.readdirSync(folderPath, { withFileTypes: true });
        for (const entry of entries) {
          const fullPath = path.join(folderPath, entry.name);
          try {
            fs.rmSync(fullPath, { recursive: true, force: true });
          } catch (e) {
            console.warn(`[BATCH PURGE] No se pudo borrar ${fullPath}: ${e.message}`);
          }
        }
      }
    }

    console.log(`[BATCH PURGE] Eliminados ${deletedItems.count} items, ${deletedBatches.count} batches, limpieza profunda de uploads completada.`);
    return res.json({ success: true, message: `Eliminados ${deletedItems.count} items, ${deletedBatches.count} batches y todas las carpetas temporales/staging vaciadas.` });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

// DELETE /api/batch-imports/completed
export const purgeCompleted = async (req, res) => {
  try {
    const completedItems = await prisma.batchImportItem.findMany({
      where: { status: 'COMPLETED' },
      select: { id: true, batchId: true, folderName: true, createdAssetId: true, batch: { select: { folderName: true } } },
    });

    if (!completedItems.length) {
      return res.json({ success: true, deletedCount: 0, message: 'No hay items completados para eliminar.' });
    }

    // Delete physical folders from disk
    let foldersDeleted = 0;
    for (const item of completedItems) {
      const batchFolder = String(item?.batch?.folderName || '').trim();
      const itemFolder = String(item?.folderName || '').trim();
      if (!batchFolder) continue;

      const candidates = [
        path.join(BATCH_DIR, batchFolder, itemFolder),
        path.join(TELEGRAM_DIR, batchFolder, itemFolder),
      ];
      for (const folderPath of candidates) {
        try {
          if (fs.existsSync(folderPath)) {
            fs.rmSync(folderPath, { recursive: true, force: true });
            await clearBatchPackage(folderPath);
            foldersDeleted++;
            console.log(`[BATCH PURGE] Carpeta borrada: ${folderPath}`);
          }
        } catch (fsErr) {
          console.warn(`[BATCH PURGE] Error borrando carpeta ${folderPath}:`, fsErr.message);
        }
      }
    }

    for (const item of completedItems) await deleteLocalArchiveForItem(item);

    const touchedBatchIds = Array.from(new Set(completedItems.map((i) => Number(i.batchId)).filter((n) => Number.isFinite(n) && n > 0)));

    await prisma.batchImportItem.deleteMany({
      where: { id: { in: completedItems.map((i) => i.id) } },
    });
    removeCodexReviews(completedItems.map(item => item.id));

    for (const batchId of touchedBatchIds) {
      const remaining = await prisma.batchImportItem.count({ where: { batchId } });
      if (remaining <= 0) {
        // Also delete the batch folder itself if empty
        const batch = await prisma.batchImport.findUnique({ where: { id: batchId }, select: { folderName: true } });
        if (batch?.folderName) {
          for (const baseDir of [BATCH_DIR, TELEGRAM_DIR]) {
            const batchPath = path.join(baseDir, batch.folderName);
            try {
              if (fs.existsSync(batchPath)) {
                const remaining = fs.readdirSync(batchPath);
                if (remaining.length === 0) {
                  fs.rmSync(batchPath, { recursive: true, force: true });
                  console.log(`[BATCH PURGE] Carpeta batch vacía borrada: ${batchPath}`);
                }
              }
            } catch {}
          }
        }
        await prisma.batchImport.delete({ where: { id: batchId } }).catch(() => {});
      } else {
        await prisma.batchImport.update({ where: { id: batchId }, data: { totalItems: remaining } }).catch(() => {});
      }
    }

    console.log(`[BATCH PURGE COMPLETED] Eliminados ${completedItems.length} items, ${foldersDeleted} carpetas.`);
    return res.json({
      success: true,
      deletedCount: completedItems.length,
      foldersDeleted,
      message: `Eliminados ${completedItems.length} items y ${foldersDeleted} carpetas.`,
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

// POST /api/batch-imports/items/:id/retry-proxy
export const retryBatchItemWithAnotherProxy = async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) {
      return res.status(400).json({ success: false, message: 'id inválido' });
    }

    const item = await prisma.batchImportItem.findUnique({ where: { id } });
    if (!item) return res.status(404).json({ success: false, message: 'Item no encontrado' });

    const isUploading = String(item.mainStatus || '').toUpperCase() === 'UPLOADING' || String(item.backupStatus || '').toUpperCase() === 'UPLOADING';
    if (!isUploading || String(item.status || '').toUpperCase() !== 'PROCESSING') {
      return res.status(409).json({
        success: false,
        message: 'El item no está subiendo en este momento',
      });
    }

    const result = requestBatchProxySwitch(id, 'manual-ui');

    await prisma.batchImportItem.update({
      where: { id },
      data: {
        error: 'Solicitud manual: cancelar subida actual y reintentar con otro proxy...',
      },
    });

    return res.json({ success: true, result });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

// PATCH /api/batch-imports/items-bulk - Actualización masiva de items (ej. distribución de cuentas)
export const updateBatchItemsBulk = async (req, res) => {
  try {
    const { items } = req.body; // Array de objetos con campos a actualizar
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, message: 'items es requerido y debe ser un array' });
    }

    // Mapear cada elemento a una promesa de actualización de Prisma
    const updates = items.map(item => {
      const itemId = Number(item.id);
      
      const data = {};
      if (item.targetAccount !== undefined) {
        data.targetAccount = Number(item.targetAccount) || null;
      }
      if (item.title !== undefined) {
        data.title = item.title;
      }
      if (item.titleEn !== undefined) {
        data.titleEn = item.titleEn;
      }
      if (item.description !== undefined) {
        data.description = item.description !== null ? String(item.description || '').trim() || null : null;
      }
      if (item.descriptionEn !== undefined) {
        data.descriptionEn = item.descriptionEn !== null ? String(item.descriptionEn || '').trim() || null : null;
      }
      if (item.tags !== undefined) {
        data.tags = Array.isArray(item.tags) ? normalizeBatchTags(item.tags, 3) : item.tags;
      }
      if (item.categories !== undefined) {
        data.categories = item.categories;
      }
      
      return prisma.batchImportItem.update({
        where: { id: itemId },
        data
      });
    });

    // Ejecutar todas las actualizaciones dentro de una sola transacción de BD
    await prisma.$transaction(updates);

    return res.json({ success: true, message: `${items.length} items actualizados de forma exitosa` });
  } catch (error) {
    console.error('[BATCH-IMPORT-BULK] Error updating items:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

// ══════════════════════════════════════════════════════════════════════════════
// PRE-CÁLCULO DE SIMILARES EN SEGUNDO PLANO (MODALIDAD SEVERA / RATE-LIMIT SAFE)
// ══════════════════════════════════════════════════════════════════════════════

let precalculateSimilarsState = {
  running: false,
  total: 0,
  processed: 0,
  currentItemId: null,
  currentTitle: '',
  errors: 0,
  stopped: false,
  startedAt: null,
  finishedAt: null,
};

// itemIds opcional: limita el pre-cálculo a esos ítems; sin él, procesa toda la tanda pendiente.
export const runPrecalculateSimilarsInternal = async ({ itemIds } = {}) => {
  try {
    if (precalculateSimilarsState.running) {
      console.info('[PRECALCULATE SIMILARS] Ya está en ejecución, omitiendo nuevo disparo.');
      return {
        success: true,
        message: 'El pre-cálculo ya está en ejecución.',
        status: precalculateSimilarsState,
      };
    }

  // Buscar ítems en borrador o encolados que aún no tengan similares calculados
  const pendingItems = await prisma.batchImportItem.findMany({
    where: {
      status: { in: ['DRAFT', 'QUEUED', 'PENDING'] },
      similarResults: { equals: Prisma.AnyNull },
      ...(Array.isArray(itemIds) ? { id: { in: itemIds } } : {}),
    },
    select: {
      id: true,
      title: true,
      folderName: true,
      images: true,
    },
    orderBy: { id: 'asc' },
  });

  if (!pendingItems.length) {
    return {
      success: true,
      message: 'No hay ítems pendientes de pre-calcular similares.',
      total: 0,
      processed: 0,
      status: precalculateSimilarsState,
    };
  }

  // Inicializar estado
  precalculateSimilarsState = {
    running: true,
    total: pendingItems.length,
    processed: 0,
    currentItemId: null,
    currentTitle: '',
    errors: 0,
    stopped: false,
    startedAt: Date.now(),
    finishedAt: null,
  };

  // Ejecutar bucle en segundo plano
  (async () => {
      console.info(`[PRECALCULATE SIMILARS] Iniciando proceso para ${pendingItems.length} ítems en lote...`);

      for (let i = 0; i < pendingItems.length; i++) {
        if (precalculateSimilarsState.stopped) {
          console.info('[PRECALCULATE SIMILARS] Proceso detenido por el usuario.');
          break;
        }

        const item = pendingItems[i];
        precalculateSimilarsState.currentItemId = item.id;
        precalculateSimilarsState.currentTitle = item.title || item.folderName || `Ítem #${item.id}`;

        try {
          // 1. Obtener buffer de imagen principal
          const images = Array.isArray(item.images) ? item.images : [];
          const primaryImage = images.length > 0 ? images[0] : null;
          let imageBuffer = null;
          let mimeType = 'image/jpeg';

          if (primaryImage) {
            const relativePath = String(primaryImage).replace(/^(\/|\\)+/, '').replace(/^uploads(\/|\\)/i, '');
            const absolutePath = path.resolve(UPLOADS_DIR, relativePath);

            if (absolutePath.startsWith(path.resolve(UPLOADS_DIR)) && fs.existsSync(absolutePath)) {
              const rawBuffer = fs.readFileSync(absolutePath);
              // Redimensionar imagen a 640x640 JPEG para ser ultra ligeros en tokens de Gemini y red
              imageBuffer = await sharp(rawBuffer)
                .resize(640, 640, { fit: 'inside', withoutEnlargement: true })
                .jpeg({ quality: 80 })
                .toBuffer();
              mimeType = 'image/jpeg';
            }
          }

          let enrichedSimilars = [];

          if (imageBuffer) {
            const titleContext = String(item.title || item.folderName || '').trim();

            // Reintentos seguros ante 429 con backoff exponencial
            let searchResults = null;
            for (let attempt = 1; attempt <= 3; attempt++) {
              try {
                searchResults = await qdrantMultimodalService.searchByImage(
                  imageBuffer,
                  mimeType,
                  titleContext,
                  6,
                  0.30
                );
                break;
              } catch (searchErr) {
                const is429 = searchErr?.message?.includes('429') ||
                              searchErr?.message?.includes('RESOURCE_EXHAUSTED') ||
                              searchErr?.status === 429;
                if (is429 && attempt < 3) {
                  const waitSec = attempt * 8;
                  console.warn(`[PRECALCULATE SIMILARS] 429 detectado para ítem ${item.id}. Esperando ${waitSec}s antes de reintentar (intento ${attempt}/3)...`);
                  await new Promise((r) => setTimeout(r, waitSec * 1000));
                } else {
                  throw searchErr;
                }
              }
            }

            if (Array.isArray(searchResults) && searchResults.length > 0) {
              const ids = searchResults.map((r) => Number(r.id)).filter((n) => Number.isFinite(n) && n > 0);
              const dbAssets = await prisma.asset.findMany({
                where: { id: { in: ids } },
                include: {
                  categories: { select: { id: true, name: true, nameEn: true, slug: true, slugEn: true } },
                  tags: { select: { id: true, name: true, nameEn: true, slug: true, slugEn: true } },
                },
              });

              const dbMap = new Map(dbAssets.map((a) => [a.id, a]));

              enrichedSimilars = searchResults
                .map((r) => {
                  const db = dbMap.get(Number(r.id));
                  if (!db) return null;
                  return {
                    id: db.id,
                    title: db.title,
                    titleEn: db.titleEn,
                    archiveName: db.archiveName,
                    slug: db.slug,
                    images: Array.isArray(db.images) ? db.images : [],
                    categories: db.categories || [],
                    tags: db.tags || [],
                    tagsEs: (db.tags || []).map((t) => t.name).filter(Boolean),
                    tagsEn: (db.tags || []).map((t) => t.nameEn || t.name).filter(Boolean),
                    _score: r.score,
                  };
                })
                .filter(Boolean);
            }
          }

          // 2. Guardar en base de datos ([] si no hay similares para marcarlo como analizado y único)
          await prisma.batchImportItem.update({
            where: { id: item.id },
            data: { similarResults: enrichedSimilars },
          });

          precalculateSimilarsState.processed++;
          console.info(`[PRECALCULATE SIMILARS] [${i + 1}/${pendingItems.length}] Ítem ${item.id} (${item.title || item.folderName}): ${enrichedSimilars.length} similares.`);
        } catch (itemErr) {
          precalculateSimilarsState.errors++;
          console.error(`[PRECALCULATE SIMILARS] Error en ítem ${item.id}:`, itemErr?.message || itemErr);
        }

        // 3. Pausa de seguridad de 2.5s entre llamadas para mantenerse holgadamente bajo la cuota de RPM
        if (i < pendingItems.length - 1 && !precalculateSimilarsState.stopped) {
          await new Promise((r) => setTimeout(r, 2500));
        }
      }

      precalculateSimilarsState.running = false;
      precalculateSimilarsState.finishedAt = Date.now();
      console.info(`[PRECALCULATE SIMILARS] Proceso finalizado. Total procesados: ${precalculateSimilarsState.processed}/${pendingItems.length}, Errores: ${precalculateSimilarsState.errors}`);
    })().catch((bgErr) => {
      console.error('[PRECALCULATE SIMILARS] Error no capturado en bucle de fondo:', bgErr);
      precalculateSimilarsState.running = false;
      precalculateSimilarsState.finishedAt = Date.now();
    });

    return {
      success: true,
      message: `Pre-cálculo de similares iniciado para ${pendingItems.length} ítems.`,
      total: pendingItems.length,
      status: precalculateSimilarsState,
    };
  } catch (err) {
    console.error('[PRECALCULATE SIMILARS] Error iniciando pre-cálculo:', err);
    throw err;
  }
};

export const precalculateBatchSimilars = async (req, res) => {
  try {
    const result = await runPrecalculateSimilarsInternal();
    return res.json(result);
  } catch (err) {
    console.error('[PRECALCULATE SIMILARS] Error iniciando pre-cálculo:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
};

export const stopPrecalculateBatchSimilars = async (_req, res) => {
  if (precalculateSimilarsState.running) {
    precalculateSimilarsState.stopped = true;
    precalculateSimilarsState.running = false;
    precalculateSimilarsState.finishedAt = Date.now();
    return res.json({ success: true, message: 'Pre-cálculo detenido.', status: precalculateSimilarsState });
  }
  return res.json({ success: true, message: 'No hay pre-cálculo en ejecución.', status: precalculateSimilarsState });
};

export const getPrecalculateSimilarsStatus = async (_req, res) => {
  return res.json({ success: true, status: precalculateSimilarsState });
};

