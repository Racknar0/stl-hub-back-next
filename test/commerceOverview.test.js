import test from 'node:test'
import assert from 'node:assert/strict'
import { getOverview } from '../src/services/commerceOverview.service.js'
import { commerceQueryRange, commerceRange } from '../src/utils/commerceRange.js'

const at = value => new Date(value + 'Z')
const now = at('2026-12-03T17:00:00')
const week = commerceRange('7', now)
const payment = (id, userId, when, amount = 7, currency = 'USD') => ({
  id, userId, createdAt: at(when), amount, currency, status: 'COMPLETED',
  rawResponse: { stlHubCurrency: { amountCop: amount * 4100 }, gatewayPayload: { private: 'private-data' } },
})

function fixture({ payments = [], users = [], attempts = [], events = [], expenses = [] } = {}) {
  const within = (date, { gte, lt }) => date >= gte && date < lt
  const completed = payments.filter(p => p.status === 'COMPLETED')
  return {
    payment: {
      findMany: async ({ where }) => {
        assert.equal(where.status, 'COMPLETED')
        return completed.filter(p => (where.OR || [where]).some(w => within(p.createdAt, w.createdAt)))
      },
      groupBy: async () => [...new Set(completed.map(p => p.userId))].map(userId => ({
        userId, _min: { createdAt: new Date(Math.min(...completed.filter(p => p.userId === userId).map(p => +p.createdAt))) },
      })),
    },
    user: { findMany: async ({ where }) => users.filter(u => within(u.createdAt, where.createdAt)) },
    paymentAttempt: { findMany: async ({ where }) => attempts.filter(t => where.paymentId
      ? where.paymentId.in.includes(t.paymentId) : within(t.createdAt, where.createdAt)) },
    commerceEvent: { findMany: async ({ where }) => {
      assert.equal(where.OR[1].assetId.not, 2147483647)
      return events.filter(e => e.assetId !== where.OR[1].assetId.not && e.journeyId != null &&
        where.eventName.in.includes(e.eventName) && within(e.occurredAt, where.occurredAt))
    } },
    monthlyExpense: { findMany: async () => expenses },
    $queryRaw: async (sql, start, end, qa) => {
      assert.equal(qa, 2147483647)
      const rows = events.filter(e => e.assetId !== qa && e.occurredAt >= start && e.occurredAt < end)
      return [{ events: BigInt(rows.length), journeys: BigInt(new Set(rows.map(e => e.journeyId).filter(Boolean)).size),
        firstEvent: rows.at(0)?.occurredAt || null, lastEvent: rows.at(-1)?.occurredAt || null }]
    },
  }
}

test('comercio: la meta es mensual y la conversión cuenta personas de la cohorte, no ventas', async () => {
  const db = fixture({
    payments: [
      payment(1, 1, '2026-06-02T04:01:00'),
      payment(2, 2, '2026-11-27T04:59:59'),
      payment(3, 1, '2026-11-27T05:00:00'),
      payment(4, 3, '2026-12-01T04:59:59'),
      payment(5, 3, '2026-12-01T05:00:00', 24000, 'COP'),
      { ...payment(6, 4, '2026-12-01T15:00:00'), status: 'FAILED' },
      payment(7, 4, '2026-12-04T05:00:00'),
    ],
    users: [{ id: 3, createdAt: at('2026-11-29T14:00:00') }, { id: 4, createdAt: at('2026-12-01T14:00:00') }],
    attempts: [
      { paymentId: 3, userId: 1, status: 'APPROVED', journeyId: 'ABC', intentAssetId: 25 },
      { paymentId: 3, userId: 1, status: 'APPROVED', journeyId: 'ABC', intentAssetId: 25 },
      { paymentId: 4, userId: 3, status: 'APPROVED', journeyId: 'XYZ', intentAssetId: 3 },
      { paymentId: 4, userId: 3, status: 'APPROVED', journeyId: 'XYZ', intentAssetId: 8 },
      { paymentId: 5, userId: 99, status: 'APPROVED', journeyId: 'ZZZ', intentAssetId: 8 },
    ],
  })
  const r = await getOverview(db, week, 'overview')
  assert.equal(r.previous.sales, 1)
  assert.equal(r.previous.conversion, null)
  assert.equal(r.current.sales, 3)
  assert.equal(r.current.grossCop, 81400)
  assert.equal(r.current.buyers, 2)
  assert.equal(r.current.newBuyers, 1)
  assert.equal(r.current.returningBuyers, 1)
  assert.equal(r.current.converted, 1)
  assert.equal(r.current.conversion, 50)
  assert.equal(r.coverage.linkedSales, 2)
  assert.equal(r.coverage.intentSales, 1)
  assert.equal(r.goal.usd, Math.round(24000 / r.goal.rate * 100) / 100)
  assert.equal(r.goal.target, 100)
  assert.equal(r.goal.month, '2026-12')
  assert.equal(r.series.day.length, 7)
  assert.deepEqual(r.series.week.map(p => p.date), ['2026-11-23', '2026-11-30'])
  assert.deepEqual(r.series.month.map(p => p.sales), [2, 1])
  assert.equal(JSON.stringify(r).includes('private-data'), false)
  assert.equal(JSON.stringify(r).includes('journeyId'), false)
})

