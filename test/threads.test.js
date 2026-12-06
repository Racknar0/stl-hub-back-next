import test from 'node:test';
import assert from 'node:assert/strict';
import { createThreadsService } from '../src/services/threads.service.js';

process.env.THREADS_APP_ID = 'test-app';
process.env.THREADS_APP_SECRET = 'test-secret';
process.env.THREADS_REDIRECT_URI = 'https://example.test/api/reels/threads/callback';

const KEY = 'THREADS_ACCOUNTS';
const future = () => Date.now() + 30 * 86400000;
const account = (id, username, extra = {}) => ({ id, username, token: `private-${id}`, expiresAt: future(), legacyResultKey: false, ...extra });
const storeValue = accounts => JSON.stringify({ version: 1, legacyAssigned: true, accounts });
const legacy = () => ({ THREADS_TOKEN: 'private-1', THREADS_TOKEN_EXPIRES: String(future()), THREADS_ACCOUNT: JSON.stringify({ id: '1', username: 'stlgratis_', avatarUrl: 'https://example.test/avatar.jpg' }) });
const response = (data, ok = true) => ({ ok, status: ok ? 200 : 400, json: async () => data });

function memoryDb(initial = {}) {
  let values = new Map(Object.entries(initial));
  const stats = { commits: 0, writes: 0, conflicts: 0 };
  return {
    stats,
    snapshot: () => Object.fromEntries(values),
    async $transaction(action, options) {
      assert.equal(options.isolationLevel, 'Serializable');
      if (stats.conflicts > 0) {
        stats.conflicts--;
        throw Object.assign(new Error('conflicto de prueba'), { code: 'P2034' });
      }
      const draft = new Map(values);
      const tx = { systemSetting: {
        findMany: async ({ where }) => [...draft].filter(([key]) => where.key.in.includes(key)).map(([key, value]) => ({ key, value })),
        upsert: async ({ where, update, create }) => { stats.writes++; draft.set(where.key, draft.has(where.key) ? update.value : create.value); },
        deleteMany: async ({ where }) => { for (const key of where.key.in) draft.delete(key); },
      } };
      const result = await action(tx);
      values = draft;
      stats.commits++;
      return result;
    },
  };
}

function oauthFetch(profiles, calls = []) {
  return async (value, options = {}) => {
    const url = new URL(value);
    calls.push({ url, options });
    if (url.pathname === '/oauth/access_token') return response({ access_token: `short-${options.body.get('code')}` });
    if (url.pathname === '/access_token') return response({ access_token: `long-${url.searchParams.get('access_token').slice(6)}`, expires_in: 5184000 });
    if (url.pathname === '/v1.0/me') {
      const profile = profiles[url.searchParams.get('access_token').slice(5)];
      if (!profile) return response({ error: { message: 'perfil no encontrado' } }, false);
      return response(profile);
    }
    throw new Error(`Petición no esperada: ${url.pathname}`);
  };
}

const connect = (service, code) => service.handleCallback({ code, state: new URL(service.getAuthUrl()).searchParams.get('state') });

test('migra la conexión heredada de forma atómica y solo devuelve datos públicos', async () => {
  const db = memoryDb(legacy());
  const service = createThreadsService({ prisma: db, fetchImpl: () => { throw new Error('No debe haber red'); } });
  const status = await service.connectionStatus();
  assert.equal(status.accounts.length, 1);
  assert.equal(status.account.id, '1');
  assert.equal(status.account.legacyResultKey, true);
  assert.equal(status.account.username, 'stlgratis_');
  assert.ok(!JSON.stringify(status).includes('private-1'));
  assert.ok(!Object.hasOwn(status.account, 'token'));
  const saved = db.snapshot();
  assert.deepEqual(Object.keys(saved), [KEY]);
  assert.equal(JSON.parse(saved[KEY]).accounts[0].token, 'private-1');
  await service.listAccounts();
  assert.equal(db.stats.writes, 1, 'la lectura siguiente no reescribe la configuración');
});

test('una cuenta antigua inválida o almacén dañado no sobrescribe los tokens', async () => {
  for (const initial of [{ ...legacy(), THREADS_ACCOUNT: 'inválido' }, { [KEY]: 'no es json', ...legacy() }, { [KEY]: JSON.stringify({ version: 1, legacyAssigned: true, accounts: [account('1', 'a'), account('1', 'b')] }) }]) {
    const db = memoryDb(initial);
    const service = createThreadsService({ prisma: db });
    await assert.rejects(service.listAccounts());
    assert.deepEqual(db.snapshot(), initial);
    assert.equal(db.stats.writes, 0);
  }
});

