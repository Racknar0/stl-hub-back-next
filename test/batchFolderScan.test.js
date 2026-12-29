import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collectFolderStats, newBatchPhotos } from '../src/services/batchFolderScan.service.js';

test('el segundo escaneo descubre las tres fotos junto al ZIP y el tercero no las duplica', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stlhub-batch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'telegram_downloads_organized', 'Roxy');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'Roxy.zip'), 'zip');
  const item = { status: 'DRAFT', images: collectFolderStats(dir, root).images };
  assert.deepEqual(item.images, []);
  for (const name of ['1.jpg', '2.PNG', '3.webp']) fs.writeFileSync(path.join(dir, name), 'img');
  const stats = collectFolderStats(dir, root);
  assert.equal(stats.totalBytes, 12);
  assert.equal(stats.fileCount, 4);
  item.images = newBatchPhotos(item, stats.images);
  assert.deepEqual(item.images.slice().sort(), ['1.jpg', '2.PNG', '3.webp'].map(n => 'telegram_downloads_organized/Roxy/' + n));
  assert.deepEqual(newBatchPhotos(item, stats.images), []);
});

test('conserva portada, fotos previas y referencias excluidas sin duplicar rutas equivalentes', () => {
  const images = Object.freeze(['/uploads/lote/b.jpg', 'lote/excluida.png', 'lote/anterior.gif']);
  const item = Object.freeze({ images, status: 'FAILED', title: 'Manual' });
  const added = newBatchPhotos(item, ['lote/b.jpg', 'lote/excluida.png', 'lote/c.jpeg', 'lote/c.jpeg']);
  assert.deepEqual(added, ['lote/c.jpeg']);
  assert.deepEqual(newBatchPhotos(item, []), []);
  assert.deepEqual(newBatchPhotos({ status: 'DRAFT', images: null }, ['a.jpg']), ['a.jpg']);
});

test('no altera lotes aprobados, activos ni finalizados', () => {
  for (const status of ['PENDING', 'QUEUED', 'PROCESSING', 'COMPLETED']) {
    assert.deepEqual(newBatchPhotos({ status, images: [] }, ['a.jpg']), []);
  }
});
