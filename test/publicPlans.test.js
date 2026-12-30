import assert from 'node:assert/strict';
import test from 'node:test';
import { createPublicPlansHandler } from '../src/controllers/publicPlans.controller.js';
import { MemoryCache } from '../src/utils/memoryCache.js';

const prices = { '1m': '7.50', '3m': 18, '6m': '30', '12m': '45.00' };
const valid = { value: JSON.stringify(prices) };

function fixture() {
  const state = { setting: valid, reads: [], counts: 0, cache: new MemoryCache() };
  const database = {
    systemSetting: {
      async findUnique(args) {
        state.reads.push(args);
        if (state.setting instanceof Error) throw state.setting;
        return state.setting;
      },
    },
    asset: { async count() { state.counts++; return 4321; } },
  };
  const handler = createPublicPlansHandler(database, state.cache);
  state.get = () => handler({}, {
    code: 200, headers: {},
    set(name, value) { this.headers[name] = value; return this; },
    status(code) { this.code = code; return this; },
    json(body) { return { code: this.code, headers: this.headers, body }; },
  });
  return state;
}

test('planes públicos: conserva importes en USD, orden, ahorro, destacados y caché invalidable', async () => {
  const state = fixture();
  const reply = await state.get();
  assert.equal(reply.code, 200);
  assert.deepEqual(reply.body, {
    success: true,
    totalAssets: 4321,
    plans: [
      { id: '1m', name: '30', monthly: 7.5, total: 7.5, save: null, tag: null, highlight: false },
      { id: '3m', name: '90', monthly: 6, total: 18, save: { amount: '$5' }, tag: null, highlight: false },
      { id: '6m', name: '180', monthly: 5, total: 30, save: { amount: '$15' }, tag: 'recommended', highlight: true },
      { id: '12m', name: '365', monthly: 3.7, total: 45, save: { amount: '$46' }, tag: 'bestValue', highlight: false },
    ],
  });
  assert.deepEqual(await state.get(), reply);
  assert.deepEqual(state.reads, [{ where: { key: 'PLAN_PRICES' }, select: { value: true } }]);
  assert.equal(state.counts, 1);
  state.setting = { value: JSON.stringify({ '1m': '5.00', '3m': '10.00', '6m': '17.00', '12m': '25.00' }) };
  state.cache.invalidate('publicPlans');
  const updated = await state.get();
  assert.deepEqual(updated.body.plans.map(plan => plan.total), [5, 10, 17, 25]);
  assert.equal(updated.body.plans[3].monthly, 2.05);
  assert.equal(state.reads.length, 2);
});

test('planes públicos: un fallo de lectura devuelve 503 y permite recuperación inmediata sin invalidar', async t => {
  t.mock.method(console, 'warn', () => {});
  const state = fixture();
  state.setting = new Error('Fallo de lectura simulado');
  assert.deepEqual(await state.get(), {
    code: 503, headers: { 'Cache-Control': 'no-store' }, body: { success: false, error: 'plans_unavailable' },
  });
  assert.equal(state.cache.get('publicPlans'), undefined);
  assert.equal(state.counts, 0);
  state.setting = valid;
  assert.equal((await state.get()).body.plans[0].total, 7.5);
  assert.equal(state.reads.length, 2);
  assert.equal(state.counts, 1);
});

test('planes públicos: sin configuración completa y válida no se publica ni se almacena ningún precio', async t => {
  t.mock.method(console, 'warn', () => {});
  const state = fixture();
  const invalid = [null, {}, { value: null }, { value: '' }, { value: '  ' }, { value: '{' },
    { value: '{}' }, { value: 'null' }, { value: '[]' }, { value: 'true' }];
  for (const id of Object.keys(prices)) {
    for (const amount of [undefined, '', '  ', null, false, true, [], [10], {}, 0, '0.00', -1,
      '-1.30', 'Infinity', 'NaN', '0x10', '1e2', '8,25', '2.005', '9'.repeat(400)]) {
      invalid.push({ value: JSON.stringify({ ...prices, [id]: amount }) });
    }
  }
  // Un precio mensual que redondea a cero tampoco sirve para la tarjeta.
  invalid.push({ value: JSON.stringify({ ...prices, '12m': '0.01' }) });
  for (const setting of invalid) {
    state.setting = setting;
    const reply = await state.get();
    assert.equal(reply.code, 503, JSON.stringify(setting));
    assert.deepEqual(reply.body, { success: false, error: 'plans_unavailable' });
    assert.equal(state.cache.get('publicPlans'), undefined);
  }
  assert.equal(state.reads.length, invalid.length);
  assert.equal(state.counts, 0);
  state.setting = valid;
  assert.equal((await state.get()).code, 200);
  assert.equal(state.counts, 1);
});
