import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mediaIdentity, knownFiles, isSameMedia, hashFile, registerDownload, aggregateHistory, linkBatch, markSkipped, batchTransition, trackFiles } from '../src/services/telegramFileHistory.service.js';
import { collectHistory, importHistory } from '../src/services/telegramHistoryImport.js';
import { loadPartState, savePartState } from '../src/utils/telegramPartState.js';
import { indexHistoricalFiles } from '../src/services/telegramHistoryIndex.js';
import { downloadToPart } from '../src/services/telegramFileHistory.service.js';

const message = (channelId = '123', id = 77, media = '90071992547409935') => ({
    peerId: { channelId }, id, media: { document: { id: media, size: 3n, attributes: [{ fileName: 'model.zip' }] } },
});
const key = mediaIdentity('@Channel', message());
const history = { ...key, id: 8, jobId: 4, sizeBytes: 3n, originalName: 'model.zip', fileName: 'Channel_77_model.zip', skips: 0, status: 'PUBLISHED' };
const dbFor = methods => ({ telegramFileHistory: methods });

test('el mismo mensaje sobrevive al cambio de nombre de canal, pero no confunde canales o adjuntos editados', async () => {
    const db = dbFor({ findMany: async () => [history] });
    assert.equal((await knownFiles(db, 'newName', [message()])).get(77).id, 8);
    assert.equal((await knownFiles(db, 'Channel', [message('124')])).size, 0);
    assert.equal((await knownFiles(db, 'Channel', [message('123', 78)])).size, 0);
    assert.equal((await knownFiles(db, 'Channel', [message('123', 77, '90071992547409936')])).size, 0);
    assert.equal(isSameMedia({ ...history, sizeBytes: 2n }, key, message()), false);
    assert.equal(isSameMedia({ ...history, sizeBytes: 0n }, key, message()), false);
});

test('un histórico sin ID de adjunto exige mismo canal, nombre, tamaño y que no exista una edición posterior', () => {
    const legacy = { ...history, channelKey: 'name:channel', mediaKey: 'legacy', observedAt: new Date(100000) };
    assert.ok(isSameMedia(legacy, key, message()));
    assert.equal(isSameMedia(legacy, { ...key, channelName: 'unrelated' }, message()), false);
    assert.equal(isSameMedia(legacy, key, { ...message(), editDate: 101 }), false);
    assert.equal(isSameMedia({ ...legacy, originalName: 'other.zip' }, key, message()), false);
    const spaced = message();
    spaced.media.document.attributes[0].fileName = 'my  model.zip';
    assert.ok(isSameMedia({ ...legacy, originalName: 'my model.zip' }, key, spaced));
});

test('una foto pequeña llega completa antes de calcular la huella', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-photo-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const file = path.join(root, 'photo.part');
    const client = { async downloadMedia(msg, { outputFile }) {
        await outputFile.write(Buffer.from('a'));
        await outputFile.write(Buffer.from('bc'));
    } };
    await downloadToPart(client, {}, file);
    assert.equal(fs.readFileSync(file, 'utf8'), 'abc');
});

test('otra ID con el mismo contenido indica copia sin borrar la segunda fuente', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-history-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const file = path.join(root, 'piece');
    fs.writeFileSync(file, 'abc');
    const sha256 = await hashFile(file, 3);
    assert.equal(sha256, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    await assert.rejects(hashFile(file, 4));
    const db = dbFor({ findFirst: async () => history, upsert: async ({ create }) => create });
    const copy = await registerDownload(db, { ...key, messageId: 88, instance: 0, sha256, sizeBytes: 3n });
    assert.equal(copy.duplicateOf, 8);
    assert.equal(copy.status, 'DOWNLOADED');
    const partial = { msgId: 77, sourceKey: 'channel:123/doc:42', fileSizeBytes: 3, partSize: 3, workers: 1, done: [1] };
    savePartState(file, partial);
    assert.deepEqual(loadPartState(file, partial), [1]);
    assert.equal(loadPartState(file, { ...partial, sourceKey: 'channel:123/doc:43' }), null);
});

test('reanudación no infla las omisiones y tres partes cuentan como una publicación', async () => {
    let ids;
    await markSkipped(dbFor({ updateMany: async args => { ids = args.where.id.in; } }),
        [history, { ...history, id: 10, lastSkipJob: 5 }, { ...history, id: 12, jobId: 5 }], 5);
    assert.deepEqual(ids, [8]);
    const stats = aggregateHistory([1, 2, 3].map(id => ({ ...history, id, assetId: 29, skips: 2 })));
    assert.equal(stats.published, 1);
    assert.equal(stats.files, 3);
    assert.equal(stats.skippedBytes, '18');
});

test('papelera, deshacer, organizar, asociar y publicar conservan la fuente y la carpeta exacta', async () => {
    const record = { ...history, status: 'DOWNLOADED' };
    const db = dbFor({
        findMany: async () => [record],
        updateMany: async ({ data }) => Object.assign(record, data),
    });
    await trackFiles(db, [history.fileName], ['DOWNLOADED'], 'TRASH');
    assert.equal(record.status, 'TRASH');
    await trackFiles(db, [history.fileName], ['TRASH'], 'DOWNLOADED');
    await trackFiles(db, [history.fileName], ['DOWNLOADED'], 'ORGANIZED', 'Model');
    await linkBatch(db, 'model', 99);
    assert.equal(record.batchItemId, null);
    await linkBatch(db, 'Model', 44);
    assert.equal(record.batchItemId, 44);
    await batchTransition(db, [44], 'PUBLISHED', 654);
    assert.equal(record.assetId, 654);
    assert.equal(record.messageId, 77);
});

test('importación conserva la publicación frente a una copia en papelera, excluye parciales y vistas extraídas', async () => {
    const file = { tg: 77, name: history.fileName, bytes: 3, type: 'Modelo o parte', dest: 'Aprobado', id: 4, folder: 'Model' };
    const one = { at: '2026-12-25', docs: [{ id: 4, folder: 'Model', assetId: 654 }], files: [file] };
    const two = { at: '2026-12-27', docs: [], files: [
        { ...file, id: undefined, dest: 'Papelera' }, { ...file, type: 'Foto recuperada' }, { ...file, dest: 'Fuera del lote' },
    ] };
    const rows = collectHistory([two, one], 'Channel');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].assetId, 654);
    const db = { batchImportItem: { findMany: async () => [] }, asset: { count: async () => 1 } };
    assert.equal((await importHistory(db, {}, rows, false)).inserted, 0);
    assert.throws(() => collectHistory([one, { ...two, files: [{ ...file, id: undefined, bytes: 5 }] }], 'Channel'));
});

test('indexación local valida bytes y no toma una coincidencia de nombre y tamaño por copia', async t => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-index-')));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, 'telegram_downloads'));
    fs.mkdirSync(path.join(dir, 'telegram_downloads_organized'));
    const file = { ...history, sizeBytes: 3, location: 'telegram_downloads_organized/model.zip' };
    fs.writeFileSync(path.join(dir, file.location), 'abc');
    const target = path.join(dir, 'telegram_downloads', file.fileName);
    const db = dbFor({ findMany: async () => [history], findFirst: async () => null,
        updateMany: async () => {}, createMany: async () => ({ count: 1 }) });
    fs.writeFileSync(target, 'abd');
    assert.equal((await indexHistoricalFiles(db, [file], dir)).copies, 0);
    fs.writeFileSync(target, 'abc');
    assert.equal((await indexHistoricalFiles(db, [file], dir)).copies, 1);
});
