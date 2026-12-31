import test from 'node:test'
import assert from 'node:assert/strict'
import jwt from 'jsonwebtoken'
import { createCommerceHandler } from '../src/controllers/commerceMetrics.controller.js'
import { purgeCommerceEvents } from '../src/services/commerceMetrics.service.js'
import { aggregateSearches, archiveSearchBatch } from '../src/services/searchRetention.service.js'
import { getCommerceContext } from '../src/utils/commerce.js'
import { campaignVisitKey, pickTrackingForDb } from '../src/utils/attribution.js'

const NOW = Date.parse('2026-12-29T16:15:00Z')
const view = { eventName: 'model_view', eventId: 'event_0001', assetId: 25, surface: 'modal' }

test('atribución: no deduplica dos reels distintos sin marketingCampaignId en la misma sesión', () => {
  const key = (utmCampaign, utmSource = 'facebook') => campaignVisitKey('session_123', null,
    pickTrackingForDb({ utmSource, utmCampaign, utmMedium: 'reel' }))
  assert.equal(key('reel_100'), key('reel-100'))
  assert.notEqual(key('reel_100'), key('reel_101'))
  assert.notEqual(key('reel_100'), key('reel_100', 'youtube'))
})

function setup() {
  const rows = new Map()
  let now = NOW
  const prisma = { commerceEvent: {
    async createMany({ data, skipDuplicates }) {
      assert.equal(skipDuplicates, true)
      const before = rows.size
      for (const row of data) if (!rows.has(row.eventId)) rows.set(row.eventId, row)
      return { count: rows.size - before }
    },
    async findMany() { return [] },
  } }
  const handler = createCommerceHandler(prisma, {
    getCommerceContext,
    isAllowedTrackingHost: name => name === 'stlgratis.com',
    ipKey: () => 'test',
    clock: () => now,
  })
  const post = async (events = [view], headers = {}, body = {}) => {
    const req = {
      headers: { 'user-agent': 'Mozilla/5.0', origin: 'https://stlgratis.com', ...headers },
      body: { events, anonId: 'visitor_test', sessionId: 'session_test', intentAssetId: 36, ...body },
    }
    const res = { status(code) { this.code = code; return this }, json(reply) { return { code: this.code, ...reply } } }
    return handler(req, res)
  }
  return { rows, post, nextMinute() { now += 60000 } }
}

test('commerce: las aperturas requieren modelo y el acceso correcto se registra por separado', async () => {
  const { rows, post } = setup()
  const open = { ...view, eventName: 'download_opened', reason: 'premium' }
  const login = { eventId: 'event_0002', eventName: 'login_completed', surface: 'login', reason: 'google' }
  const result = await post([open, open, { ...open, eventId: 'event_0003', assetId: null }, login])
  assert.equal(result.inserted, 2)
  assert.deepEqual([...rows.values()].map(r => [r.eventName, r.assetId, r.reason]),
    [['download_opened', 25, 'premium'], ['login_completed', null, 'google']])
})

test('commerce: la prueba de registro exige invitado, variante conocida, ficha y recorrido', async () => {
  const { rows, post } = setup()
  const exposure = { ...view, eventName: 'guest_registration_view', surface: 'detail', reason: 'guest_a_v1', journeyId: 'journey_01' }
  const events = [
    exposure, { ...exposure, reason: 'guest_b_v1' }, { ...exposure, reason: 'google' },
    { ...exposure, journeyId: null }, { ...exposure, assetId: null }, { ...exposure, surface: 'home' },
    { ...view, reason: 'guest_b_v1' },
  ].map((item, i) => ({ ...item, eventId: 'event_test_' + i }))
  assert.equal((await post(events)).inserted, 3)
  assert.deepEqual([...rows.values()].map(row => row.reason), ['guest_a_v1', 'guest_b_v1', null])
  assert.equal((await post(events)).inserted, 0)
})

test('commerce: el registro en la ficha conserva su motivo solo en vistas válidas', async () => {
  const { rows, post } = setup()
  const exposure = { ...view, eventName: 'guest_registration_view', surface: 'detail', reason: 'guest_inline_v2', journeyId: 'journey_01' }
  const events = [
    exposure, { ...exposure, journeyId: null }, { ...exposure, assetId: null }, { ...exposure, surface: 'register' },
    { ...exposure, reason: 'guest_inline_v3' }, { ...view, reason: exposure.reason },
  ].map((item, i) => ({ ...item, eventId: 'inline_event_' + i }))
  assert.equal((await post(events)).inserted, 2)
  assert.deepEqual([...rows.values()].map(row => row.reason), ['guest_inline_v2', null])
  assert.equal((await post(events)).inserted, 0)
})

test('commerce: deduplica entre lotes, conserva contexto por evento y excluye datos arbitrarios', async () => {
  const { rows, post } = setup()
  const first = { ...view, intentAssetId: null, email: 'private', userId: 200, reason: 'private' }
  const plan = { eventName: 'plan_selected', eventId: 'event_0002', amount: 7, currency: 'USD', planId: '1m' }
  const result = await post([first, first, plan, { ...view, eventId: 'event_0003', eventName: 'purchase_completed' }])
  assert.deepEqual(result, { code: 200, ok: true, inserted: 2, ignored: 2 })
  assert.equal((await post()).inserted, 0)
  assert.equal(rows.size, 2)
  const row = rows.get(view.eventId)
  assert.equal(row.intentAssetId, null)
  assert.equal(row.reason, null)
  assert.equal(row.userId, null)
  assert.equal(row.domain, 'stlgratis.com')
  assert.equal(row.email, undefined)
  assert.equal(row.surface, 'modal')
  assert.equal(rows.get(plan.eventId).amount, 7)
  assert.equal(rows.get(plan.eventId).intentAssetId, 36)
})

