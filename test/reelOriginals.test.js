import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { draftData, parseManifest, originalTarget, scheduleOriginal, conflictsWith, assertDestination, isOriginal } from '../src/utils/reelOriginals.js';
import { canGenerate, directTerms, manualChanges, trendDecision } from '../src/utils/reelCopy.js';
import { importOriginal } from '../src/services/reelOriginals.service.js';
import { needsAutoTexts } from '../src/services/reels.service.js';

const base = { textMode: 'auto', title: 'Winged Lion', language: 'en', aiGenerated: true, status: 'PENDING' };
const asset = { title: 'Winged Lion', tags: [{ name: 'Resina' }, { name: 'Pintura de figuras' }] };
const dest = { platform: 'youtube', accountId: 'A', language: 'en', day: '2099-01-02', time: '23:35', title: 'Winged Lion', description: 'See the profile.', hashtags: ['Lion'] };
const plan = { file: 'lion.mp4', assetId: 38715, destinations: [dest] };
const draft = (patch = {}) => ({
  ...draftData({ ...dest, assetId: 38715, ...patch }, 'stamp'), videoPath: 'reels/original-abc-1.mp4', id: 1,
});

test('el nombre de la consulta y las noticias no son etiquetas del vídeo', () => {
  assert.deepEqual(directTerms(asset, { a: ['Resina', 'GTA VI'] }, { news: ['[Winged Lion] World Cup results'] }), []);
  assert.deepEqual(directTerms(asset, {}, { youtube: ['[query] Winged Lion painting tutorial'] }), ['Winged Lion']);
  assert.deepEqual(directTerms(asset, { youtube: ['Pintura de figuras'] }), ['Pintura de figuras']);
});

test('sin coincidencia o con error de consulta conserva la base exacta, en vacío genera texto', async () => {
  const snapshot = { ...base };
  assert.equal((await trendDecision(base, async () => [])).generate, false);
  assert.equal((await trendDecision(base, async () => { throw Error(); })).generate, false);
  assert.equal((await trendDecision(base, async () => ['Winged Lion'])).generate, true);
  assert.equal((await trendDecision({ textMode: 'auto' }, async () => [])).generate, true);
  assert.deepEqual(base, snapshot);
});

test('un cambio de fecha comprueba de nuevo la pertinencia, nunca reescribe manuales o publicados', () => {
  const post = { ...base, scheduledAt: new Date('2027-01-03T12:00:00Z'), autoTextsAt: new Date('2027-01-03T11:00:00Z') };
  assert.equal(needsAutoTexts(post), false);
  assert.equal(needsAutoTexts({ ...post, scheduledAt: new Date('2027-01-04') }), true);
  assert.equal(manualChanges(post, { title: 'Nuevo' }), true);
  for (const patch of [{ textMode: 'manual' }, { aiGenerated: false }, { status: 'PUBLISHED' }, { results: { facebook: { id: 'x' } } }]) {
    assert.equal(canGenerate({ ...base, ...patch }), false);
  }
});

test('rechaza errores de fecha, vacíos, redes inventadas y clips para largos', () => {
  for (const patch of [{ language: 'fr' }, { time: '24:00' }, { accountId: '' }, { day: '2099-02-29' }, { platform: 'unknown' }, { hashtags: ['#x'] }]) {
    assert.throws(() => parseManifest({ ...plan, destinations: [{ ...dest, ...patch }] }, plan.file));
  }
  assert.throws(() => parseManifest({ ...plan, destinations: [] }, plan.file));
  assert.throws(() => parseManifest({ ...plan, file: 'compilacion-10s.mp4' }, 'compilacion-10s.mp4'));
});

test('una cuenta exacta por red, incluso al cambiar el orden o desconectarse', () => {
  for (const platform of ['youtube', 'instagram', 'facebook', 'threads']) {
    const post = draft({ platform });
    const target = originalTarget(post, { id: 'A' });
    assert.equal(target.delayMin, 0);
    assert.equal(target.channelIndex, 0);
    assert.equal(target.key, platform + ':A');
    assert.throws(() => originalTarget(post, { id: 'B' }));
    assert.throws(() => originalTarget(post));
    assert.throws(() => assertDestination({ ...post, platforms: ['facebook', 'youtube'] }));
  }
  assert.throws(() => assertDestination({ ...draft(), youtubeChannels: null }));
  assert.throws(() => assertDestination({ ...draft(), youtubeVariants: { A: { title: 'otra' } } }));
  assert.equal(isOriginal({ videoPath: 'reels/reel_1.mp4' }), false);
});

test('tres originales el mismo día y hora, reprogramación sin desplazar ni aprobar', async () => {
  const rows = [];
  const prisma = {
    $transaction: run => run({ reelPost: {
      findMany: async ({ where }) => rows.filter(p => p.id !== where.id.not && p.scheduledAt >= where.scheduledAt.gte && p.scheduledAt < where.scheduledAt.lt),
      update: async ({ where, data }) => Object.assign(rows.find(p => p.id === where.id), data),
    } }),
  };
  for (const accountId of ['A','B','C']) {
    const post = { ...draft({ accountId }), id: rows.length + 1, approved: true };
    rows.push(post);
    await scheduleOriginal(prisma, post, dest.day);
    assert.equal(post.scheduledAt.toISOString(), '2099-01-03T04:35:00.000Z');
    assert.equal(post.approved, false);
  }
  await assert.rejects(scheduleOriginal(prisma, { ...draft(), id: 4 }, dest.day), /ya tiene/);
  await scheduleOriginal(prisma, rows[1], '2099-01-07');
  assert.equal(rows[0].scheduledAt.toISOString(), '2099-01-03T04:35:00.000Z');
  assert.equal(rows[1].scheduledAt.toISOString(), '2099-01-08T04:35:00.000Z');
  assert.ok(conflictsWith(rows[0], { platforms: ['youtube'], youtubeChannels: null }));
});

test('importación local, reintento parcial y protección de los borradores ya editados', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'reel-original-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const rows = [];
  const prisma = {
    asset: { findUnique: async () => ({ ...asset, id: 38715 }) },
    $transaction: async run => run({ reelPost: {
      findMany: async () => [...rows],
      create: async ({ data }) => { rows.push(data); return data; },
    } }),
  };
  let n = 0;
  const upload = async (manifest, connected = true) => {
    const filename = 'test-' + ++n + '.mp4';
    const file = { filename, path: path.join(dir, filename), originalname: plan.file };
    await writeFile(file.path, 'prueba local sin red');
    return importOriginal({ prisma, file, manifest, assetLink: () => 'local', lookup: async () => connected });
  };
  assert.equal((await upload(plan)).created, 1);
  rows[0].title = 'Texto editado';
  assert.equal((await upload(plan)).created, 0);
  assert.equal((await upload({ ...plan, destinations: [dest, { ...dest, platform: 'threads' }] })).created, 1);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].title, 'Texto editado');
  assert.equal(rows[0].videoPath, rows[1].videoPath);
  assert.equal((await readdir(dir)).length, 1);
  for (const row of rows) {
    assert.equal(row.approved, false);
    assert.equal(row.scheduledAt, null);
    assert.equal(row.textMode, 'manual');
  }
  await assert.rejects(upload({ ...plan, destinations: [{ ...dest, accountId: 'X' }] }), /otro plan/);
  await assert.rejects(upload(plan, false), /desconectada/);
});
