import test from 'node:test'
import assert from 'node:assert/strict'
import { getOverview } from '../src/services/commerceOverview.service.js'
import { commerceRange } from '../src/utils/commerceRange.js'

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
      return events.filter(e => where.eventName.in.includes(e.eventName) && within(e.occurredAt, where.occurredAt))
    } },
    monthlyExpense: { findMany: async () => expenses },
    $queryRaw: async (sql, start, end, qa) => {
      assert.equal(qa, 2147483647)
      return [{ events: BigInt(events.length), journeys: BigInt(new Set(events.map(e => e.journeyId)).size),
        firstEvent: events.at(0)?.occurredAt || null, lastEvent: events.at(-1)?.occurredAt || null }]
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