test('comercio: el embudo respeta secuencia, modelo y recorrido y exige confirmación de la pasarela', async () => {
  const events = []
  const add = (journeyId, names) => names.forEach(([eventName, assetId]) => events.push({
    journeyId, eventName, assetId, occurredAt: at('2026-12-02T08:00:00'),
  }))
  const path = [['model_view', 1], ['download_click', 1], ['premium_blocked', 1], ['premium_offer_click', 1]]
  const direct = [['pricing_view'], ['plan_selected']]
  add('a', [...path, ...direct, ['pricing_view'], ['premium_blocked', 1]])
  add('b', [...direct, ['checkout_started'], ['purchase']])
  add('c', [['model_view', 1], ['download_click', 2], ['premium_blocked', 2], ...direct])
  add('d', [['download_click', 1], ['model_view', 1]])
  add('e', [...path, ...direct])
  const attempts = [
    { journeyId: 'a', paymentId: 1, userId: 1, status: 'APPROVED', createdAt: at('2026-12-02T08:02:00') },
    { journeyId: 'a', userId: 1, status: 'CANCELLED', createdAt: at('2026-12-02T08:01:00') },
    { journeyId: 'b', userId: 2, status: 'ERROR', createdAt: at('2026-12-02T08:01:00') },
    { journeyId: 'e', userId: 3, status: 'PENDING', createdAt: at('2026-12-02T07:59:00') },
  ]
  const r = await getOverview(fixture({ events, attempts, payments: [payment(1, 1, '2026-12-02T08:03:00')] }), week, 'funnel')
  assert.deepEqual(r.stages.map(s => s.count), [4, 2, 2, 2, 2, 2, 1, 1])
  assert.deepEqual(r.directStages.map(s => s.count), [4, 4, 2, 1])
  assert.equal(r.stages[1].rate, 50)
  assert.equal(r.stages[1].lost, 2)
  assert.equal(r.signals.premiumBlocked, 3)
  assert.equal(r.sales, 1)
  assert.deepEqual(r.attempts, { total: 4, approved: 1, cancelled: 1, failed: 1, pending: 1 })
  assert.equal(JSON.stringify(r).includes('journeyId'), false)
})

