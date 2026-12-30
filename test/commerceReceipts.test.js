import test from 'node:test'
import assert from 'node:assert/strict'
import { receiptAttempts, uniqueReceipts } from '../src/utils/commerceReceipts.js'

const order = {
  id: 12, provider: 'PAYPAL', externalOrderId: 'Ab1', userId: 7, createdAt: new Date('2026-12-01T10:00Z'),
}

test('una orden conserva el pago más antiguo y todos los enlaces, incluso si se recibe desordenada', () => {
  const later = { ...order, id: 3, createdAt: new Date(+order.createdAt + 1) }
  const sameDate = { ...order, id: 13, provider: ' paypal ', externalOrderId: ' Ab1 ' }
  const receipts = uniqueReceipts([later, sameDate, order, sameDate])
  assert.equal(receipts.length, 1)
  assert.equal(receipts[0].id, order.id)
  assert.equal(receipts[0].ambiguousUser, false)
  assert.deepEqual([...receipts[0].paymentIds].sort((a, b) => a - b), [3, 12, 13])
  const attempts = [
    { paymentId: 3, journeyId: 'j1' }, { paymentId: 13, intentAssetId: 52 },
    { paymentId: null }, { paymentId: 15 },
  ]
  assert.deepEqual(receiptAttempts(receipts, attempts), [
    { paymentId: 12, journeyId: 'j1' }, { paymentId: 12, intentAssetId: 52 },
  ])
  assert.equal(attempts[0].paymentId, 3)
})

test('la referencia distingue proveedor y mayúsculas del pedido, y sin referencia se usa el id del pago', () => {
  const rows = [
    order, { ...order, id: 13, provider: 'MERCADOPAGO' }, { ...order, id: 14, externalOrderId: 'ab1' },
    { ...order, id: 15, externalOrderId: ' ' }, { ...order, id: 16, externalOrderId: null },
    { ...order, id: 17, provider: null }, { ...order, id: 18, provider: null },
  ]
  const receipts = uniqueReceipts([...rows, ...rows])
  assert.deepEqual(receipts.map(r => r.paymentIds), rows.map(r => [r.id]))
  assert.deepEqual(receiptAttempts([order], [{ paymentId: 12 }]), [{ paymentId: 12 }])
})

test('una orden compartida por distintas cuentas cuenta una sola vez y no se atribuye a ninguna de ellas', () => {
  const receipts = uniqueReceipts([
    { ...order, id: 13, userId: 8 }, order, { ...order, id: 14 },
    { ...order, id: 15, externalOrderId: 'otra' },
  ])
  assert.deepEqual(receipts.map(r => [r.id, r.ambiguousUser]), [[12, true], [15, false]])
  const attempts = [12, 13, 14, 15].map(paymentId => ({ paymentId }))
  assert.deepEqual(receiptAttempts(receipts, attempts), [{ paymentId: 15 }])
})
