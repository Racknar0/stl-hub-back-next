import test from 'node:test'
import assert from 'node:assert/strict'
import { buildDateRangeUtc5, commerceRange, commerceQueryRange } from '../src/utils/commerceRange.js'
import { createCommerceReport } from '../src/controllers/commerceReports.controller.js'
import {
  getSearchInsights, getTopDownloads, getRecentDownloads, getRecentSearches,
  getSalesMetrics, getSiteVisitsMetrics, getRegistrationMetrics,
  getSiteVisitsTimeseries, getPlanClickTimeseries, getDownloadsTimeseries,
  getRegistrationTimeseries, getTopPages, getTrafficSources,
} from '../src/controllers/metrics.controller.js'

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

test('Hoy se corta al instante de consulta y ayer abarca todo el día anterior de Bogotá', () => {
  const now = new Date('2027-01-01T04:59:59.999Z')
  const today = commerceRange('today', now)
  assert.equal(today.days, 1)
  assert.deepEqual(today.start, new Date('2026-12-31T05:00Z'))
  assert.deepEqual(today.end, new Date('2027-01-01T05:00Z'))
  assert.deepEqual(commerceQueryRange(today).end, now)
  const yesterday = commerceRange('yesterday', now)
  assert.equal(yesterday.days, 1)
  assert.deepEqual(yesterday.start, today.prevStart)
  assert.deepEqual(yesterday.end, today.start)
  assert.deepEqual(commerceQueryRange(yesterday).end, today.start)
  assert.deepEqual(yesterday.now, now)
  const midnight = commerceQueryRange(commerceRange('today', today.end))
  assert.deepEqual(midnight.start, midnight.end)
  assert.deepEqual(midnight.calendarEnd, new Date('2027-01-02T05:00Z'))
})

test('Los días móviles incluyen hoy y comparan con tantos días completos como los elegidos', () => {
  const now = new Date('2027-01-01T18:53Z')
  for (const days of [3, 7, 15, 30, 90, 365]) {
    const range = commerceRange(String(days), now)
    assert.equal(range.days, days)
    assert.equal(range.start - range.prevStart, days * 86400000)
    assert.equal(range.end - range.start, days * 86400000)
    assert.deepEqual(range.end, new Date('2027-01-02T05:00Z'))
  }
  assert.deepEqual(commerceRange('3', now).start, new Date('2026-12-30T05:00Z'))
})

test('Personalizado incluye ambos días, admite año bisiesto y respeta los límites del histórico', () => {
  const now = new Date('2028-03-02T04:59Z')
  const custom = (from, to) => commerceRange('custom', now, { from, to })
  const range = custom('2028-02-28', '2028-03-01')
  assert.equal(range.days, 3)
  assert.deepEqual(range.prevStart, new Date('2028-02-25T05:00Z'))
  assert.deepEqual(range.end, new Date('2028-03-02T05:00Z'))
  assert.deepEqual(commerceQueryRange(range).end, now)
  assert.deepEqual(custom('2028-02-29', '2028-02-29'), commerceRange('yesterday', now))
  assert.deepEqual(custom('2025-09-01', '2028-03-01'), commerceRange('all', now))
  assert.equal(custom('2025-08-31', '2025-09-01'), null)
  assert.equal(custom('2028-02-29', '2028-02-28'), null)
  assert.equal(custom('2028-03-01', '2028-03-02'), null)
  assert.equal(commerceRange('custom', now), null)
  for (const bad of [undefined, null, 20260101, {}, ['2026-01-01'], '', '2026-02-29', '2026-04-31',
    '2026-00-01', '2026-13-01', '2026-2-01', '2026-01-01T00:00Z', ' 2026-01-01']) {
    assert.equal(custom(bad, '2028-03-01'), null)
    assert.equal(custom('2025-09-01', bad), null)
  }
})

