import test from 'node:test';
import assert from 'node:assert/strict';
import { createExpenseHandlers } from '../src/controllers/expenses.controller.js';

function setup() {
  let rows = [];
  let nextId = 1;
  const table = {
    findMany: async () => rows.map((r) => ({ ...r })),
    findUnique: async ({ where }) => { const row = rows.find((r) => r.id === where.id); return row ? { ...row } : null; },
    create: async ({ data }) => { const row = { endMonth: null, ...data, id: nextId++ }; rows.push(row); return row; },
    update: async ({ where, data }) => Object.assign(rows.find((r) => r.id === where.id), data),
    delete: async ({ where }) => { rows = rows.filter((r) => r.id !== where.id); },
  };
  const db = { monthlyExpense: table, $transaction: (ops) => Promise.all(ops) };
  const toCop = async ({ amount, currency }) => ({ amountCop: currency === 'USD' ? amount * 4000 : amount });
  const h = createExpenseHandlers({ db, toCop });
  const call = async (fn, req) => {
    const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
    await h[fn]({ params: {}, query: {}, body: {}, ...req }, res);
    return res;
  };
  // Total que cubre cada mes, como lo calcula el panel
  const total = (m) => rows.filter((e) => (e.recurring
    ? e.startMonth <= m && (!e.endMonth || e.endMonth >= m) : e.startMonth === m)).reduce((s, e) => s + e.amountCop, 0);
  return { call, total, rows: () => rows };
}

const hosting = { name: 'Hosting', amount: 60000, currency: 'COP', month: '2026-10', recurring: true };

test('un gasto fijo cuenta desde su mes y uno puntual solo en el suyo', async () => {
  const { call, total } = setup();
  assert.equal((await call('create', { body: hosting })).code, 201);
  await call('create', { body: { name: 'Saldo IA', amount: 10, currency: 'USD', month: '2026-12' } });
  assert.deepEqual(['2026-09', '2026-10', '2026-12', '2027-01'].map(total), [0, 60000, 100000, 60000]);
});

test('cambiar el valor de un fijo no altera los meses anteriores', async () => {
  const { call, total } = setup();
  const { body } = await call('create', { body: hosting });
  await call('update', { params: { id: String(body.id) }, body: { ...hosting, amount: 80000, month: '2027-01' } });
  assert.deepEqual(['2026-10', '2026-12', '2027-01', '2027-02'].map(total), [60000, 60000, 80000, 80000]);
});

test('corregirlo en su primer mes cambia la misma fila', async () => {
  const { call, rows } = setup();
  const { body } = await call('create', { body: hosting });
  await call('update', { params: { id: String(body.id) }, body: { ...hosting, amount: 50000 } });
  assert.equal(rows().length, 1);
  assert.equal(rows()[0].amountCop, 50000);
});

test('quitar un fijo lo detiene desde ese mes; quitar uno puntual lo borra', async () => {
  const { call, total, rows } = setup();
  const fixed = await call('create', { body: hosting });
  const once = await call('create', { body: { ...hosting, recurring: false, month: '2026-12' } });
  await call('remove', { params: { id: String(fixed.body.id) }, query: { month: '2026-12' } });
  await call('remove', { params: { id: String(once.body.id) }, query: { month: '2026-12' } });
  assert.deepEqual(['2026-11', '2026-12'].map(total), [60000, 0]);
  assert.equal(rows().length, 1);
});

test('rechaza datos no válidos', async () => {
  const { call, rows } = setup();
  for (const bad of [{ name: ' ' }, { amount: 0 }, { amount: 'x' }, { currency: 'EUR' }, { month: '2026-13' }, { amount: 1e12 }]) {
    assert.equal((await call('create', { body: { ...hosting, ...bad } })).code, 400);
  }
  assert.equal((await call('update', { params: { id: '99' }, body: hosting })).code, 404);
  assert.equal(rows().length, 0);
});
