import test from 'node:test';
import assert from 'node:assert/strict';
import { canRetryPin, pinCoverSeconds, pinReserve } from '../src/utils/pinterestPublishing.js';

test('Pinterest redondea a segundos enteros sin perder la portada del segundo cero', () => {
  assert.deepEqual([0, 0.25, 0.75, 1, 1.5, 2, -1, NaN, Infinity, undefined].map(pinCoverSeconds),
    [0, 0, 1, 1, 2, 2, 1, 1, 1, 1]);
});

test('solo permite reintentar el rechazo confirmado de un original vencido y aprobado', () => {
  const post = {
    videoPath: 'reels/original-test.mp4', platforms: ['pinterest'], approved: true, status: 'FAILED',
    scheduledAt: new Date(500), trendInfo: { plan: { platform: 'pinterest', frameMs: 750 } },
    errorMessage: 'Pinterest: Error de Pinterest al crear el pin de video: {"code":1,"message":"Invalid request: 0.75 is not of type integer"}',
  };
  assert.equal(canRetryPin(post, 501), true);
  assert.equal(canRetryPin(post, 499), false);
  for (const change of [
    { platforms: ['instagram'] }, { platforms: ['pinterest', 'facebook'] }, { trendInfo: {} },
    { approved: false }, { publishing: true }, { status: 'PENDING' }, { publishedAt: new Date() },
    { results: { pinterest: { id: '123' } } }, { scheduledAt: null }, { videoPath: 'reels/test.mp4' },
    { errorMessage: 'Pinterest: timeout' }, { errorMessage: null },
  ]) assert.equal(canRetryPin({ ...post, ...change }, 501), false);
});

test('reserva con novedades aunque se agoten los clásicos, sin repetir elegidos ni descartados', () => {
  const used = new Set([1, 5]);
  const reserve = pinReserve([1, 2, 3, 3], [4, 5, 2, 6, 7], used);
  assert.deepEqual(reserve.map(c => [c.assetId, c.type]), [
    [4, 'explore'], [2, 'classic'], [3, 'classic'], [6, 'explore'], [7, 'explore'],
  ]);
  assert.deepEqual([...used], [1, 5]);
  const pool = pinReserve(Array.from({ length: 30 }, (_, i) => i + 1), [31, 32], new Set());
  assert.deepEqual(pool.filter(c => c.assetId > 30).map(c => c.assetId), [31, 32]);
});
