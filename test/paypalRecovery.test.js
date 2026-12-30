import test from 'node:test'
import assert from 'node:assert/strict'
import { createCommerceReport } from '../src/controllers/commerceReports.controller.js'
import { applyClientStatus } from '../src/controllers/paymentAttempts.controller.js'
import { linkPayPalRecovery, paypalRecoveryReport, validRecoverySignal } from '../src/services/paypalRecovery.service.js'
import { toCopAmountFromPayment } from '../src/utils/paymentCurrency.js'

const hour = offset => new Date(+new Date('2026-11-01T05:00:00Z') + offset * 3600000)
const range = { start: hour(0), end: hour(24) }
const empty = {
  recoveredSales: 0, retriedSales: 0, switchedSales: 0, grossUsd: 0, grossCop: 0, verifiedOrders: 0,
}
const source = {
  id: 1, userId: 10, provider: 'PAYPAL', planId: '3m', intentAssetId: 5, createdAt: hour(-1),
  externalCheckoutId: 'ORIGINAL', status: 'CANCELLED', events: [{ detail: 'cancelled' }],
}
const link = { type: 'paypal_recovery_linked', source: 'server', data: { recoveryFromAttemptId: 1 } }
const confirmation = { type: 'paypal_recovery_confirmed', source: 'server', status: 'APPROVED', data: { paymentId: 3 } }
const attempt = {
  ...source, id: 2, createdAt: hour(0), paidAt: hour(1), externalCheckoutId: 'RETRY', status: 'APPROVED',
  paymentId: 3, events: [link],
}
const receipt = {
  id: 3, userId: 10, user: { roleId: 1 }, planType: '3m', provider: 'PAYPAL', externalOrderId: 'RETRY',
  status: 'COMPLETED', amount: 18, currency: 'USD', createdAt: hour(1),
  rawResponse: { stlHubCurrency: { amountCop: 70100 } },
}

function fakeDb({ attempts = [attempt], payments = [receipt], sources = [source] } = {}) {
  return {
    paymentAttempt: {
      findUnique: async ({ where }) => sources.find(row => row.id === where.id),
      findMany: async ({ where, select }) => {
        if (where.id) return sources.filter(row => where.id.in.includes(row.id))
        const filter = select.events.where
        assert.deepEqual(filter, where.events.some)
        return attempts
          .filter(a => a.status === where.status && a.paidAt >= where.paidAt.gte && a.paidAt < where.paidAt.lt &&
            a.paymentId !== where.paymentId.not && where.provider.in.includes(a.provider))
          .map(a => ({ ...a, events: a.events.filter(e => e.source === filter.source && filter.type.in.includes(e.type)) }))
          .filter(a => a.events.length)
      },
    },
    paymentAttemptEvent: { create: async ({ data }) => data },
    payment: { findMany: async ({ where }) => payments.filter(row => where.externalOrderId.in.includes(row.externalOrderId)) },
  }
}

test('solo acepta motivos acotados para la vista de PayPal y no permite simular enlaces o verificaciones', () => {
  for (const detail of ['cancelled', 'error', 'declined', 'review', 'pending']) {
    assert.equal(validRecoverySignal('PAYPAL', 'paypal_recovery_view', detail), true)
  }
  assert.equal(validRecoverySignal('PAYPAL', 'paypal_recovery_check', null), true)
  assert.equal(validRecoverySignal('MERCADOPAGO', 'paypal_recovery_view', 'error'), false)
  assert.equal(validRecoverySignal('PAYPAL', 'paypal_recovery_view', 'otro'), false)
  assert.equal(validRecoverySignal('PAYPAL', link.type, 'error'), false)
  assert.equal(validRecoverySignal('PAYPAL', confirmation.type, 'review'), false)
})

test('un aviso de cierre tardío no cambia una orden que ya vio la pasarela', async () => {
  for (const current of ['REDIRECTED', 'REJECTED', 'PENDING', 'APPROVED', 'DISPUTED', 'REFUNDED', 'CHARGED_BACK']) {
    const order = { id: 5, status: current }
    const db = { paymentAttempt: { updateMany: async ({ where, data }) => {
      assert.equal(where.id, 5)
      if (where.status.in.includes(order.status)) Object.assign(order, data)
      return { count: Number(order.status !== current) }
    } } }
    await applyClientStatus(db, { id: 5, status: 'REDIRECTED' }, 'CANCELLED')
    assert.equal(order.status, current === 'REDIRECTED' ? 'CANCELLED' : current)
  }
})

