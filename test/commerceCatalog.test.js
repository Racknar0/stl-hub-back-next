import test from 'node:test'
import assert from 'node:assert/strict'
import { classifySales, combineDemand, getCatalog } from '../src/services/commerceCatalog.service.js'

const range = {
  prevStart: new Date('2026-11-01T05:00Z'), start: new Date('2026-12-01T05:00Z'), end: new Date('2026-12-31T05:00Z'),
}
const p = {
  id: 1, userId: 12, createdAt: new Date('2026-12-04T01:00Z'), amount: 7, currency: 'USD',
  rawResponse: { stlHubCurrency: { amountCop: 26500 } },
}
const attempt = { paymentId: 1, status: 'APPROVED', userId: 12, intentAssetId: 22 }
const link = { userId: 12, downloadedAt: new Date('2026-12-04T01:04Z'), assetId: 52 }

test('catálogo deduplica pagos y privilegia el interés del intento aprobado', () => {
  const [sale, extra] = classifySales([p, p], [attempt, attempt], [link])
  assert.equal(extra, undefined)
  assert.equal(sale.assetId, 22)
  assert.equal(sale.type, 'direct')
  assert.equal(sale.cop, 26500)
})

test('catálogo no atribuye una venta a fichas incompatibles, intentos anónimos ni cuentas en conflicto', () => {
  const order = { ...p, provider: 'PAYPAL', externalOrderId: 'duplicada' }
  const duplicate = { ...order, id: 2 }
  const second = { ...attempt, paymentId: 2, intentAssetId: 31 }
  const conflict = classifySales([order, duplicate], [attempt, second], [])
  assert.deepEqual(conflict.map(s => [s.type, s.assetId]), [['unknown', null]])
  const otherOwner = { ...duplicate, userId: 99 }
  const shared = classifySales([order, otherOwner], [attempt, { ...second, userId: 99 }], [link])
  assert.deepEqual(shared.map(s => [s.type, s.assetId]), [['unknown', null]])
  const invalid = [{ ...attempt, userId: null }, { ...attempt, intentAssetId: 2147483647 },
    { ...attempt, createdAt: new Date(+p.createdAt + 1) }, { ...attempt, originAssetId: 2147483647 }]
  assert.equal(classifySales([p], invalid, [])[0].type, 'unknown')
})

test('catálogo limita el indicio a la primera solicitud dentro de las 24 h tras el pago', () => {
  const invalid = [{ ...attempt, userId: 99 }, { ...attempt, status: 'CANCELLED' }]
  const before = { ...link, downloadedAt: new Date(+p.createdAt - 1), assetId: 1 }
  const after = { ...link, downloadedAt: new Date(+p.createdAt + 86400000) }
  const [sale] = classifySales([p], invalid, [before, link, { ...link, assetId: 2 }])
  assert.equal(sale.type, 'inferred')
  assert.equal(sale.assetId, 52)
  assert.equal(classifySales([p], invalid, [before, after])[0].type, 'unknown')
  const renewed = { ...p, id: 3, createdAt: new Date(+p.createdAt + 120000) }
  assert.deepEqual(classifySales([p, renewed], [], [link]).map(r => r.type), ['unknown', 'inferred'])
})

test('catálogo separa las estimaciones y limita la salida a datos comerciales', async () => {
  const order = { ...p, provider: 'PAYPAL', externalOrderId: 'orden-1' }
  const duplicate = { ...order, id: 2, createdAt: new Date(+p.createdAt + 1000) }
  const prisma = {
    commerceEvent: { groupBy: async ({ where }) => {
      assert.equal(where.assetId.lt, 2147483647)
      return [{ assetId: 22, eventName: 'premium_blocked', _count: { id: 4 } }]
    } },
    user: { groupBy: async () => [] },
    payment: { findMany: async ({ where, select }) => {
      assert.equal(where.status, 'COMPLETED')
      assert.equal(select.externalOrderId, true)
      assert.equal(select.provider, true)
      return [duplicate, order, { ...order, provider: 'MERCADOPAGO', userId: 18, id: 5 }]
    } },
    paymentAttempt: { findMany: async ({ where }) => {
      assert.equal(where.status, 'APPROVED')
      assert.deepEqual(new Set(where.paymentId.in), new Set([1, 2, 5]))
      return [{ ...attempt, paymentId: duplicate.id }]
    } },
    downloadHistory: {
      groupBy: async () => [{ assetId: 52, _count: { id: 7 } }],
      findMany: async () => [{ ...link, userId: 18 }],
    },
    asset: { findMany: async () => [{ id: 22, status: 'PUBLISHED', slug: 'phone', images: '["x.jpg"]' }] },
  }
  const result = await getCatalog(prisma, range, 'models')
  assert.deepEqual(result.totals, {
    direct: 1, inferred: 1, unknown: 0, cop: 26500, usd: 7, blocked: 4, registrations: 0,
    unlinkedRegistrations: 0, views: 0, clicks: 0, requests: 7, opened: 0,
  })
  assert.equal(result.rows[0].image, 'x.jpg')
  assert.equal(result.rows[0].buyers, 1)
  assert.equal(result.rows[1].requests, 7)
  assert.equal(result.rows[1].cop, 0)
  assert.equal(result.rows[1].usd, 0)
  assert.doesNotMatch(JSON.stringify(result), /userId|rawResponse|externalOrderId|paymentIds/)
})