test('altas concurrentes añaden cuentas y reconectar la misma conserva las demás', async () => {
  const db = memoryDb(legacy());
  const service = createThreadsService({ prisma: db, fetchImpl: oauthFetch({ free: { id: '2', username: 'stlfree_' }, premium: { id: '3', username: 'stlpremium_' }, freeAgain: { id: '2', username: 'stlfree_' } }) });
  await Promise.all([connect(service, 'free'), connect(service, 'premium')]);
  const before = await service.listAccounts();
  const freeBefore = before.find(a => a.id === '2');
  const reconnected = await connect(service, 'freeAgain');
  const after = await service.listAccounts();
  assert.equal(after.length, 3);
  assert.deepEqual(after.map(a => a.id), before.map(a => a.id));
  assert.equal(after[0].username, 'stlgratis_');
  assert.equal(reconnected.legacyResultKey, false);
  assert.ok(Date.parse(reconnected.connectedAt) > Date.parse(freeBefore.connectedAt));
  const saved = JSON.parse(db.snapshot()[KEY]);
  assert.equal(saved.accounts.find(a => a.id === '2').token, 'long-freeAgain');
  assert.equal(saved.accounts.find(a => a.id === '3').token, 'long-premium');
});

test('OAuth rechaza state inválido o repetido y no guarda un perfil cuya verificación falla', async () => {
  const db = memoryDb(legacy());
  const calls = [];
  const service = createThreadsService({ prisma: db, fetchImpl: oauthFetch({ free: { id: '2', username: 'stlfree_' } }, calls) });
  await assert.rejects(service.handleCallback({ code: 'free', state: 'desconocido' }), { status: 400 });
  assert.equal(calls.length, 0);
  const state = new URL(service.getAuthUrl()).searchParams.get('state');
  await service.handleCallback({ code: 'free', state });
  await assert.rejects(service.handleCallback({ code: 'free', state }), { status: 400 });
  const saved = db.snapshot();
  await assert.rejects(connect(service, 'missing'), /perfil no encontrado/);
  assert.deepEqual(db.snapshot(), saved);
});

test('desconecta solo la cuenta indicada; falta de ID o cuenta desconocida no borra nada', async () => {
  const db = memoryDb({ [KEY]: storeValue([account('1', 'stlgratis_', { legacyResultKey: true }), account('2', 'stlfree_')]) });
  const service = createThreadsService({ prisma: db });
  const before = db.snapshot();
  for (const id of [undefined, null, '', {}, 'cuenta-inválida']) await assert.rejects(service.disconnect(id), { status: 400 });
  await assert.rejects(service.disconnect('999'), { status: 404 });
  assert.deepEqual(db.snapshot(), before);
  await service.disconnect('2');
  assert.deepEqual((await service.listAccounts()).map(a => a.id), ['1']);
});

test('eliminar la cuenta original no reasigna su clave histórica ni resucita el token antiguo', async () => {
  const db = memoryDb(legacy());
  const service = createThreadsService({ prisma: db, fetchImpl: oauthFetch({ free: { id: '2', username: 'stlfree_' } }) });
  await service.disconnect('1');
  assert.deepEqual(await service.listAccounts(), []);
  assert.equal(db.snapshot().THREADS_TOKEN, undefined);
  const next = await connect(service, 'free');
  assert.equal(next.legacyResultKey, false);
  assert.equal(JSON.parse(db.snapshot()[KEY]).legacyAssigned, true);
});

test('primer alta sin conexión previa ocupa la clave histórica una sola vez', async () => {
  const db = memoryDb();
  const service = createThreadsService({ prisma: db, fetchImpl: oauthFetch({ first: { id: '1', username: 'stlgratis_' }, next: { id: '2', username: 'stlfree_' } }) });
  assert.equal((await connect(service, 'first')).legacyResultKey, true);
  assert.equal((await connect(service, 'next')).legacyResultKey, false);
});

test('reconectar el ID original recupera su clave histórica sin promover otra cuenta', async () => {
  const db = memoryDb(legacy());
  const service = createThreadsService({ prisma: db, fetchImpl: oauthFetch({ free: { id: '2', username: 'stlfree_' }, original: { id: '1', username: 'stlgratis_' } }) });
  await service.disconnect('1');
  assert.equal((await connect(service, 'free')).legacyResultKey, false);
  assert.equal(JSON.parse(db.snapshot()[KEY]).legacyAccountId, '1');
  assert.equal((await connect(service, 'original')).legacyResultKey, true);
  const accounts = await service.listAccounts();
  assert.equal(accounts.find(a => a.id === '2').legacyResultKey, false);
  assert.equal(accounts.find(a => a.id === '1').legacyResultKey, true);
});

