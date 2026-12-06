// Threads: conexión OAuth y publicación de varias cuentas. Los tokens se guardan solo en SystemSetting.
import crypto from 'crypto';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();
const GRAPH = 'https://graph.threads.net';
const API = `${GRAPH}/v1.0`;
const ACCOUNTS_KEY = 'THREADS_ACCOUNTS';
const LEGACY = { token: 'THREADS_TOKEN', expiresAt: 'THREADS_TOKEN_EXPIRES', account: 'THREADS_ACCOUNT' };
const SCOPES = ['threads_basic', 'threads_content_publish', 'threads_manage_insights'];
export const THREADS_MAX_TEXT = 500;

export const threadsConfigured = () => !!(process.env.THREADS_APP_ID && process.env.THREADS_APP_SECRET && process.env.THREADS_REDIRECT_URI);
const publicAccount = (account) => ({ id: account.id, username: account.username, avatarUrl: account.avatarUrl || null, legacyResultKey: !!account.legacyResultKey, connectedAt: account.connectedAt || null });
const badRequest = (message) => Object.assign(new Error(message), { status: 400 });
const validId = (id) => typeof id === 'string' && /^\d{1,32}$/.test(id);

function parseStore(value) {
  let data;
  try { data = JSON.parse(value); } catch { throw new Error('La configuración de Threads está dañada; no se modificaron las conexiones'); }
  if (data?.version !== 1 || typeof data.legacyAssigned !== 'boolean' || !Array.isArray(data.accounts)
    || data.accounts.some(a => !validId(a?.id) || typeof a.username !== 'string' || !a.username || typeof a.token !== 'string' || !a.token
      || !Number.isFinite(a.expiresAt) || typeof a.legacyResultKey !== 'boolean')
    || new Set(data.accounts.map(a => a.id)).size !== data.accounts.length
    || data.accounts.filter(a => a.legacyResultKey).length > 1
    || (data.accounts.some(a => a.legacyResultKey) && !data.legacyAssigned)) {
    throw new Error('La configuración de Threads está dañada; no se modificaron las conexiones');
  }
  // Se conserva el ID aun desconectado para que una reconexión recupere sus resultados antiguos.
  if (data.legacyAccountId === undefined) data.legacyAccountId = data.accounts.find(a => a.legacyResultKey)?.id || null;
  if ((data.legacyAccountId !== null && !validId(data.legacyAccountId))
    || (!data.legacyAssigned && data.legacyAccountId !== null)
    || data.accounts.some(a => a.legacyResultKey !== (a.id === data.legacyAccountId))) {
    throw new Error('La configuración de Threads está dañada; no se modificaron las conexiones');
  }
  return data;
}