test('commerce: valida origen, agente, cuota, tamaño y tipos de identificadores', async () => {
  const { rows, post, nextMinute } = setup()
  assert.equal((await post([], {})).code, 400)
  assert.equal((await post(Array(41).fill(view))).code, 413)
  assert.equal((await post([view], { origin: 'https://other.example', referer: 'https://stlgratis.com' })).inserted, 0)
  assert.equal((await post([view], { 'user-agent': 'Googlebot' })).inserted, 0)
  assert.equal((await post([view], { 'sec-gpc': '1' })).inserted, 0)
  assert.equal((await post([view], { dnt: '1' })).inserted, 0)
  assert.equal((await post([view], {}, { anonId: 'private@example.com' })).inserted, 0)
  assert.equal((await post([{ ...view, assetId: 1.2 }])).inserted, 0)
  assert.equal(rows.size, 0)
  for (let i = 0; i < 15; i++) await post(Array(40).fill(view))
  assert.equal((await post(Array(40).fill(view))).code, 429)
  nextMinute()
  assert.equal((await post()).code, 200)
})

test('commerce: solo usa la identidad del token firmado y descarta administradores', async t => {
  const previous = process.env.JWT_SECRET
  process.env.JWT_SECRET = 'test-only'
  t.after(() => {
    if (previous == null) delete process.env.JWT_SECRET
    else process.env.JWT_SECRET = previous
  })
  const { rows, post } = setup()
  const auth = roleId => ({ authorization: 'Bearer ' + jwt.sign({ roleId, id: 11 }, process.env.JWT_SECRET) })
  assert.equal((await post([view], auth(2))).inserted, 0)
  assert.equal((await post([view], auth(1))).inserted, 1)
  assert.equal((await post([{ ...view, eventId: 'event_0002', eventName: 'guest_registration_view',
    journeyId: 'journey_01', surface: 'detail', reason: 'guest_b_v1' }], auth(1))).inserted, 0)
  assert.equal((await post([{ ...view, eventId: 'event_0003', eventName: 'guest_registration_view',
    journeyId: 'journey_01', surface: 'detail', reason: 'guest_inline_v2' }], auth(1))).inserted, 0)
  assert.equal(rows.get(view.eventId).userId, 11)
})

test('commerce: purga en lotes acotados de eventos con más de 120 días', async () => {
  let removed
  await purgeCommerceEvents({ commerceEvent: {
    async findMany({ where, take }) {
      assert.equal(take, 2000)
      assert.equal(where.createdAt.lt.getTime(), NOW - 120 * 86400000)
      return [{ id: 23n }]
    },
    async deleteMany({ where }) { removed = where.id.in },
  } }, NOW)
  assert.deepEqual(removed, [23n])
})

test('commerce: conserva la sesión y el recorrido anónimo desde las cookies hasta el inicio del pago', async () => {
  const { rows, post } = setup()
  const events = [
    'model_impression', 'model_click', 'model_view', 'model_active_time', 'gallery_interaction',
    'related_model_click', 'search_result_click', 'download_click', 'login_required', 'premium_blocked',
    'premium_offer_view', 'premium_offer_click', 'download_error', 'registration_started',
    'registration_completed', 'pricing_view', 'plan_selected', 'checkout_started',
  ].map((eventName, i) => ({
    eventName, eventId: 'journey_event_' + i, assetId: i < 13 ? 20 : undefined, durationMs: 1280,
    source: 'private', occurredAt: '2026-12-29T16:12:00.000Z',
  }))
  const result = await post(events, { cookie: 'mkt_anon_id=visitor_123; mkt_session_id=session_234' }, {
    anonId: null, sessionId: null, journeyId: 'journey_345', tracking: { utm_campaign: 'reel_22' },
  })
  assert.equal(result.inserted, events.length)
  for (const row of rows.values()) {
    assert.equal(row.anonId, 'visitor_123')
    assert.equal(row.sessionId, 'session_234')
    assert.equal(row.journeyId, 'journey_345')
    assert.equal(row.reelId, 22)
    assert.equal(row.occurredAt.toISOString(), '2026-12-29T16:12:00.000Z')
    assert.equal(row.source, undefined)
  }
})

test('búsquedas: conserva totales por día de Colombia sin trasladar consultas sensibles', async () => {
  const row = { id: 1, queryNormNoAccents: 'armadura', createdAt: new Date('2026-11-01T04:30:00Z'), resultCount: 0, clickCount: 0 }
  const source = [row, { ...row, id: 2, resultCount: 3, clickCount: 1 }, { ...row, id: 3, queryNormNoAccents: 'test@example.com' }]
  const grouped = aggregateSearches(source)
  assert.equal(grouped.length, 2)
  assert.deepEqual(grouped[0], {
    day: new Date('2026-10-31'), queryNorm: 'armadura', searches: 2, emptyCount: 1, clickCount: 1,
  })
  assert.equal(grouped[1].queryNorm, '[omitida]')
  const archive = []
  const prisma = {
    searchEvent: { count: async () => 3, findMany: async () => source },
    $transaction: async callback => callback({
      searchEvent: { deleteMany: async () => ({ count: 3 }) },
      searchDaily: { upsert: async data => archive.push(data.create) },
    }),
  }
  await archiveSearchBatch(prisma, new Date(NOW), 1000)
  assert.deepEqual(archive, grouped)
})
