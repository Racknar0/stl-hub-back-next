import assert from 'node:assert/strict'
import test from 'node:test'
import { getAudience } from '../src/services/commerceAudience.service.js'

const range = { start: new Date('2026-12-01T05:00:00Z'), end: new Date('2027-01-01T05:00:00Z') }
const at = hour => new Date(Date.UTC(2026, 11, 9, hour))
const sale = {
  id: 80, userId: 47, createdAt: at(2), amount: 7, currency: 'USD', planType: '1m',
  rawResponse: { stlHubCurrency: { amountCop: 26800 }, email: 'private@test.com' },
  user: { createdAt: at(-2), utmSource: 'direct' }, utmSource: 'youtube', utmCampaign: 'organic',
}
const rows = values => async () => values
const count = n => ({ _count: { _all: n } })

function fixture(payments) {
  return {
    payment: { findMany: rows(payments), groupBy: rows([]) },
    paymentAttempt: { findMany: rows([]) },
    user: { groupBy: rows([]) },
    shortLink: { findMany: rows([]) }, shortLinkClick: { groupBy: rows([]) },
    marketingVisit: { groupBy: rows([]) }, commerceEvent: { groupBy: rows([]), findMany: rows([]) },
    reelPost: { findMany: rows([]) }, downloadHistory: { findMany: rows([]) },
    searchClick: { findMany: rows([]) }, asset: { findMany: rows([]) },
  }
}

test('reels: separa clics rotativos, canal genérico, campañas y pagos duplicados por intento', async () => {
  const db = fixture([sale, { ...sale, id: 81 }, { ...sale, id: 82, utmCampaign: 'reel-4' }])
  db.paymentAttempt.findMany = rows([
    { userId: 47, paymentId: 81, reelId: 4, utmSource: 'youtube:private-id' },
    { userId: 47, paymentId: 81, reelId: 4, utmSource: 'youtube:private-id' },
  ])
  db.shortLinkClick.groupBy = rows([
    { ...count(11), shortLinkId: 9, source: 'youtube_short' },
    { ...count(13), shortLinkId: 10, source: 'instagram_bio' },
  ])
  db.shortLink.findMany = rows([{ id: 9, refId: 4, code: 'abc' }, { id: 10, refId: 4, code: 'hoy' }])
  db.marketingVisit.groupBy = rows([
    { ...count(8), utmSource: 'youtube:private-id', utmCampaign: 'reel_4' },
    { ...count(1), utmSource: 'youtube', utmCampaign: 'reel-4' },
    { ...count(2), utmSource: 'youtube', utmCampaign: 'reel_4_extra' },
  ])
  db.user.groupBy = rows([{ ...count(2), utmSource: 'youtube', utmCampaign: 'reel-4' }])
  db.commerceEvent.groupBy = rows([{ ...count(3), reelId: 4 }])
  const result = await getAudience(db, range, 'reels')
  assert.deepEqual(result.totals, {
    clicks: 11, rotatingClicks: 13, visits: 9, registrations: 2, blocks: 3,
    payments: 2, otherSales: 1, cop: 53600,
  })
  assert.equal(result.items.length, 1)
  assert.equal(result.items[0].channels.length, 1)
  assert.equal(result.items[0].channels[0].network, 'YouTube')
  assert.doesNotMatch(JSON.stringify(result), /private|@|rawResponse|userId/)
})

test('compradores: separa intención de primera solicitud y limita eventos a las 24 h previas', async () => {
  const db = fixture([sale])
  db.payment.groupBy = rows([{ userId: 47, ...count(1), _min: { createdAt: at(-400) } }])
  db.paymentAttempt.findMany = rows([{ userId: 47, paymentId: 80, journeyId: 'anon_private', intentAssetId: 8 }])
  db.asset.findMany = rows([
    { id: 8, title: 'Jarrón' }, { id: 9, title: 'Flor', categories: [{ name: 'Decoración' }] },
  ])
  db.commerceEvent.findMany = rows([
    { userId: 47, occurredAt: at(3), eventName: 'checkout_started' },
    { userId: 47, occurredAt: at(1), eventName: 'plan_selected' },
    { journeyId: 'anon_private', occurredAt: at(0), eventName: 'model_view', assetId: 8 },
    { userId: 47, occurredAt: at(-25), eventName: 'premium_blocked', assetId: 7 },
  ])
  db.searchClick.findMany = rows([{ event: { userId: 47 }, createdAt: at(-1), assetId: 8 }])
  db.downloadHistory.findMany = rows([
    { userId: 47, downloadedAt: at(1), assetId: 8 },
    { userId: 47, downloadedAt: at(4), assetId: 9 },
    { userId: 47, downloadedAt: at(6), assetId: 9 },
  ])
  const data = await getAudience(db, range, 'buyers')
  const [row] = data.items
  assert.equal(data.totals.repeat, 1)
  assert.equal(row.intent, 'Jarrón')
  assert.equal(row.firstRequest.title, 'Flor')
  assert.deepEqual(row.timeline.map(e => e.name), ['search_click', 'model_view', 'plan_selected'])
  assert.equal(row.days, 2)
  assert.equal(row.distinctModels, 1)
  assert.deepEqual(row.categories, [['Decoración', 1]])
  assert.doesNotMatch(JSON.stringify(data), /private|@|rawResponse|userId|journeyId/)
})

test('compradores: una fila y dos pagos con recompra en la misma ventana, sin inventar intención', async () => {
  const data = await getAudience(fixture([sale, { ...sale, id: 79, createdAt: at(-2) }]), range, 'buyers')
  assert.deepEqual(data.totals, { buyers: 1, repeat: 1, payments: 2, cop: 53600 })
  assert.equal(data.items[0].intent, null)
  assert.equal(data.items[0].firstRequest, null)
})

test('audiencia: intentos incompatibles no adjudican la misma venta a un reel o modelo arbitrario', async () => {
  const db = fixture([sale])
  db.paymentAttempt.findMany = rows([
    { userId: 47, paymentId: 80, reelId: 4, intentAssetId: 330 },
    { userId: 47, paymentId: 80, reelId: 7, intentAssetId: 552 },
  ])
  const buyers = await getAudience(db, range, 'buyers')
  assert.equal(buyers.items[0].intent, null)
  assert.equal(buyers.items[0].reelId, null)
  const reels = await getAudience(db, range, 'reels')
  assert.equal(reels.totals.payments, 0)
  assert.equal(reels.totals.otherSales, 1)
})

test('audiencia: ventanas vacías mantienen forma y fechas Colombia con tope exclusivo', async () => {
  const db = fixture([])
  db.payment.findMany = async ({ where }) => {
    assert.equal(where.status, 'COMPLETED')
    assert.deepEqual(where.createdAt, { gte: range.start, lt: range.end })
    return []
  }
  for (const tab of ['buyers', 'reels']) {
    const data = await getAudience(db, range, tab)
    assert.deepEqual(data.items, [])
    assert.equal(data.totals.payments, 0)
  }
})
