import test from 'node:test'
import assert from 'node:assert/strict'
import { getConversionContext } from '../src/utils/commerce.js'
import { createPaymentAttempt, missingAttemptContext } from '../src/utils/paymentAttempts.js'

const body = { journeyId: 'journey_123', sessionId: 'session_123', originAssetId: 8, intentAssetId: 4 }
const req = { body: { ...body, intentAssetSlug: 'modelo-2' } }
const asset = { id: 20, slug: 'modelo-2', status: 'PUBLISHED' }
const demo = (result = asset) => ({ asset: { findUnique: async () => result } })

test('alta y pago con ficha explícita reemplazan la intención anterior y preservan el origen', async () => {
  const context = await getConversionContext(demo(), req)
  assert.equal(context.originAssetId, 8)
  assert.equal(context.intentAssetId, 20)
  assert.equal(context.intentAssetSlug, undefined)
  const db = { ...demo(), user: { findUnique: async () => ({ roleId: 1 }) },
    paymentAttempt: { create: async ({ data }) => data } }
  const attempt = await createPaymentAttempt(db, { req, userId: 11, planId: '3m', provider: 'PAYPAL' })
  assert.equal(attempt.intentAssetId, 20)
  assert.equal(attempt.userId, 11)
  assert.equal(attempt.status, 'STARTED')
  assert.equal(missingAttemptContext(attempt, { body }).intentAssetId, undefined)
})

test('compras genéricas, fichas inválidas y fallos del catálogo no heredan otro modelo', async () => {
  for (const intentAssetSlug of [null, 'https://example.org', 'uno?x=2', 'a/b', '']) {
    const request = { body: { ...body, intentAssetSlug } }
    assert.equal((await getConversionContext(demo(), request)).intentAssetId, null)
    assert.equal(missingAttemptContext(null, request).intentAssetId, undefined)
  }
  for (const result of [null, { ...asset, slug: 'distinto' }, { ...asset, status: 'DRAFT' }, { ...asset, id: 2147483647 }]) {
    assert.equal((await getConversionContext(demo(result), req)).intentAssetId, null)
  }
  const offline = { asset: { findUnique() { throw new Error('offline') } } }
  assert.equal((await getConversionContext(offline, req)).intentAssetId, null)
  assert.equal((await getConversionContext(demo(), { body })).intentAssetId, 4)
})

test('DNT, GPC o un recorrido ausente evitan consultar la ficha', async () => {
  let queries = 0
  const db = { asset: { findUnique() { queries++ } } }
  for (const headers of [{ dnt: '1' }, { 'sec-gpc': '1' }]) {
    assert.deepEqual(await getConversionContext(db, { ...req, headers }), {})
  }
  await getConversionContext(db, { body: { ...req.body, journeyId: null } })
  assert.equal(queries, 0)
})
