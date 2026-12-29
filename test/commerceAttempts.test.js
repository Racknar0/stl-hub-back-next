import test from 'node:test';
import assert from 'node:assert/strict';
import { createPaymentAttempt, missingAttemptContext, updateAttempt } from '../src/utils/paymentAttempts.js';

const prisma = {
  user: { findUnique: async () => ({ roleId: 1 }) },
  paymentAttempt: {
    create: async ({ data }) => ({ id: 100, ...data }),
    update: async ({ data, where }) => ({ ...where, ...data }),
  },
};

for (const provider of ['PAYPAL', 'MERCADOPAGO']) {
  test(provider + ' vincula el modelo, el reel y la sesión al intento desde el primer POST', async () => {
    const req = {
      headers: { cookie: 'mkt_anon_id=visitante-123; mkt_session_id=sesion-123' },
      body: {
        journeyId: 'recorrido-123', originAssetId: 17, intentAssetId: 45,
        tracking: { utm_campaign: 'reel_88' },
        userId: 99, amount: 1, status: 'APPROVED', paymentId: 1,
      },
    };
    const attempt = await createPaymentAttempt(prisma, { req, provider, planId: '1m', userId: 9 });
    assert.equal(attempt.userId, 9);
    assert.equal(attempt.status, 'STARTED');
    assert.equal(attempt.amount, undefined);
    assert.equal(attempt.paymentId, undefined);
    assert.equal(attempt.anonId, 'visitante-123');
    assert.equal(attempt.sessionId, 'sesion-123');
    assert.equal(attempt.journeyId, 'recorrido-123');
    assert.equal(attempt.originAssetId, 17);
    assert.equal(attempt.intentAssetId, 45);
    assert.equal(attempt.reelId, 88);
    const confirmed = await updateAttempt(prisma, attempt, {
      paymentId: 333, status: 'APPROVED', fromProvider: true,
    });
    assert.equal(confirmed.id, attempt.id);
    assert.equal(confirmed.paymentId, 333);
  });
}

test('la orden completa solo los campos ausentes del intento inicial', () => {
  const attempt = { intentAssetId: 7, anonId: 'previo-123' };
  const req = { body: { intentAssetId: 99, anonId: 'nuevo-123', sessionId: 'sesion-222', originAssetId: 4 } };
  assert.deepEqual(missingAttemptContext(attempt, req), { sessionId: 'sesion-222', originAssetId: 4 });
  assert.deepEqual(missingAttemptContext(attempt, {}), {});
});

test('los datos de atribución mal formados se ignoran y permiten continuar', async () => {
  const req = { body: { journeyId: 'a'.repeat(1000), originAssetId: -1, intentAssetId: 1e14, reelId: 0 } };
  const attempt = await createPaymentAttempt(prisma, { req, provider: 'PAYPAL', planId: '1m', userId: 9 });
  assert.equal(attempt.status, 'STARTED');
  for (const key of ['journeyId', 'originAssetId', 'intentAssetId', 'reelId']) assert.equal(attempt[key], undefined);
});
