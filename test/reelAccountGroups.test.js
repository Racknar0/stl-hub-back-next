import test from 'node:test';
import assert from 'node:assert/strict';
import { accountGroup, accountVariantIndex, buildThreadsTargets } from '../src/utils/reelAccountGroups.js';

const accounts = [
  { id: 'dragon', username: 'stlgratis_', legacyResultKey: true },
  { id: 'free', username: 'stlfree_', legacyResultKey: false },
  { id: 'premium', username: 'stlpremium_', legacyResultKey: false },
];

test('cada combo comparte variante aunque Facebook e Instagram tengan nombres distintos', () => {
  for (const [name, username] of [['Stlgratis', 'stlgratis__'], ['Stlfree', 'stlfree_'], ['Stlpremium', 'stlpremium_']]) {
    assert.deepEqual(accountGroup({ name }), accountGroup({ username }));
  }
  assert.deepEqual(accountGroup({ username: 'stlgratis_' }), accountGroup({ username: 'stlgratis__' }));
  assert.equal(accountGroup({ username: 'otra_cuenta' }), null);
});

test('seleccionar solo Premium conserva su variante, independientemente del orden de las cuentas', () => {
  const premium = accounts[2];
  assert.equal(accountVariantIndex(premium, 0), 2);
  assert.equal(accountVariantIndex({ name: 'Stlpremium' }, 1), 2);
  assert.equal(accountVariantIndex({ name: 'Otra marca' }, 3), 3);
  assert.equal(buildThreadsTargets([premium, accounts[0], accounts[1]], {}).find(t => t.accountId === 'premium').channelIndex, 2);
});

test('reel nuevo separa los tres destinos y conserva la clave histórica de la cuenta original', () => {
  const targets = buildThreadsTargets(accounts, { caption: 'Base' });
  assert.deepEqual(targets.map(t => t.key), ['threads', 'threads:free', 'threads:premium']);
  assert.deepEqual(targets.map(t => t.channelIndex), [0, 1, 2]);
  assert.deepEqual(targets.map(t => t.delayMin), [0, 60, 180]);
});

test('reintentar después de añadir una cuenta no amplía los destinos del intento guardado', () => {
  const targets = buildThreadsTargets(accounts.slice(0, 2), {});
  const snapshot = targets.map(({ key, accountId, username, channelIndex }) => ({ key, accountId, username, channelIndex }));
  const retried = buildThreadsTargets(accounts, { results: { _threadsTargets: JSON.parse(JSON.stringify(snapshot)) } });
  assert.deepEqual(retried.map(t => t.accountId), ['dragon', 'free']);
  assert.equal(retried.some(t => t.accountId === 'premium'), false);
});

test('un reel antiguo publicado en threads no se replica a cuentas recién conectadas', () => {
  const targets = buildThreadsTargets(accounts, { results: { threads: { id: 'published-1' } } });
  assert.equal(targets.length, 1);
  assert.equal(targets[0].key, 'threads');
  assert.equal(targets[0].accountId, 'dragon');
});

test('añadir Threads manualmente amplía destinos sin duplicar la cuenta que ya publicó', () => {
  const post = { results: { threads: { id: 'published-1' } } };
  const targets = buildThreadsTargets(accounts, post, [], { expand: true });
  assert.deepEqual(targets.map(t => t.key), ['threads', 'threads:free', 'threads:premium']);
  assert.equal(targets.filter(t => t.accountId === 'dragon').length, 1);
});

test('desconectar la original no atribuye su publicación antigua a otra cuenta', () => {
  const targets = buildThreadsTargets(accounts.slice(1), { results: { threads: { id: 'published-1' } } });
  assert.equal(targets.length, 1);
  assert.equal(targets[0].accountId, undefined);
  assert.equal(targets[0].key, 'threads');
  const fresh = buildThreadsTargets(accounts.slice(1), {});
  assert.deepEqual(fresh.map(t => t.key), ['threads:free', 'threads:premium']);
});

test('un destino en espera conserva identidad y variante incluso al desconectar su cuenta', () => {
  const pending = { key: 'threads:premium', accountId: 'premium', username: 'stlpremium_', channelIndex: 2 };
  const [target] = buildThreadsTargets(accounts.slice(0, 2), { results: { _threadsTargets: [pending] } });
  assert.equal(target.accountId, 'premium');
  assert.equal(target.channelIndex, 2);
  assert.equal(target.key, 'threads:premium');
});

test('Threads toma el caption de su Instagram por grupo, aunque ese Instagram no se haya elegido para publicar', () => {
  const instagram = [{ id: 'ig-premium', username: 'stlpremium_' }, { id: 'ig-free', username: 'stlfree_' }];
  const post = { caption: 'Base', instagramAccounts: [], instagramVariants: { 'ig-free': { caption: 'Texto Free' }, 'ig-premium': { caption: 'Texto Premium' } } };
  const targets = buildThreadsTargets(accounts, post, instagram);
  assert.deepEqual(targets.map(t => t.caption), ['Base', 'Texto Free', 'Texto Premium']);
});