test('modelos cuenta altas de cuentas y separa vistas, intentos, solicitudes y aperturas sin exigir ventas', async () => {
  const period = { gte: range.start, lt: range.end }
  const events = [
    [22, 'model_impression', 80], [22, 'model_view', 12], [22, 'download_click', 9],
    [22, 'premium_blocked', 3], [22, 'premium_offer_click', 2], [22, 'download_opened', 4],
    [52, 'model_view', 2], [52, 'download_click', 1],
  ]
  const prisma = {
    payment: { findMany: async () => [] },
    user: { groupBy: async ({ by, where }) => {
      assert.deepEqual(by, ['intentAssetId'])
      assert.deepEqual(where.createdAt, period)
      assert.deepEqual(where.roleId, { not: 2 })
      return [
        { intentAssetId: null, _count: { id: 6 } },
        { intentAssetId: 71, _count: { id: 3 } },
        { intentAssetId: 22, _count: { id: 2 } },
        { intentAssetId: 2147483647, _count: { id: 1 } },
      ]
    } },
    commerceEvent: { groupBy: async ({ where }) => {
      assert.deepEqual(where.occurredAt, period)
      assert.ok(!where.eventName.in.includes('registration_completed'))
      return events.filter(([, name]) => where.eventName.in.includes(name))
        .map(([assetId, eventName, id]) => ({ assetId, eventName, _count: { id } }))
    } },
    downloadHistory: { groupBy: async ({ where }) => {
      assert.deepEqual(where.downloadedAt, period)
      return [{ assetId: 22, _count: { id: 5 } }, { assetId: 2147483647, _count: { id: 99 } }]
    } },
    asset: { findMany: async () => [] },
  }
  const result = await getCatalog(prisma, range, 'models')
  assert.equal(result.count, 3)
  assert.deepEqual(result.totals, {
    direct: 0, inferred: 0, unknown: 0, cop: 0, usd: 0, blocked: 3, registrations: 5,
    unlinkedRegistrations: 6, views: 14, clicks: 10, requests: 5, opened: 4,
  })
  assert.deepEqual(result.rows.map(row => [
    row.id, row.registrations, row.impressions, row.views, row.clicks, row.offers, row.requests, row.opened,
  ]), [
    [71, 3, 0, 0, 0, 0, 0, 0],
    [22, 2, 80, 12, 9, 2, 5, 4],
    [52, 0, 0, 2, 1, 0, 0, 0],
  ])
})

test('demanda suma el archivo y las consultas recientes manteniendo la tendencia y ocultando términos sensibles', () => {
  const raw = { queryNormNoAccents: 'soporte', _count: { id: 3 }, _sum: { clickCount: 2 } }
  const zero = { queryNormNoAccents: 'soporte', _count: { id: 1 } }
  const archive = { queryNorm: 'soporte', _sum: { searches: 4, emptyCount: 2, clickCount: 3 } }
  const summary = combineDemand([[raw], [zero], [archive, { ...archive, queryNorm: 'x@example.org' }]], [[], [], [archive]])
  assert.deepEqual(summary.rows, [{ term: 'soporte', searches: 7, empty: 3, clicks: 5, previous: 4, change: 3 }])
  assert.deepEqual(summary.totals, { searches: 11, clicks: 8, empty: 5, previous: 4 })
})