test('El controlador separa intervalos simultáneos con igual fin y solo comparte solicitudes idénticas', async () => {
  const now = new Date('2026-10-11T17:30Z')
  const calls = []
  const reports = new Map([['overview', async (_, range) => {
    calls.push(range)
    return range.days
  }]])
  const handler = createCommerceReport({}, { reports, clock: () => now })
  const request = query => handler({ query: { tab: 'overview', ...query } }, {
    set() {}, status(code) { this.code = code; return this }, json(body) { return this.code || body },
  })
  const query = { period: 'custom', from: '2026-10-10', to: '2026-10-11' }
  const results = await Promise.all([request(query), request({ ...query, from: query.to }), request(query)])
  assert.deepEqual(results.map(r => r.data), [2, 1, 2])
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0].end, now)
  assert.deepEqual(calls[0].calendarEnd, new Date('2026-10-12T05:00Z'))
  assert.deepEqual(results[0].range.end, calls[0].calendarEnd)
  assert.equal(await request({ ...query, to: undefined }), 400)
  assert.equal(await request({ ...query, to: '2026-10-12' }), 400)
  assert.equal(await request({ tab: '__proto__' }), 400)
  await request(query)
  assert.equal(calls.length, 3)
  assert.equal((await request({})).period, '30')
})

test('Los widgets rechazan rangos incompletos, imposibles o futuros antes de consultar la base', async () => {
  const widgets = [getSearchInsights, getTopDownloads, getRecentDownloads, getRecentSearches,
    getSalesMetrics, getSiteVisitsMetrics, getRegistrationMetrics]
  for (const handler of widgets) {
    for (const query of [
      { from: '2025-10-01' }, { to: '2025-10-01' }, { from: '', to: '' },
      { from: '2025-09-31', to: '2025-10-01' }, { from: '2025-09-01', to: '9999-01-01' },
      { from: ['2025-09-01'], to: '2025-10-01' },
    ]) {
      const response = await handler({ query }, {
        status(code) { this.code = code; return this },
        json(body) { return { status: this.code, ...body } },
      })
      assert.deepEqual(response, { status: 400, error: 'invalid_range' }, handler.name)
    }
  }
})

test('Las etiquetas de las gráficas no amplían las fechas de consulta al lunes o al día 1', () => {
  const now = new Date('2027-01-01T05:00:01Z')
  for (const [days, expected] of [[1, 'hour'], [2, 'day'], [20, 'day'], [21, 'day'], [30, 'day'], [31, 'day'], [32, 'week'], [100, 'week'], [101, 'month']]) {
    const start = new Date('2026-04-16T05:00:00Z')
    const end = new Date(+start + days * 86400000 - 1)
    const to = new Date(+end - 5 * 3600000).toISOString().slice(0, 10)
    const range = buildDateRangeUtc5('2026-04-16', to, 30, now)
    assert.equal(range.granularity, expected)
    assert.deepEqual(range.fromDate, start)
    assert.deepEqual(range.toDate, end)
  }
  const current = buildDateRangeUtc5('2026-12-31', '2027-01-01', 30, now)
  assert.equal(current.granularity, 'day')
  assert.deepEqual(current.toDate, now)
  assert.deepEqual(current.fromDate, new Date('2026-12-31T05:00Z'))
})

test('Las gráficas rechazan fechas inexistentes, repetidas, invertidas, futuras o fuera de límites', async () => {
  const charts = [getSiteVisitsTimeseries, getPlanClickTimeseries, getDownloadsTimeseries,
    getRegistrationTimeseries, getTopPages, getTrafficSources]
  for (const handler of charts) {
    for (const query of [
      { from: '2025-09-31', to: '2025-10-01' }, { from: '2025-10-02', to: '2025-10-01' },
      { from: ['2025-10-01'], to: '2025-10-01' }, { from: '9999-01-01', to: '9999-01-01' },
      { from: '2010-01-01', to: '2025-10-01' },
    ]) {
      const result = await handler({ query }, {
        status(code) { this.code = code; return this }, json() { return this.code },
      })
      assert.equal(result, 400, handler.name)
    }
  }
})
