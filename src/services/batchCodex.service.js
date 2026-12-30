import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { batchPreviewKey } from './batchSourceFolder.js';

const file = path.resolve('data/batch-codex.json');
const states = ['review', 'clear', 'keep', 'discard'];
export const blockedByCodex = review => ['review', 'discard'].includes(review?.state);

export function readReviews(location = file) {
  if (!fs.existsSync(location)) return { items: {}, history: [] };
  const data = JSON.parse(fs.readFileSync(location, 'utf8'));
  if (!data.items || !Array.isArray(data.history) ||
      Object.values(data.items).some(r => !states.includes(r.state))) throw Error('Registro de revisión inválido');
  return data;
}

// Releer antes de cada operación y reemplazar de forma atómica. Sin esperas dentro del bloqueo.
export function changeReviews(change, location = file) {
  fs.mkdirSync(path.dirname(location), { recursive: true });
  const lock = location + '.lock';
  const fd = fs.openSync(lock, 'wx');
  const tmp = location + '.' + randomUUID() + '.tmp';
  try {
    const data = readReviews(location);
    const result = change(data);
    fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(tmp, location);
    return result;
  } finally {
    fs.closeSync(fd);
    fs.rmSync(lock, { force: true });
    fs.rmSync(tmp, { force: true });
  }
}

export function recordDecision(data, id, action, version) {
  const row = data.items[id];
  if (!row || row.version !== version) throw Error('La revisión cambió. Actualiza el lote.');
  if (!['review', 'keep', 'discard'].includes(action)) throw Error('Decisión inválida');
  row.state = action;
  row.version = randomUUID();
  row.decidedAt = new Date().toISOString();
  return row;
}

export function cleanupReviews(data, activeIds) {
  for (const id of Object.keys(data.items)) if (!activeIds.has(Number(id))) delete data.items[id];
  const reports = new Set(Object.values(data.items).map(r => r.report));
  data.history = data.history.filter(h => reports.has(h.report));
}

export function importReviews(data, rows, drafts, assets, report) {
  if (!Array.isArray(rows) || !rows.length || !/^[a-zA-Z0-9_-]{1,80}$/.test(report)) throw Error('Informe inválido');
  const seen = new Set();
  let added = 0;
  for (const { id, state, reason, candidateId, folder, title } of rows) {
    if (!Number.isSafeInteger(id) || id <= 0 || seen.has(id) ||
        !['review','clear','archive'].includes(state) || !reason || !folder) throw Error('Fila inválida ' + id);
    seen.add(id);
    const candidate = assets.get(candidateId);
    const info = { report, reason, folder, candidateId, candidateTitle: candidate?.title,
      candidateMB: Number(candidate?.fileSizeB || candidate?.archiveSizeB || 0) / 1048576 };
    const item = drafts.get(id);
    if (state === 'archive') {
      if (item) throw Error('El descartado aún existe ' + id);
      if (!data.history.some(h => h.id === id)) data.history.push({ ...info, id, title });
      continue;
    }
    const preview = 'batch_previews/' + batchPreviewKey('telegram_downloads_organized/' + folder) + '/';
    if (!item || item.status !== 'DRAFT' || !item.images?.some(f =>
      f.startsWith('batch_previews/') ? f.startsWith(preview) : f.split('/').includes(folder))) {
      throw Error('Borrador o carpeta distintos ' + id);
    }
    if (data.items[id]) continue; // Una reimportación nunca pisa una decisión manual.
    data.items[id] = { ...info, state, version: randomUUID() };
    added++;
  }
  return added;
}
