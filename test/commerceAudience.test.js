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
    marketingVisit: { groupBy: rows([]) },
    commerceEvent: { groupBy: rows([]), findMany: rows([]), aggregate: rows({ _min: { occurredAt: null } }) },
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
    clicks: 11, rotatingClicks: 13, visits: 9, engaged: 0, registrations: 2, blocks: 3,
    payments: 2, otherSales: 1, cop: 53600,
  })
  assert.equal(result.items.length, 1)
  assert.equal(result.items[0].channels.length, 1)
  assert.equal(result.items[0].channels[0].network, 'YouTube')
  assert.equal(result.items[0].channels[0].engaged, 0)
  assert.equal(result.trackingSince, null)
  assert.doesNotMatch(JSON.stringify(result), /private|@|rawResponse|userId/)
})

test('reels cuenta una acción por sesión y reel, conserva visitas y deja la red ambigua en otros', async () => {
  const db = fixture([])
  const createdAt = { gte: range.start, lt: range.end }
  const valid = [{ assetId: null }, { assetId: { not: 2147483647 } }]
  const visit = (sessionId, utmCampaign, utmSource, n = 1) => ({ sessionId, utmCampaign, utmSource, ...count(n) })
  db.marketingVisit.groupBy = async ({ by, where }) => {
    assert.ok(by.includes('sessionId'))
    assert.deepEqual(where.createdAt, createdAt)
    return [
      visit('private_a', 'reel_8', 'youtube:channel', 3),
      visit('private_a', 'reel-8', 'youtube_short'),
      visit('private_a', 'reel-9', 'instagram'),
      visit('private_b', 'reel-8', 'facebook'),
      visit('private_b', 'reel-8', 'youtube'),
      visit('private_c', 'reel-8', 'youtube'),
      visit('private_d', 'reel-8', 'facebook'),
      visit(null, 'reel-8', 'facebook'),
      visit('private_e', 'reel_8_extra', 'facebook'),
    ]
  }
  db.commerceEvent.groupBy = async ({ by, where }) => {
    if (where.eventName === 'premium_blocked') return [{ reelId: 8, ...count(5) }]
    assert.deepEqual(by, ['reelId', 'sessionId'])
    assert.deepEqual(where.eventName.in, ['download_click', 'premium_offer_click', 'plan_selected', 'checkout_started'])
    assert.deepEqual(where.occurredAt, createdAt)
    assert.deepEqual(where.OR, valid)
    assert.deepEqual(where.sessionId, { not: null })
    assert.deepEqual(where.reelId, { gt: 0, lt: 2147483647 })
    return [
      { sessionId: 'private_a', reelId: 8 }, { sessionId: 'private_a', reelId: 8 },
      { sessionId: 'private_a', reelId: 9 }, { sessionId: 'private_b', reelId: 8 },
      { sessionId: 'private_c', reelId: 9 }, { sessionId: 'private_e', reelId: 8 },
      { sessionId: 'private_f', reelId: 14 }, { sessionId: null, reelId: 8 },
    ]
  }
  const since = new Date('2026-11-20T14:23Z')
  db.commerceEvent.aggregate = async args => {
    assert.deepEqual(args, { where: { OR: valid }, _min: { occurredAt: true } })
    return { _min: { occurredAt: since } }
  }
  const data = await getAudience(db, range, 'reels')
  assert.deepEqual(data.trackingSince, since)
  assert.equal(data.totals.engaged, 3)
  assert.equal(data.totals.visits, 10)
  assert.equal(data.totals.blocks, 5)
  assert.equal(data.items.length, 2)
  const [first, second] = data.items
  assert.equal(first.id, 8)
  assert.equal(first.engaged, 2)
  assert.deepEqual(Object.fromEntries(first.channels.map(c => [c.network, c.engaged])), { YouTube: 1, Facebook: 0, other: 1 })
  assert.equal(second.id, 9)
  assert.equal(second.engaged, 1)
  assert.equal(second.channels[0].network, 'Instagram')
  assert.equal(second.channels[0].engaged, 1)
  assert.deepEqual(first.channels.find(c => c.network === 'other').referrers, {})
  assert.doesNotMatch(JSON.stringify(data), /private_|sessionId|journeyId|anonId/)
})