test('publica con el ID y token del destino y devuelve la identidad para los resultados', async () => {
  const db = memoryDb({ [KEY]: storeValue([account('1', 'stlgratis_', { legacyResultKey: true }), account('2', 'stlfree_')]) });
  const calls = [];
  const service = createThreadsService({ prisma: db, sleepImpl: async () => {}, fetchImpl: async (value, options = {}) => {
    const url = new URL(value);
    calls.push({ url, options });
    const token = options.body?.get('access_token') || url.searchParams.get('access_token');
    assert.equal(token, 'private-2');
    if (url.pathname === '/v1.0/2/threads') return response({ id: 'container-2' });
    if (url.pathname === '/v1.0/container-2') return response({ status: 'FINISHED' });
    if (url.pathname === '/v1.0/2/threads_publish') return response({ id: 'post-2' });
    if (url.pathname === '/v1.0/post-2') return response({ permalink: 'https://www.threads.net/@stlfree_/post/2' });
    throw new Error('Destino equivocado');
  } });
  const result = await service.publishVideo({ accountId: '2', videoUrl: 'https://example.test/video.mp4', text: 'Texto' });
  assert.equal(result.accountId, '2');
  assert.equal(result.username, 'stlfree_');
  assert.equal(calls[0].options.body.get('video_url'), 'https://example.test/video.mp4');
  assert.equal(calls[0].options.body.get('text'), 'Texto');
  const count = calls.length;
  await assert.rejects(service.publishVideo({ accountId: '999', videoUrl: 'https://example.test/video.mp4' }), /ya no está conectada/);
  assert.equal(calls.length, count);
});

test('métricas usan la cuenta del post y el formato antiguo usa la cuenta heredada', async () => {
  const db = memoryDb({ [KEY]: storeValue([account('2', 'stlfree_'), account('1', 'stlgratis_', { legacyResultKey: true })]) });
  const tokens = [];
  const service = createThreadsService({ prisma: db, fetchImpl: async value => {
    tokens.push(new URL(value).searchParams.get('access_token'));
    return response({ data: [{ name: 'views', values: [{ value: 14 }] }, { name: 'reposts', total_value: { value: 3 } }] });
  } });
  const result = await service.postInsights('post-2', '2');
  await service.postInsights('post-1');
  assert.deepEqual(tokens, ['private-2', 'private-1']);
  assert.equal(result.views, 14);
  assert.equal(result.shares, 3);
});

test('renueva solo el token solicitado y deduplica renovaciones simultáneas', async () => {
  const db = memoryDb({ [KEY]: storeValue([account('1', 'stlgratis_', { legacyResultKey: true }), account('2', 'stlfree_', { expiresAt: Date.now() + 86400000 })]) });
  let refreshCount = 0;
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  let announce;
  const started = new Promise(resolve => { announce = resolve; });
  const used = [];
  const service = createThreadsService({ prisma: db, fetchImpl: async value => {
    const url = new URL(value);
    if (url.pathname === '/refresh_access_token') {
      refreshCount++;
      announce();
      await pending;
      return response({ access_token: 'renewed-2', expires_in: 5184000 });
    }
    used.push(url.searchParams.get('access_token'));
    return response({ data: [] });
  } });
  const first = service.postInsights('post-a', '2');
  await started;
  const second = service.postInsights('post-b', '2');
  release();
  await Promise.all([first, second]);
  assert.equal(refreshCount, 1);
  assert.deepEqual(used, ['renewed-2', 'renewed-2']);
  const saved = JSON.parse(db.snapshot()[KEY]).accounts;
  assert.equal(saved.find(a => a.id === '1').token, 'private-1');
  assert.equal(saved.find(a => a.id === '2').token, 'renewed-2');
});

test('una renovación en curso no puede resucitar una cuenta desconectada', async () => {
  const db = memoryDb({ [KEY]: storeValue([account('1', 'stlgratis_', { legacyResultKey: true, expiresAt: Date.now() + 86400000 })]) });
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  let announce;
  const started = new Promise(resolve => { announce = resolve; });
  const service = createThreadsService({ prisma: db, fetchImpl: async value => {
    assert.equal(new URL(value).pathname, '/refresh_access_token');
    announce();
    await pending;
    return response({ access_token: 'renewed', expires_in: 5184000 });
  } });
  const metrics = service.postInsights('post', '1');
  await started;
  await service.disconnect('1');
  release();
  await assert.rejects(metrics, /ya no está conectada/);
  assert.deepEqual(await service.listAccounts(), []);
});

test('reintenta un conflicto serializable sin perder la conexión heredada', async () => {
  const db = memoryDb(legacy());
  db.stats.conflicts = 1;
  const service = createThreadsService({ prisma: db });
  assert.equal((await service.listAccounts())[0].id, '1');
  assert.equal(db.stats.commits, 1);
});

test('una transacción fallida deja intacta la configuración heredada', async () => {
  const initial = legacy();
  const db = memoryDb(initial);
  const transaction = db.$transaction;
  db.$transaction = async (action, options) => transaction(async tx => {
    tx.systemSetting.deleteMany = async () => { throw new Error('fallo de escritura'); };
    return action(tx);
  }, options);
  const service = createThreadsService({ prisma: db });
  await assert.rejects(service.listAccounts(), /fallo de escritura/);
  assert.deepEqual(db.snapshot(), initial);
});
