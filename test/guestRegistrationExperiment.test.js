import test from 'node:test'
import assert from 'node:assert/strict'
import { guestRegistrationExperiment } from '../src/services/guestRegistrationExperiment.service.js'
import { createCommerceReport } from '../src/controllers/commerceReports.controller.js'
import { buildCommerceRows } from '../src/services/commerceMetrics.service.js'

const at = hour => new Date(Date.parse('2026-04-01T05:00:00Z') + hour * 3600000)
const period = { start: at(0), end: at(24), now: at(180) }
const context = { anonId: 'visitor-1', sessionId: 'session-1', journeyId: 'journey-1' }
const view = (hour, extra = {}) => ({
  ...context, occurredAt: at(hour), eventName: 'guest_registration_view', surface: 'detail',
  reason: 'guest_a_v1', userId: null, assetId: 33, ...extra,
})
const inline = (hour, extra = {}) => view(hour, { reason: 'guest_inline_v2', ...extra })
const start = (hour, extra = {}) => view(hour, { eventName: 'registration_started', reason: 'google', ...extra })
const signup = (hour, extra = {}) => ({
  ...context, id: 1, createdAt: at(hour), roleId: 1, intentAssetId: 33, ...extra,
})
const payment = (hour, extra = {}) => ({
  id: 5, userId: 1, createdAt: at(hour), provider: 'PAYPAL', externalOrderId: 'receipt',
  status: 'COMPLETED', amount: 18, ...extra,
})
const empty = variant => ({
  ...(variant ? { variant } : {}), visitors: 0, starts: 0, registrations: 0, buyers: 0,
  matureVisitors: 0, matureStarts: 0, matureRegistrations: 0, matureBuyers: 0,
})

// Doble de Prisma limitado a los filtros del informe. No se conecta a una base de datos.
function matches(row, where) {
  return Object.entries(where).every(([key, value]) => {
    if (key === 'AND') return value.every(filter => matches(row, filter))
    if (key === 'OR') return value.some(filter => matches(row, filter))
    const field = row[key] ?? null
    if (value === null || typeof value !== 'object') return field === value
    return Object.entries(value).every(([op, target]) => {
      if (op === 'not') return field !== target
      if (op === 'in') return target.includes(field)
      if (op === 'gte') return field >= target
      if (op === 'gt') return field > target
      if (op === 'lt') return field < target
      assert.fail(op)
    })
  })
}

function mockDb(events, users = [], payments = []) {
  const filter = rows => async ({ where }) => rows.filter(row => matches(row, where))
  return {
    commerceEvent: {
      findMany: filter([...events].sort((a, b) => a.occurredAt - b.occurredAt)),
      groupBy: filter(events),
    },
    user: { findMany: filter(users) },
    payment: { findMany: filter(payments) },
  }
}

async function report(events, users = [], payments = [], range = period) {
  return guestRegistrationExperiment(mockDb(events, users, payments), range)
}

test('el informe administrativo conecta las señales aceptadas con altas y pagos sin exponer identificadores', async () => {
  const events = buildCommerceRows([
    { ...view(1), eventId: 'exposure_01' }, { ...view(2), eventId: 'exposure_02' },
    { ...start(3, { surface: 'register', reason: 'email' }), eventId: 'started_001' },
  ].map(event => ({ ...event, occurredAt: event.occurredAt.toISOString() })), {}, {
    domain: 'stlgratis.com', userId: null, now: +at(4),
  })
  const db = mockDb(events, [signup(4)], [payment(30)])
  const handler = createCommerceReport(db, { clock: () => at(180) })
  const query = { tab: 'guest-registration', period: 'custom', from: '2026-04-01', to: '2026-04-01' }
  const response = await handler({ query }, {
    set(name, value) { assert.equal(name, 'Cache-Control'); assert.match(value, /no-store/) },
    json: body => body,
  })
  assert.equal(response.tab, query.tab)
  assert.deepEqual(response.data, { windowDays: 7, inline: empty(), variants: [
    { variant: 'A', visitors: 1, starts: 1, registrations: 1, buyers: 1,
      matureVisitors: 1, matureStarts: 1, matureRegistrations: 1, matureBuyers: 1 }, empty('B'),
  ] })
})

