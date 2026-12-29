import assert from 'node:assert/strict';
import test from 'node:test';
import { attemptDateRange } from '../src/controllers/paymentAttempts.controller.js';
import { pinterestAccountDays } from '../src/services/socialMetrics.service.js';

const now = new Date('2027-01-02T02:30:00Z');

test('intentos cubren todos los milisegundos de las fechas de Bogotá incluidas', () => {
  const range = attemptDateRange({ from: '2026-12-30', to: '2027-01-01' }, now);
  assert.equal(range.gte.toISOString(), '2026-12-30T05:00:00.000Z');
  assert.equal(range.lt.toISOString(), '2027-01-02T05:00:00.000Z');
  const yesterday = attemptDateRange({ from: '2026-12-31', to: '2026-12-31' }, now);
  assert.equal(yesterday.lt - yesterday.gte, 86400000);
  assert.equal(+yesterday.lt - 1, Date.parse('2026-12-31T23:59:59.999-05:00'));
  const rolling = attemptDateRange({}, now);
  assert.equal(+rolling.gte, +now - 7 * 86400000);
  assert.equal(+rolling.lt - 1, +now);
});

test('intentos rechaza fechas incorrectas o invertidas', () => {
  assert.equal(attemptDateRange({ from: '2026-02-30' }, now), null);
  assert.equal(attemptDateRange({ from: '2027-01-01', to: '2026-12-31' }, now), null);
  assert.equal(attemptDateRange({ from: ['2026-12-31'] }, now), null);
});

test('Pinterest respeta la fecha colombiana y conserva el criterio de otras consultas en UTC', () => {
  const from = '2026-12-31T00:00:00.000-05:00';
  const to = '2026-12-31T23:59:59.999-05:00';
  assert.deepEqual(pinterestAccountDays(from, to, now), ['2026-12-31', '2026-12-31']);
  assert.deepEqual(pinterestAccountDays(from, '2027-01-01T23:59:59.999-05:00', now), ['2026-12-31', '2027-01-01']);
  assert.deepEqual(pinterestAccountDays(new Date(from).toISOString(), new Date(to).toISOString(), now),
    ['2026-12-31', '2027-01-01']);
});
