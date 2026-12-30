// MEGAcmd comparte sesión entre el worker de PM2, las tareas programadas y el panel.
// El SO retira el socket al morir el propietario, incluso si termina sin ejecutar finally.
import { createServer } from 'node:net';
import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as delay } from 'node:timers/promises';

const scope = new AsyncLocalStorage();
const endpoint = process.platform === 'win32'
  ? '\\\\.\\pipe\\stlhub-megacmd'
  : '\0stlhub-megacmd-' + process.getuid();

export const ownsMegaHost = () => scope.getStore()?.active === true;

async function acquire() {
  const server = createServer(socket => socket.destroy());
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen({ path: endpoint, exclusive: true }, resolve);
    });
    return server;
  } catch (err) {
    if (err.code === 'EADDRINUSE') return null;
    throw err;
  }
}

export async function withMegaHost(fn, { wait = true } = {}) {
  if (ownsMegaHost()) return fn();
  let server;
  while (!(server = await acquire())) {
    if (!wait) return { ok: true, skipped: true, reason: 'MEGA_BUSY' };
    await delay(250);
  }
  const lease = { active: true };
  try {
    return await scope.run(lease, fn);
  } finally {
    lease.active = false;
    await new Promise(resolve => server.close(resolve));
  }
}