test('embudo flexible: registro, acceso, ficha, precios y chat sin exigir bloqueos ni clics en ofertas', async () => {
  const events = []
  const add = (journeyId, eventName, extra = {}) => events.push({
    journeyId, eventName, occurredAt: at('2026-12-02T08:00:00'), ...extra,
  })
  for (const id of ['registration', 'login', 'model', 'chat']) add(id, 'model_view', { assetId: 9 })
  add('registration', 'login_required', { assetId: 9 })
  add('registration', 'registration_completed')
  add('registration', 'login_completed')
  add('login', 'login_completed')
  add('login', 'login_completed')
  add('model', 'login_required', { assetId: 9 })
  add('model', 'download_opened', { assetId: 9 })
  add('model', 'download_opened', { assetId: 9 })
  add('direct', 'pricing_view')
  for (const id of ['registration', 'login', 'model', 'direct']) add(id, 'plan_selected')
  add('chat', 'plan_selected', { surface: 'chat' })
  add('chat', 'checkout_started', { surface: 'chat' })
  add('chat', 'purchase')
  add('no-checkout', 'plan_selected', { surface: 'chat' })
  add('no-checkout', 'checkout_started', { surface: 'chat' })
  add('no-checkout', 'purchase')
  add('no-checkout', 'model_view', { assetId: 10 })
  add('qa', 'plan_selected', { intentAssetId: 2147483647 })
  add('qa', 'checkout_started', { originAssetId: 2147483647 })
  add('direct', 'registration_completed', { occurredAt: at('2026-12-02T08:04:00') })

  const attempts = ['registration', 'login', 'model', 'chat', 'direct', 'lost-event', 'missing', null]
    .map((journeyId, i) => ({
      journeyId, createdAt: at('2026-12-02T08:01:00'), userId: i + 1, paymentId: i + 10, status: 'APPROVED',
    }))
  const payments = attempts.map(a => payment(a.paymentId, a.userId, '2026-12-02T08:03:00'))
  const users = [{ id: 6, journeyId: 'lost-event', createdAt: at('2026-12-02T08:00:00') }]
  const r = await getOverview(fixture({ events, users, attempts, payments }), week, 'funnel')
  assert.deepEqual(r.stages.map(s => s.count), [5, 0, 0, 0, 0, 0, 0, 0])
  assert.deepEqual(r.flexibleStages.map(s => [s.key, s.count]), [
    ['model_view', 5], ['plan_selected', 4], ['checkout', 4], ['purchase', 4],
  ])
  assert.deepEqual(r.directStages.map(s => s.count), [1, 1, 1, 1])
  assert.deepEqual(r.routes, [
    { key: 'chat', journeys: 2, checkouts: 1, sales: 1 },
    { key: 'registration', journeys: 2, checkouts: 2, sales: 2 },
    { key: 'login', journeys: 1, checkouts: 1, sales: 1 },
    { key: 'model', journeys: 1, checkouts: 1, sales: 1 },
    { key: 'direct', journeys: 1, checkouts: 1, sales: 1 },
    { key: 'unknown', journeys: 1, checkouts: 1, sales: 2 },
  ])
  assert.equal(r.signals.logins, 2)
  assert.equal(r.signals.opened, 1)
  assert.equal(r.routes.reduce((n, row) => n + row.sales, 0), r.sales)
  assert.ok(!JSON.stringify(r).includes('journeyId'))
})

test('ventas: reintentos y confirmaciones duplicadas no duplican órdenes ni asignan ventas ambiguas', async () => {
  const purchase = (id, userId, externalOrderId) => ({
    ...payment(id, userId, '2026-12-02T08:05:00'), provider: 'PAYPAL', externalOrderId,
  })
  const payments = [
    purchase(1, 1, 'one'), purchase(2, 1, 'one'), purchase(3, 1, 'two'),
    purchase(4, 2, 'conflict'), purchase(5, 2, 'shared'), purchase(6, 3, 'shared'),
    purchase(7, 1, 'before-range'), purchase(8, 1, 'wrong-owner'), purchase(9, 1, 'wrong-date'),
    { ...purchase(10, 1, 'refund'), status: 'REFUNDED' },
  ]
  const link = (paymentId, userId, extra = {}) => ({
    paymentId, userId, journeyId: 'a', status: 'APPROVED', createdAt: at('2026-12-02T08:04:00'), ...extra,
  })
  const before = at('2026-11-24T08:04:00')
  const attempts = [
    link(2, 1), link(2, 1), link(3, 1), link(4, 2), link(4, 2, { journeyId: 'b', createdAt: before }),
    link(5, 2), link(6, 3), link(7, 1, { createdAt: before }), link(8, 3),
    link(9, 1, { createdAt: at('2026-12-02T08:06:00') }), link(10, 1),
  ]
  const events = ['model_view', 'plan_selected'].map(eventName => ({
    journeyId: 'a', assetId: 123, eventName, occurredAt: at('2026-12-02T08:00:00'),
  }))
  const db = fixture({ events, attempts, payments })
  const r = await getOverview(db, week, 'funnel')
  assert.equal(r.sales, 7)
  assert.deepEqual(r.routes.find(row => row.key === 'model'), { key: 'model', journeys: 1, checkouts: 1, sales: 2 })
  assert.equal(r.routes.find(row => row.key === 'unknown').sales, 5)
  assert.equal(r.flexibleStages.at(-1).count, 1)
  assert.equal(r.coverage.linkedSales, 3)
  const report = await getOverview(db, week, 'overview')
  assert.deepEqual(report.coverage, r.coverage)
  assert.equal(report.current.sales, r.sales)
  assert.equal(report.current.grossUsd, 49)
  assert.equal((await getOverview(db, week, 'profit')).selected.grossUsd, 49)
})

