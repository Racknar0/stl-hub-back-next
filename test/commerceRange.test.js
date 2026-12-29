import test from 'node:test'
import assert from 'node:assert/strict'
import { commerceRange } from '../src/utils/commerceRange.js'

test('Reporte comercial corta a medianoche de Bogotá y usa un período previo de igual duración', () => {
  const now = new Date('2027-01-01T04:59:59Z')
  const month = commerceRange('month', now)
  assert.equal(month.days, 31)
  assert.equal(month.start.toISOString(), '2026-12-01T05:00:00.000Z')
  assert.equal(month.end.toISOString(), '2027-01-01T05:00:00.000Z')
  const week = commerceRange('7', now)
  assert.equal(week.start - week.prevStart, week.end - week.start)
  assert.equal(commerceRange('all', now).start.toISOString(), '2025-09-01T05:00:00.000Z')
  assert.equal(commerceRange('month', month.end).days, 1)
  for (const bad of [null, ['30'], '0', '9999', '__proto__']) assert.equal(commerceRange(bad, now), null)
})