test('demanda respeta límites exclusivos en día de Colombia y períodos vacíos', async () => {
  const windows = []
  const prisma = {
    searchEvent: { groupBy: () => [] },
    searchClick: { groupBy: () => [] },
    searchDaily: { groupBy: ({ where }) => { windows.push(where.day); return [] } },
    $transaction: async batches => batches,
  }
  const report = await getCatalog(prisma, range, 'demand')
  assert.equal(windows[0].gte.toISOString(), '2026-12-01T00:00:00.000Z')
  assert.equal(windows[0].lt.toISOString(), '2026-12-31T00:00:00.000Z')
  assert.deepEqual(windows[1].lt, windows[0].gte)
  assert.deepEqual(report.rows, [])
  assert.equal(report.totals.searches, 0)
})

test('demanda agrupa temas por clics sin convertir etiquetas compartidas en consultas adicionales', async () => {
  const tag = { name: 'Piezas', nameEn: 'Parts', slug: 'piezas' }
  const prisma = {
    searchEvent: { groupBy: () => [] },
    searchDaily: { groupBy: () => [] },
    searchClick: { groupBy: async () => [{ assetId: 12, _count: { id: 7 } }, { assetId: 23, _count: { id: 1 } }] },
    asset: { findMany: async () => [
      { id: 12, tags: [tag, { ...tag, slug: 'miniatura' }] },
      { id: 23, tags: [tag] },
    ] },
    $transaction: async batches => batches,
  }
  const result = await getCatalog(prisma, range, 'demand')
  assert.equal(result.totals.searches, 0)
  assert.deepEqual(result.topics[0], { ...tag, clicks: 8, models: 2 })
})

test('modelos conserva el indicio al cruzar medianoche, salvo que haya otra compra antes del enlace', async () => {
  const end = new Date('2026-12-04T05:00Z')
  const start = new Date('2026-12-03T05:00Z')
  const now = new Date('2026-12-04T14:00Z')
  const period = { gte: start, lt: end }
  const prisma = {
    payment: {
      findMany: async ({ where }) => {
        assert.deepEqual(where.createdAt, period)
        return [p, { ...p, id: 2, userId: 13 }]
      },
      groupBy: async ({ where }) => {
        assert.equal(where.status, 'COMPLETED')
        assert.deepEqual(where.createdAt, { gte: end, lt: now })
        return [{ userId: 12, _min: { createdAt: end } }]
      },
    },
    paymentAttempt: { findMany: async () => [] },
    user: { groupBy: async () => [] },
    commerceEvent: { groupBy: async ({ where }) => {
      assert.deepEqual(where.occurredAt, period)
      return []
    } },
    downloadHistory: {
      groupBy: async ({ where }) => {
        assert.deepEqual(where.downloadedAt, period)
        return []
      },
      findMany: async ({ where }) => {
        assert.deepEqual(where.downloadedAt, { gte: start, lt: now })
        return [{ ...link, downloadedAt: end }, { ...link, downloadedAt: end, userId: 13 }]
      },
    },
    asset: { findMany: async () => [] },
  }
  const data = await getCatalog(prisma, { start, end, now }, 'models')
  assert.deepEqual(data.totals, {
    direct: 0, inferred: 1, unknown: 1, cop: 0, usd: 0, blocked: 0, registrations: 0,
    unlinkedRegistrations: 0, views: 0, clicks: 0, requests: 0, opened: 0,
  })
  assert.equal(data.rows[0].requests, 0)
})

test('demanda compara días colombianos completos y acota eventos recientes al instante de consulta', async () => {
  const calendarEnd = new Date('2027-01-02T05:00Z')
  const now = new Date('2027-01-01T15:30Z')
  const day = 86400000
  for (const length of [1, 3, 7, 15, 31]) {
    const start = new Date(+calendarEnd - length * day)
    const prevStart = new Date(+start - length * day)
    const periods = [], archive = []
    const prisma = {
      searchEvent: { groupBy: ({ where }) => { periods.push(where.createdAt); return [] } },
      searchDaily: { groupBy: ({ where }) => { archive.push(where.day); return [] } },
      searchClick: { groupBy: ({ where }) => {
        assert.deepEqual(where.createdAt, { gte: start, lt: now })
        return []
      } },
      $transaction: async batches => batches,
    }
    await getCatalog(prisma, { start, end: now, now, calendarEnd, prevStart }, 'demand')
    const current = { gte: start, lt: now }
    const prior = { gte: prevStart, lt: start }
    assert.deepEqual(periods, [current, current, prior, prior])
    assert.deepEqual(archive[0].lt, new Date('2027-01-02T00:00Z'))
    assert.deepEqual(archive[1].lt, archive[0].gte)
    for (const window of archive) assert.equal(window.lt - window.gte, length * day)
  }
})