test('comercio: cuenta meses calendario, fijos inclusivos y gastos puntuales una sola vez', async () => {
  const db = fixture({
    payments: [payment(1, 1, '2026-11-01T05:00:00', 100000, 'COP')],
    expenses: [
      { name: 'VPS', recurring: true, amountCop: 20000, startMonth: '2026-06', endMonth: '2026-11' },
      { name: 'Renovación', recurring: false, amountCop: 40000, startMonth: '2026-11', endMonth: null },
      { name: 'Proxy', recurring: true, amountCop: 10000, startMonth: '2026-11', endMonth: null },
    ],
  })
  const r = await getOverview(db, week, 'profit')
  assert.equal(r.months.length, 2)
  assert.equal(r.months[0].margin, 30)
  assert.equal(r.months[0].current, false)
  assert.equal(r.months[1].current, true)
  assert.equal(r.months[1].netCop, -10000)
  assert.equal(r.months[1].margin, null)
  assert.equal(r.totals.coveredMonths, 2)
  assert.equal(r.totals.recordedCop, 80000)
  assert.equal(r.totals.netCop, 20000)
  assert.equal(r.totals.margin, 20)
  const partial = await getOverview(db, commerceRange('90', now), 'profit')
  assert.equal(partial.totals.recordedCop, 120000)
  assert.equal(partial.totals.expensesCop, 120000)
})

test('comercio: los meses sin costes no equivalen a meses rentables y la falta de base no equivale al 0 %', async () => {
  const db = fixture({
    expenses: [{ name: 'Servidor', amountCop: 8500, recurring: false, startMonth: '2026-12' }],
    payments: [payment(1, 2, '2026-11-28T08:00:00')],
  })
  const r = await getOverview(db, week, 'profit')
  assert.equal(r.months[0].netCop, null)
  assert.equal(r.totals.coveredMonths, 1)
  assert.equal(r.totals.expensesCop, null)
  assert.equal(r.totals.recordedCop, 8500)
  assert.equal(r.totals.netCop, null)
  assert.equal(r.totals.margin, null)
  const f = await getOverview(db, week, 'funnel')
  assert.equal(f.sales, 1)
  assert.ok(f.stages.every(s => !s.count && s.rate === null))
  await assert.rejects(getOverview(db, week, 'bad-tab'), RangeError)
})

test('hoy, ayer y tres días usan los mismos pagos en Resumen, Embudo y Rentabilidad sin prorratear gastos', async () => {
  const payments = [
    payment(1, 1, '2026-12-01T04:59:59.999', 3),
    payment(2, 1, '2026-12-01T05:00:00', 5),
    payment(3, 2, '2026-12-03T04:59:59.999', 7),
    payment(4, 3, '2026-12-03T05:00:00', 9),
    payment(5, 4, '2026-12-03T17:00:01', 11),
  ]
  const db = fixture({
    payments,
    expenses: [{ name: 'VPS', recurring: true, amountCop: 40000, startMonth: '2026-11' }],
    events: payments.map(p => ({ occurredAt: p.createdAt, journeyId: 'j' + p.id, eventName: 'pricing_view' })),
    attempts: payments.map(p => ({
      createdAt: p.createdAt, journeyId: 'j' + p.id, userId: p.userId, status: 'APPROVED', paymentId: p.id,
    })),
  })
  for (const [period, usd, previous, count] of [['today', 9, 7, 1], ['yesterday', 7, 5, 1], ['3', 21, 3, 3]]) {
    const range = commerceQueryRange(commerceRange(period, now))
    const report = await getOverview(db, range, 'overview')
    const funnel = await getOverview(db, range, 'funnel')
    const profit = await getOverview(db, range, 'profit')
    assert.equal(report.current.grossUsd, usd)
    assert.equal(report.previous.grossUsd, previous)
    assert.equal(report.goal.usd, 21)
    assert.equal(report.series.day.length, range.days)
    assert.equal(report.current.sales, count)
    assert.equal(funnel.sales, count)
    assert.equal(funnel.attempts.total, count)
    assert.equal(funnel.directStages[0].count, count)
    assert.equal(funnel.coverage.events, count)
    assert.deepEqual(profit.selected, {
      grossCop: report.current.grossCop, grossUsd: usd, sales: count,
      fullMonths: false, expensesCop: null, netCop: null, margin: null,
    })
    assert.equal(profit.months[0].grossCop, 21 * 4100)
    assert.equal(profit.totals.expensesCop, 40000)
  }
})

