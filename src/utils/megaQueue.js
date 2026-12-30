// Cola serial para operaciones MEGAcmd
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { withMegaHost, ownsMegaHost } from './megaHostLock.js';

const VERBOSE_MEGA = /^(1|true|yes)$/i.test(String(process.env.MEGA_VERBOSE || ''));
const AUTO_LOGOUT_DELAY_MS = Number(process.env.MEGA_AUTO_LOGOUT_DELAY_MS) || 45000;
let chain = Promise.resolve();
let active = 0;

let pendingLogoutTimer = null;

let current = null; // { label, startedAt, id }
let lockRunSeq = 0;

export function withMegaLock(fn, label = 'MEGA') {
  if (ownsMegaHost()) return Promise.resolve().then(fn);
  const waitId = ++lockRunSeq;
  let started = false;
  // Si tarda en entrar, es que alguien mantiene el lock (posible mega-login colgado, proxy malo, prompt interactivo)
  const waitWarnAfterMs = Number(process.env.MEGA_LOCK_WAIT_WARN_MS) || 15000;
  const waitTimer = setTimeout(() => {
    if (started) return;
    const held = current ? `${current.label} heldForMs=${Date.now() - current.startedAt}` : 'none';
    console.warn(`[MEGA-LOCK] WAIT id=${waitId} label=${label} waitingMs>=${waitWarnAfterMs} heldBy=${held}`);
  }, waitWarnAfterMs);

  const run = async () => {
  started = true;
  clearTimeout(waitTimer);
  active++; 
  current = { label, startedAt: Date.now(), id: waitId };

  if (VERBOSE_MEGA) console.log(`[MEGA-LOCK] ACQUIRE (${active}) -> ${label}`);
    try {
      cancelPendingAutoLogout();
      const res = await withMegaHost(fn);
      return res;
    } finally {
  active = Math.max(0, active - 1);
  if (current && current.id === waitId) current = null;
  if (VERBOSE_MEGA) console.log(`[MEGA-LOCK] RELEASE (${active}) <- ${label}`);

      // Programar mega-logout forzado si la cola queda vacía (seguridad de sesión)
      if (active === 0) {
        if (pendingLogoutTimer) { clearTimeout(pendingLogoutTimer); pendingLogoutTimer = null; }
        pendingLogoutTimer = setTimeout(() => {
          pendingLogoutTimer = null;
          if (active === 0) {
            withMegaHost(async () => {
              if (!active) await promisify(execFile)('mega-logout', ['--keep-session'], { timeout: 15000 });
            }, { wait: false }).catch(() => console.warn('[MEGA-AUTO-LOGOUT] No se pudo cerrar la sesión'));
          }
        }, AUTO_LOGOUT_DELAY_MS);
        pendingLogoutTimer.unref();
      }
    }
  };
  const next = chain.then(run, run);
  chain = next.catch(() => {}); // no romper cadena
  return next;
}


/**
 * Cancela el timer de auto-logout pendiente.
 * Llamar antes de procesar un nuevo item en batch para evitar que el
 * auto-logout mate MEGAcmd mientras se preparan archivos fuera del lock.
 */
export function cancelPendingAutoLogout() {
  if (pendingLogoutTimer) {
    clearTimeout(pendingLogoutTimer);
    pendingLogoutTimer = null;
    if (VERBOSE_MEGA) console.log('[MEGA-LOCK] auto-logout timer cancelled');
    return true;
  }
  return false;
}