test('reels desglosa cada visita por referente conocido sin exponer dominios, rutas ni parámetros', async () => {
  const db = fixture([])
  const visit = (trackingReferrer, n = 1, utmSource = 'facebook') => ({
    trackingReferrer, utmCampaign: 'reel-8', utmSource, ...count(n),
  })
  db.marketingVisit.groupBy = async ({ by }) => {
    assert.ok(by.includes('trackingReferrer'))
    return [
      visit('https://m.youtube.com/watch?v=private', 3),
      visit('https://youtu.be/private#token'),
      visit('https://l.facebook.com/private', 2),
      visit('https://www.threads.net/'),
      visit('https://www.threads.com/'),
      visit('https://www.stlgratis.com/private'),
      visit('https://stl-hub.com/'),
      visit('https://youtube.com.private.example/'),
      visit('https://notfacebook.com/'),
      visit('https://www.youtube.com@private.example/'),
      visit('ftp://facebook.com/private'),
      visit('invalid'),
      visit(null, 2), visit('  '),
      visit('https://www.instagram.com/', 1, 'threads'),
    ]
  }
  const data = await getAudience(db, range, 'reels')
  const [facebook, threads] = data.items[0].channels
  assert.equal(facebook.network, 'Facebook')
  assert.deepEqual(facebook.referrers, { YouTube: 4, Facebook: 2, Threads: 2, internal: 2, other: 5, none: 3 })
  assert.equal(threads.network, 'Threads')
  assert.deepEqual(threads.referrers, { Instagram: 1 })
  for (const item of [facebook, threads]) {
    assert.equal(Object.values(item.referrers).reduce((sum, n) => sum + n, 0), item.visits)
  }
  assert.equal(data.totals.visits, 19)
  assert.doesNotMatch(JSON.stringify(data), /https?|\.com|private|token|invalid|trackingReferrer/i)
})

test('reels conserva el inicio de cobertura global al consultar fechas anteriores a la captura', async () => {
  const db = fixture([])
  const since = at(12)
  db.commerceEvent.aggregate = rows({ _min: { occurredAt: since } })
  db.marketingVisit.groupBy = rows([{ ...count(1), sessionId: 'legacy_id', utmCampaign: 'reel-5', utmSource: 'facebook' }])
  const data = await getAudience(db, { start: at(-19), end: at(5) }, 'reels')
  assert.deepEqual(data.trackingSince, since)
  assert.equal(data.totals.visits, 1)
  assert.equal(data.totals.engaged, 0)
  assert.equal(data.items[0].engaged, 0)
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

test('reels filtra por actividad en el día histórico aunque la publicación sea anterior', async () => {
  const yesterday = { start: at(-19), end: at(5), now: at(13) }
  const period = { gte: yesterday.start, lt: yesterday.end }
  const db = fixture([])
  const checked = (field, data) => async ({ where }) => {
    assert.deepEqual(where[field], period)
    return data
  }
  db.shortLinkClick.groupBy = checked('createdAt', [])
  db.user.groupBy = checked('createdAt', [])
  db.commerceEvent.groupBy = checked('occurredAt', [])
  db.marketingVisit.groupBy = checked('createdAt', [{ ...count(3), utmCampaign: 'reel-42' }])
  db.payment.findMany = checked('createdAt', [{ ...sale, utmCampaign: 'reel-42' }])
  db.reelPost.findMany = async ({ where }) => {
    assert.deepEqual(where.OR, [{ id: { in: [42] } }, { publishedAt: period, simulated: false }])
    return [{ id: 42, title: 'Jarrón', publishedAt: at(-90) }]
  }
  const data = await getAudience(db, yesterday, 'reels')
  assert.equal(data.items[0].visits, 3)
  assert.equal(data.items[0].payments, 1)
  assert.deepEqual(data.items[0].publishedAt, at(-90))
})

test('compradores limita uso al rango y permite interacciones del día previo al primer pago', async () => {
  for (const [start, end] of [[at(5), at(13)], [at(-19), at(5)], [at(-43), at(13)], [at(-115), at(-43)]]) {
    const db = fixture([])
    const userId = sale.userId
    const period = { gte: start, lt: end }
    const before = { gte: new Date(+start - 86400000), lt: end }
    db.payment.findMany = async ({ where }) => {
      assert.deepEqual(where.createdAt, period)
      return [{ ...sale, createdAt: start }]
    }
    db.payment.groupBy = async ({ where }) => {
      assert.deepEqual(where.createdAt, { lt: start })
      return []
    }
    db.commerceEvent.findMany = async ({ where }) => {
      assert.deepEqual(where.occurredAt, before)
      return [{ userId, occurredAt: before.gte, eventName: 'model_view', assetId: 3 }]
    }
    db.searchClick.findMany = async ({ where }) => {
      assert.deepEqual(where.createdAt, before)
      return []
    }
    db.downloadHistory.findMany = async ({ where }) => {
      assert.deepEqual(where.downloadedAt, period)
      return [{ userId, downloadedAt: new Date(+end - 1), assetId: 3 }]
    }
    const data = await getAudience(db, { start, end, now: at(13) }, 'buyers')
    assert.equal(data.items[0].requests, 1)
    assert.equal(data.items[0].timeline.length, 1)
    assert.equal(data.totals.repeat, 0)
  }
})