test('vincula solo un reintento explícito del mismo usuario y plan en 24 horas', async () => {
  const next = { ...attempt, paidAt: null, paymentId: null, status: 'STARTED' }
  const db = fakeDb()
  const result = await linkPayPalRecovery(db, next, '1')
  assert.equal(result.attemptId, next.id)
  assert.equal(result.type, link.type)
  assert.equal(result.source, 'server')
  assert.deepEqual(result.data, link.data)
  const switchPlan = { ...next, provider: 'MERCADOPAGO', createdAt: hour(23) }
  assert.equal((await linkPayPalRecovery(db, switchPlan, 1)).detail, 'switch')
  const invalid = [
    { provider: 'MERCADOPAGO' }, { userId: null }, { userId: 11 }, { planId: '6m' },
    { createdAt: hour(-25) }, { createdAt: hour(2) }, { intentAssetId: 90 }, { paymentId: 1 },
    { paidAt: hour(-1) }, { status: 'PENDING' }, { status: 'APPROVED' }, { status: 'REFUNDED' },
    { status: 'STARTED', events: [] }, { events: [{ detail: 'pending' }] }, { events: [{ detail: 'review' }] },
  ]
  for (const changed of invalid) {
    assert.equal(await linkPayPalRecovery(fakeDb({ sources: [{ ...source, ...changed }] }), next, 1), undefined)
  }
  for (const id of [null, '01', '1.0', [], true, -1, 0, 1.1, 2, 3]) {
    assert.equal(await linkPayPalRecovery(db, next, id), undefined)
  }
  db.paymentAttempt.findUnique = async () => { throw new Error('offline') }
  assert.equal(await linkPayPalRecovery(db, next, 1), undefined)
})

test('el informe comercial deduplica cobros por pasarela y orden, usa paidAt y separa las verificaciones', async () => {
  const attempts = [
    { ...attempt, events: [link, confirmation] },
    { ...attempt, id: 7, provider: 'MERCADOPAGO', externalPaymentId: 'MP1', paymentId: 4, paidAt: hour(0) },
    { ...attempt, id: 9, externalCheckoutId: 'CHECK', paymentId: 5, events: [{ ...confirmation, data: { paymentId: 5 } }] },
  ]
  const payments = [
    receipt, { ...receipt, id: 8 },
    { ...receipt, id: 4, provider: 'MERCADOPAGO', externalOrderId: 'MP1', currency: 'COP',
      amount: 74000, createdAt: hour(-1) },
    { ...receipt, id: 5, externalOrderId: 'CHECK' },
  ]
  const handler = createCommerceReport(fakeDb({ attempts, payments }), { clock: () => hour(26) })
  const query = { tab: 'paypal-recovery', period: 'custom', from: '2026-11-01', to: '2026-11-01' }
  const response = await handler({ query }, {
    set(key, value) { assert.equal(key, 'Cache-Control'); assert.match(value, /no-store/) },
    json: body => body,
  })
  assert.equal(response.tab, 'paypal-recovery')
  const fx = toCopAmountFromPayment({ amount: 1, currency: 'USD' })
  assert.deepEqual(response.data, {
    recoveredSales: 2, retriedSales: 1, switchedSales: 1, grossUsd: Math.round((18 + 74000 / fx) * 100) / 100,
    grossCop: 144100, verifiedOrders: 1,
  })
})

test('no hay venta recuperada por coincidencia de fechas, señales del navegador, pago ambiguo o prueba', async () => {
  const cases = [
    { events: [] }, { events: [{ ...link, source: 'client' }] }, { events: [{ type: 'paypal_recovery_check', source: 'client' }] },
    { events: [{ ...confirmation, data: { paymentId: 9 } }] }, { events: [link, link] }, { paymentId: 6 },
    { paidAt: hour(24) }, { paidAt: hour(-1) }, { userId: 20 }, { planId: '6m' }, { externalCheckoutId: 'DIFFERENT' },
    { status: 'PENDING' }, { status: 'REFUNDED' }, { originAssetId: 2147483647 },
  ]
  for (const changed of cases) {
    assert.deepEqual(await paypalRecoveryReport(fakeDb({ attempts: [{ ...attempt, ...changed }] }), range), empty)
  }
  for (const changed of [
    { status: 'PENDING' }, { amount: 0 }, { user: { roleId: 2 } }, { planType: '6m' },
    { rawResponse: { live_mode: false } }, { rawResponse: { links: [{ href: 'https://api.sandbox.paypal.com/v2/' }] } },
  ]) {
    assert.deepEqual(await paypalRecoveryReport(fakeDb({ payments: [{ ...receipt, ...changed }] }), range), empty)
  }
  for (const data of [
    { sources: [] }, { sources: [{ ...source, status: 'APPROVED', paymentId: 11 }] },
    { attempts: [attempt, { ...attempt, id: 5 }] }, { payments: [receipt, { ...receipt, id: 7, userId: 94 }] },
    { payments: [receipt, { ...receipt, id: 7, amount: 20 }] },
  ]) {
    assert.deepEqual(await paypalRecoveryReport(fakeDb(data), range), empty)
  }
})
