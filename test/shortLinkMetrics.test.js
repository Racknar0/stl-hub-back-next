import test from 'node:test';
import assert from 'node:assert/strict';
import { createShortLinkClicksTimeseriesHandler } from '../src/controllers/shortLinkMetrics.controller.js';

const events = [
  ['2026-12-31T04:59:59.999Z', 'facebook'],
  ['2026-12-31T05:00:00.000Z', 'youtube_short'],
  ['2027-01-01T04:59:59.999Z', 'youtube_short'],
  ['2027-01-01T05:00:00.000Z', 'facebook'],
  ['2027-01-02T04:59:59.999Z', 'threads'],
  ['2027-01-02T05:00:00.000Z', 'facebook'],
].map(([time, source]) => ({ createdAt: new Date(time), source }));

async function report(query) {
  let bounds;
  const handler = createShortLinkClicksTimeseriesHandler({
    shortLinkClick: { findMany: async ({ where }) => {
      bounds = where.createdAt;
      return events.filter(row => row.createdAt >= bounds.gte && row.createdAt < bounds.lt);
    } },
  });
  const body = await handler({ query }, { json: value => value });
  return { bounds, body };
}

test('tz=bogota cuenta hasta el último milisegundo local y separa cada medianoche', async () => {
  const { bounds, body } = await report({ from: '2026-12-31', to: '2027-01-01', tz: 'bogota' });
  assert.equal(bounds.gte.toISOString(), '2026-12-31T05:00:00.000Z');
  assert.equal(bounds.lt.toISOString(), '2027-01-02T05:00:00.000Z');
  assert.equal(body.timezone, 'America/Bogota');
  assert.deepEqual(body.series, [
    { date: '2026-12-31', clicks: 2, bySource: { youtube_short: 2 } },
    { date: '2027-01-01', clicks: 2, bySource: { facebook: 1, threads: 1 } },
  ]);
});

test('sin zona explícita se sigue contabilizando en UTC', async () => {
  const { bounds, body } = await report({ from: '2026-12-31', to: '2026-12-31' });
  assert.equal(bounds.gte.toISOString(), '2026-12-31T00:00:00.000Z');
  assert.equal(bounds.lt.toISOString(), '2027-01-01T00:00:00.000Z');
  assert.equal(body.timezone, 'UTC');
  assert.deepEqual(body.series, [{ date: '2026-12-31', clicks: 2, bySource: { facebook: 1, youtube_short: 1 } }]);
});

test('sin fechas incluye 15 días hasta hoy según la zona solicitada', async t => {
  t.mock.method(Date, 'now', () => Date.parse('2027-01-01T03:00:00Z'));
  const local = await report({ tz: 'bogota' });
  const utc = await report({});
  assert.equal(local.body.to, '2026-12-31');
  assert.equal(utc.body.to, '2027-01-01');
  assert.equal(local.body.series.length, 15);
  assert.equal(utc.body.series.length, 15);
  assert.deepEqual(local.body.series[0], { date: '2026-12-17', clicks: 0, bySource: {} });
});
