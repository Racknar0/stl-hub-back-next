import test from 'node:test';
import assert from 'node:assert/strict';
import { createPaymentAttempt, isAdminUser } from '../src/utils/paymentAttempts.js';

// Prisma falso: usuario 1 es cliente (roleId 1), usuario 2 es admin (roleId 2)
function fakePrisma() {
  const created = [];
  return {
    created,
    user: { findUnique: async ({ where }) => ({ 1: { roleId: 1 }, 2: { roleId: 2 } })[where.id] || null },
    paymentAttempt: { create: async ({ data }) => { created.push(data); return { id: created.length, ...data }; } },
  };
}

test('isAdminUser solo es true para roleId 2', async () => {
  const prisma = fakePrisma();
  assert.equal(await isAdminUser(prisma, 2), true);
  assert.equal(await isAdminUser(prisma, 1), false);
  assert.equal(await isAdminUser(prisma, null), false);
});

test('los intentos de pago del admin no se guardan', async () => {
  const prisma = fakePrisma();
  assert.equal(await createPaymentAttempt(prisma, { userId: 2, provider: 'PAYPAL', planId: '1m' }), null);
  assert.equal(prisma.created.length, 0);
  const attempt = await createPaymentAttempt(prisma, { userId: 1, provider: 'PAYPAL', planId: '1m' });
  assert.equal(attempt.userId, 1);
  assert.equal(prisma.created.length, 1);
});