test('rango histórico entre meses respeta las fechas locales y conserva la meta del mes actual', async () => {
  const range = commerceRange('custom', now, { from: '2026-10-31', to: '2026-11-01' })
  const db = fixture({
    payments: [
      payment(1, 1, '2026-10-31T04:59:59.999', 4),
      payment(2, 1, '2026-10-31T05:00:00', 6),
      payment(3, 2, '2026-11-02T04:59:59.999', 7),
      payment(4, 3, '2026-11-02T05:00:00', 8),
      payment(5, 4, '2026-12-01T05:00:00', 12),
    ],
    users: [
      { id: 2, createdAt: at('2026-11-02T04:59:00') },
      { id: 3, createdAt: at('2026-11-02T05:00:00') },
    ],
    expenses: [{ name: 'VPS', recurring: true, amountCop: 5000, startMonth: '2026-10' }],
  })
  const report = await getOverview(db, range, 'overview')
  assert.equal(report.goal.month, '2026-12')
  assert.equal(report.goal.usd, 12)
  assert.equal(report.previous.grossUsd, 4)
  assert.equal(report.current.grossUsd, 13)
  assert.equal(report.current.returningBuyers, 1)
  assert.equal(report.current.converted, 1)
  assert.deepEqual(report.series.day.map(p => [p.date, p.grossUsd]), [['2026-10-31', 6], ['2026-11-01', 7]])
  assert.equal((await getOverview(db, range, 'funnel')).sales, 2)
  const profit = await getOverview(db, range, 'profit')
  assert.equal(profit.selected.grossCop, 13 * 4100)
  assert.equal(profit.selected.margin, null)
  assert.equal(profit.totals.grossCop, 25 * 4100)
  assert.equal(profit.totals.recordedCop, 10000)
})

test('el margen del rango exige meses completos cerrados con todos sus gastos registrados', async () => {
  const payments = [payment(1, 1, '2026-12-01T04:59:59.999', 100000, 'COP')]
  const expenses = [{ name: 'VPS', recurring: true, amountCop: 30000, startMonth: '2026-11' }]
  const db = fixture({ payments, expenses })
  const profit = (from, to) => getOverview(db, commerceRange('custom', now, { from, to }), 'profit')
  const november = await profit('2026-11-01', '2026-11-30')
  assert.equal(november.selected.fullMonths, true)
  assert.equal(november.selected.expensesCop, 30000)
  assert.equal(november.selected.netCop, 70000)
  assert.equal(november.selected.margin, 70)
  const missing = await profit('2026-10-01', '2026-11-30')
  assert.equal(missing.selected.fullMonths, true)
  assert.equal(missing.selected.expensesCop, null)
  assert.equal(missing.selected.netCop, null)
  assert.equal(missing.selected.margin, null)
  const partial = await profit('2026-11-02', '2026-11-30')
  assert.equal(partial.selected.fullMonths, false)
  assert.equal(partial.selected.netCop, null)
  const lastDay = at('2026-12-31T17:00:00')
  const ongoing = await getOverview(db, commerceRange('month', lastDay), 'profit')
  assert.equal(ongoing.selected.fullMonths, false)
  assert.equal(ongoing.selected.expensesCop, null)
})

test('a medianoche de Bogotá se conserva el punto y el mes de hoy aunque aún no haya actividad', async () => {
  const midnight = at('2026-12-01T05:00:00')
  const range = commerceQueryRange(commerceRange('today', midnight))
  const db = fixture()
  const report = await getOverview(db, range, 'overview')
  assert.deepEqual(report.series.day.map(p => [p.date, p.sales]), [['2026-12-01', 0]])
  const profit = await getOverview(db, range, 'profit')
  assert.deepEqual(profit.months.map(m => m.month), ['2026-12'])
  assert.equal(profit.selected.fullMonths, false)
  assert.equal(profit.selected.grossCop, 0)
})