/** Dependencias inyectables para probar OAuth, migración y renovación sin usar la BD ni cuentas reales. */
export function createThreadsService({ prisma: db = prisma, fetchImpl = (...args) => fetch(...args), sleepImpl = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  const pendingStates = new Map();
  const refreshes = new Map();
  let mutations = Promise.resolve();

  // Serializa las escrituras locales. Serializable evita perder conexiones entre procesos del servidor.
  function withAccounts(action = () => {}) {
    const run = async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await db.$transaction(async tx => {
            const rows = await tx.systemSetting.findMany({ where: { key: { in: [ACCOUNTS_KEY, ...Object.values(LEGACY)] } } });
            const values = Object.fromEntries(rows.map(r => [r.key, r.value]));
            let store = { version: 1, legacyAssigned: false, legacyAccountId: null, accounts: [] };
            let migrated = false;
            if (values[ACCOUNTS_KEY] !== undefined) store = parseStore(values[ACCOUNTS_KEY]);
            else if (values[LEGACY.token]) {
              let account;
              try { account = JSON.parse(values[LEGACY.account]); } catch { /* se valida sin sobrescribir el token */ }
              if (!validId(String(account?.id || '')) || typeof account?.username !== 'string' || !account.username) throw new Error('No se pudo migrar la cuenta antigua de Threads: faltan sus datos de perfil');
              const expiresAt = Number(values[LEGACY.expiresAt] || 0);
              if (!Number.isFinite(expiresAt)) throw new Error('La fecha del token antiguo de Threads no es válida');
              store = { version: 1, legacyAssigned: true, legacyAccountId: String(account.id), accounts: [{ ...publicAccount(account), id: String(account.id), token: values[LEGACY.token], expiresAt, legacyResultKey: true }] };
              migrated = true;
            }
            const before = JSON.stringify(store);
            const result = action(store);
            if (migrated || JSON.stringify(store) !== before) {
              const value = JSON.stringify(store);
              await tx.systemSetting.upsert({ where: { key: ACCOUNTS_KEY }, update: { value }, create: { key: ACCOUNTS_KEY, value, description: 'Cuentas y tokens OAuth de Threads' } });
            }
            // Las claves antiguas no deben resucitar una cuenta desconectada.
            if (migrated || values[ACCOUNTS_KEY] !== undefined) await tx.systemSetting.deleteMany({ where: { key: { in: Object.values(LEGACY) } } });
            return result === undefined ? store.accounts : result;
          }, { isolationLevel: 'Serializable' });
        } catch (error) {
          if (error.code !== 'P2034' || attempt >= 2) throw error;
        }
      }
    };
    const next = mutations.then(run);
    mutations = next.catch(() => {});
    return next;
  }

  async function request(url, { method = 'GET', body } = {}) {
    const res = await fetchImpl(url, { method, ...(body && { body: new URLSearchParams(body) }) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) throw new Error(`Threads: ${data.error?.message || data.error_message || `HTTP ${res.status}`}`);
    return data;
  }

  function getAuthUrl() {
    if (!threadsConfigured()) throw new Error('Faltan THREADS_APP_ID, THREADS_APP_SECRET o THREADS_REDIRECT_URI en el .env');
    for (const [state, expires] of pendingStates) if (expires < Date.now()) pendingStates.delete(state);
    const state = crypto.randomBytes(16).toString('hex');
    pendingStates.set(state, Date.now() + 10 * 60000);
    const url = new URL('https://threads.net/oauth/authorize');
    url.search = new URLSearchParams({ client_id: process.env.THREADS_APP_ID, redirect_uri: process.env.THREADS_REDIRECT_URI, scope: SCOPES.join(','), response_type: 'code', state }).toString();
    return url.toString();
  }

  async function handleCallback({ code, state }) {
    const expires = pendingStates.get(state);
    pendingStates.delete(state);
    if (!expires || expires < Date.now()) throw badRequest('La autorización caducó o no es válida: vuelve a pulsar "Conectar Threads"');
    if (typeof code !== 'string' || !code) throw badRequest('Threads no devolvió el código de autorización');
    const short = await request(`${GRAPH}/oauth/access_token`, {
      method: 'POST', body: { client_id: process.env.THREADS_APP_ID, client_secret: process.env.THREADS_APP_SECRET, grant_type: 'authorization_code', redirect_uri: process.env.THREADS_REDIRECT_URI, code: code.replace(/#_$/, '') },
    });
    if (!short.access_token) throw new Error('Threads no devolvió el token de acceso');
    const long = await request(`${GRAPH}/access_token?${new URLSearchParams({ grant_type: 'th_exchange_token', client_secret: process.env.THREADS_APP_SECRET, access_token: short.access_token })}`);
    if (!long.access_token || !Number.isFinite(Number(long.expires_in)) || Number(long.expires_in) <= 0) throw new Error('Threads no devolvió un token de larga duración válido');
    const me = await request(`${API}/me?${new URLSearchParams({ fields: 'id,username,threads_profile_picture_url', access_token: long.access_token })}`);
    if (!validId(String(me.id || '')) || typeof me.username !== 'string' || !me.username) throw new Error('Threads no devolvió el perfil autorizado');
    const account = { id: String(me.id), username: me.username, avatarUrl: me.threads_profile_picture_url || null };
    return withAccounts(store => {
      const old = store.accounts.find(a => a.id === account.id);
      const previousConnection = Date.parse(old?.connectedAt || '') || 0;
      const connectedAt = new Date(Math.max(Date.now(), previousConnection + 1)).toISOString();
      const connected = { ...account, token: long.access_token, expiresAt: Date.now() + Number(long.expires_in) * 1000, connectedAt, legacyResultKey: account.id === store.legacyAccountId || !store.legacyAssigned };
      if (old) Object.assign(old, connected);
      else store.accounts.push(connected);
      if (connected.legacyResultKey) {
        store.legacyAssigned = true;
        store.legacyAccountId = account.id;
      }
      return publicAccount(connected);
    });
  }

  async function listAccounts() {
    return (await withAccounts()).map(publicAccount);
  }

  async function connectionStatus() {
    if (!threadsConfigured()) return { configured: false, connected: false, account: null, accounts: [] };
    const accounts = await listAccounts();
    return { configured: accounts.length > 0, connected: accounts.length > 0, account: accounts[0] || null, accounts };
  }

  async function disconnect(accountId) {
    if (!validId(accountId)) throw badRequest('Indica la cuenta de Threads que quieres desconectar');
    await withAccounts(store => {
      if (!store.accounts.some(a => a.id === accountId)) throw Object.assign(new Error('Esa cuenta de Threads ya no está conectada'), { status: 404 });
      store.accounts = store.accounts.filter(a => a.id !== accountId);
    });
  }

  async function getAccount(accountId) {
    if (accountId !== undefined && !validId(accountId)) throw badRequest('La cuenta de Threads no es válida');
    const accounts = await withAccounts();
    const account = accountId ? accounts.find(a => a.id === accountId) : accounts.find(a => a.legacyResultKey) || accounts[0];
    if (!account) throw new Error(accountId ? 'Esa cuenta de Threads ya no está conectada' : 'Threads no está conectado: pulsa "Conectar Threads"');
    return account;
  }

  async function accessToken(account) {
    if (account.expiresAt && account.expiresAt < Date.now()) throw new Error(`La conexión de Threads @${account.username} caducó: vuelve a conectar esa cuenta`);
    if (!account.expiresAt || account.expiresAt - Date.now() >= 7 * 86400000) return account.token;
    if (!refreshes.has(account.id)) {
      const refresh = (async () => {
        let refreshed;
        try {
          refreshed = await request(`${GRAPH}/refresh_access_token?${new URLSearchParams({ grant_type: 'th_refresh_token', access_token: account.token })}`);
          if (!refreshed.access_token || !Number.isFinite(Number(refreshed.expires_in)) || Number(refreshed.expires_in) <= 0) throw new Error('No se recibió un token renovado válido');
        } catch {
          // Se comprueba de nuevo por si se desconectó o reconectó durante la petición.
          return (await getAccount(account.id)).token;
        }
        return withAccounts(store => {
          const current = store.accounts.find(a => a.id === account.id);
          if (!current) throw new Error('Esa cuenta de Threads ya no está conectada');
          if (current.token === account.token) {
            current.token = refreshed.access_token;
            current.expiresAt = Date.now() + Number(refreshed.expires_in) * 1000;
          }
          return current.token;
        });
      })();
      refreshes.set(account.id, refresh);
      refresh.finally(() => { if (refreshes.get(account.id) === refresh) refreshes.delete(account.id); }).catch(() => {});
    }
    return refreshes.get(account.id);
  }

  async function publishVideo({ accountId, videoUrl, text }) {
    const account = await getAccount(accountId);
    const token = await accessToken(account);
    const container = await request(`${API}/${account.id}/threads`, { method: 'POST', body: { media_type: 'VIDEO', video_url: videoUrl, text: String(text || '').slice(0, THREADS_MAX_TEXT), access_token: token } });
    if (!container.id) throw new Error('Threads no devolvió el identificador del video');
    for (let i = 0; i < 60; i++) {
      await sleepImpl(10000);
      const status = await request(`${API}/${container.id}?${new URLSearchParams({ fields: 'status,error_message', access_token: token })}`);
      if (status.status === 'ERROR' || status.status === 'EXPIRED') throw new Error(`Threads no procesó el video: ${status.error_message || status.status}`);
      if (status.status === 'FINISHED') {
        const published = await request(`${API}/${account.id}/threads_publish`, { method: 'POST', body: { creation_id: container.id, access_token: token } });
        if (!published.id) throw new Error('Threads no devolvió el identificador de la publicación');
        const media = await request(`${API}/${published.id}?${new URLSearchParams({ fields: 'permalink', access_token: token })}`).catch(() => ({}));
        return { id: published.id, url: media.permalink || `https://www.threads.net/@${account.username}`, accountId: account.id, username: account.username };
      }
    }
    throw new Error('Threads sigue procesando el video tras 10 minutos: revisa tu perfil de Threads antes de reintentar');
  }

  async function postInsights(postId, accountId) {
    const account = await getAccount(accountId);
    const token = await accessToken(account);
    const data = await request(`${API}/${postId}/insights?${new URLSearchParams({ metric: 'views,likes,replies,reposts,quotes,shares', access_token: token })}`);
    const metrics = Object.fromEntries((data.data || []).map(item => [item.name, item.values?.[0]?.value ?? item.total_value?.value]));
    return { views: metrics.views ?? null, likes: metrics.likes ?? null, comments: metrics.replies ?? null, shares: (metrics.reposts ?? 0) + (metrics.quotes ?? 0) + (metrics.shares ?? 0) };
  }

  return { threadsConfigured, getAuthUrl, handleCallback, listAccounts, connectionStatus, disconnect, publishVideo, threadsText, postInsights };
}

/** Texto del post: el caption sin cabecera/pie de Instagram y el enlace clicable. */
export function threadsText(body, link) {
  const tail = link ? `\n\n🔗 ${link}` : '';
  const room = THREADS_MAX_TEXT - tail.length;
  const text = String(body || '').trim();
  return `${text.length > room ? `${text.slice(0, room - 1).trimEnd()}…` : text}${tail}`;
}

const service = createThreadsService();
export const { getAuthUrl, handleCallback, listAccounts, connectionStatus, disconnect, publishVideo, postInsights } = service;
export default service;