test('el rango selecciona primeras vistas, conserva la variante y admite otra ficha después del cierre', async () => {
  const other = { sessionId: 'session-2', journeyId: 'journey-2' }
  const b = { anonId: 'visitor-2', reason: 'guest_b_v1' }
  const events = [
    view(-1, { anonId: 'returning' }), view(2, { anonId: 'returning' }),
    view(0), view(4), view(8, { reason: 'guest_b_v1' }), view(20, b),
    view(24, { anonId: 'too-late' }), view(25, { ...other, assetId: 75 }),
    start(26, { ...other, assetId: 75 }), start(27, { ...other, assetId: 75, surface: 'register', reason: 'email' }),
    start(21, { anonId: b.anonId }),
  ]
  const users = [signup(28, { ...other, intentAssetId: 75 }), signup(25, { anonId: b.anonId, id: 2 })]
  const result = await report(events, users, [payment(35), payment(40, { id: 7 }), payment(55, { id: 8, userId: 2, externalOrderId: 'new' })])
  assert.deepEqual(result, { windowDays: 7, inline: empty(), variants: [
    { variant: 'A', visitors: 1, starts: 1, registrations: 1, buyers: 1,
      matureVisitors: 1, matureStarts: 1, matureRegistrations: 1, matureBuyers: 1 },
    { ...empty('B'), visitors: 1, starts: 1, registrations: 1, buyers: 1 },
  ] })
})

test('el formulario en ficha atribuye correo, alta y compra sin duplicarlos en el experimento anterior', async () => {
  const result = await report([
    view(0), inline(20), inline(21), start(22, { reason: 'email' }),
  ], [signup(23)], [payment(30)])
  assert.deepEqual(result, {
    windowDays: 7,
    variants: [{ ...empty('A'), visitors: 1, matureVisitors: 1 }, empty('B')],
    inline: { ...empty(), visitors: 1, starts: 1, registrations: 1, buyers: 1 },
  })
})

test('la primera exposición de cada formato se filtra independientemente del historial del otro', async () => {
  const result = await report([
    view(-2), view(0), inline(1), start(2),
    inline(-1, { anonId: 'other' }), inline(1, { anonId: 'other' }),
    view(2, { anonId: 'other', reason: 'guest_b_v1' }), start(3, { anonId: 'other', surface: 'register', reason: 'email' }),
  ], [signup(3)], [payment(4)])
  assert.deepEqual(result.variants, [empty('A'), { ...empty('B'), visitors: 1, starts: 1, matureVisitors: 1, matureStarts: 1 }])
  assert.deepEqual(result.inline, {
    visitors: 1, starts: 1, registrations: 1, buyers: 1,
    matureVisitors: 1, matureStarts: 1, matureRegistrations: 1, matureBuyers: 1,
  })
})

test('un cambio posterior al cierre no traslada el alta al formato anterior', async () => {
  const events = [view(0), start(2), inline(25), start(26, { reason: 'email' })]
  const result = await report(events, [signup(27)], [payment(28)])
  assert.deepEqual(result.variants[0], { ...empty('A'), visitors: 1, starts: 1, matureVisitors: 1, matureStarts: 1 })
  assert.deepEqual(result.inline, empty())
  const next = await report(events, [signup(27)], [payment(28)], { ...period, start: at(24), end: at(48) })
  assert.deepEqual(next.variants, [empty('A'), empty('B')])
  assert.deepEqual(next.inline, { ...empty(), visitors: 1, starts: 1, registrations: 1, buyers: 1 })
})

test('la ficha conserva el plazo de siete días y solo atribuye inicios en el mismo modelo y recorrido', async () => {
  const result = await report([
    inline(1), start(2, { surface: 'register' }), start(3, { assetId: 34 }),
    start(4, { reason: 'email', journeyId: 'other' }), inline(168), start(169, { reason: 'email' }),
  ], [signup(169)], [payment(170)])
  assert.deepEqual(result.inline, { ...empty(), visitors: 1, matureVisitors: 1 })
  assert.deepEqual(result.variants, [empty('A'), empty('B')])
})

test('ignora vistas incompletas, cuentas ya identificadas, modelos de QA y versiones ajenas', async () => {
  const invalid = [
    { userId: 123 }, { anonId: null }, { sessionId: null }, { journeyId: null },
    { reason: 'guest_b_v2' }, { surface: 'register' }, { assetId: null },
    { assetId: 2147483647 }, { intentAssetId: 2147483647 }, { originAssetId: 2147483647 },
  ]
  const result = await report(invalid.flatMap(fields => [view(1, fields), inline(1, fields)]))
  assert.deepEqual(result.variants, [empty('A'), empty('B')])
  assert.deepEqual(result.inline, empty())
})

test('solo atribuye inicios y altas reales tras ver el modelo en esa sesión y recorrido', async () => {
  const unrelated = [{ anonId: 'another' }, { sessionId: 'session-2' }, { journeyId: 'journey-2' }, { originAssetId: 2147483647 }]
  const events = [
    view(2), start(1), ...unrelated.map(row => start(3, row)), start(3, { assetId: 85 }),
    start(3, { eventName: 'login_completed' }), start(3, { eventName: 'registration_completed' }),
    start(3, { surface: 'login' }), start(3, { reason: 'email', surface: 'detail' }),
    view(4, { reason: 'guest_b_v1', assetId: 77 }), start(6, { assetId: 77 }),
  ]
  const users = [
    signup(1), signup(3, { roleId: 2 }), signup(3, { intentAssetId: 85 }),
    signup(5, { intentAssetId: null }), signup(6, { intentAssetId: 77 }), ...unrelated.map(row => signup(3, row)),
  ]
  const result = await report(events, users, [payment(10)])
  assert.deepEqual(result.variants[0], { ...empty('A'), visitors: 1, matureVisitors: 1 })
})

test('un intento que termina en inicio de sesión no crea una cuenta ni atribuye el pago de esa cuenta', async () => {
  const result = await report([view(2), start(3), start(4, { eventName: 'login_completed' })], [signup(-2)], [payment(5)])
  assert.deepEqual(result.variants[0], { ...empty('A'), visitors: 1, starts: 1, matureVisitors: 1, matureStarts: 1 })
})

test('el corte de siete días es exclusivo y reabrir no extiende la ventana', async () => {
  const events = [view(0), view(167), start(168)]
  const result = await report(events, [signup(168)], [payment(169)], { ...period, now: at(168) })
  assert.deepEqual(result.variants[0], { ...empty('A'), visitors: 1, matureVisitors: 1 })
  const late = await report(events, [signup(168)], [payment(169)])
  assert.deepEqual(late.variants, result.variants)
  const recent = await report([view(0), start(7)], [signup(8)], [payment(9)], { ...period, now: at(6) })
  assert.deepEqual(recent.variants[0], { ...empty('A'), visitors: 1 })
})

test('sin evento de inicio se conserva el alta, pero solo un cobro válido y no ambiguo cuenta como compra', async () => {
  const cases = [
    [payment(1)], [payment(168)], [payment(8, { amount: 0 })], [payment(6, { status: 'PENDING' })],
    [payment(3, { rawResponse: { live_mode: false } })],
    [payment(4, { rawResponse: { links: [{ href: 'https://api.sandbox.paypal.com/v2/' }] } })],
    [payment(4, { rawResponse: { date_approved: at(170).toISOString() } })],
    [payment(3), payment(6, { id: 6, userId: 2 })],
  ]
  for (const receipts of cases) {
    const result = await report([view(0)], [signup(2)], receipts)
    assert.deepEqual(result.variants[0], {
      ...empty('A'), visitors: 1, registrations: 1, matureVisitors: 1, matureRegistrations: 1,
    })
  }
})
