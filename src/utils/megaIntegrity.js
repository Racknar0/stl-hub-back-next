import { parseStorageFromDfText } from './megaDfParser.js';
import { setTimeout as delay } from 'node:timers/promises';

export async function assertMegaAccount(prisma, runCmd, accountId) {
  const account = await prisma.megaAccount.findUnique({ where: { id: Number(accountId) }, select: { email: true } });
  const expected = account?.email?.trim().toLowerCase();
  if (!expected) throw new Error('MEGA_IDENTITY_UNKNOWN account=' + accountId);
  const result = await runCmd('mega-whoami', [], { quiet: true, timeoutMs: 15000 });
  const text = typeof result === 'string' ? result : result?.out || result?.stdout || '';
  const addresses = new Set(text.toLowerCase().match(/[\w.%+-]+@[\w.-]+\.[a-z]{2,}/g));
  if (addresses.size !== 1 || !addresses.has(expected)) {
    throw new Error('MEGA_IDENTITY_MISMATCH account=' + accountId);
  }
}

export function verifiedMetrics(text) {
  const stats = parseStorageFromDfText(text);
  if (!(stats.storageTotalMB > 0) || !Number.isFinite(stats.storageUsedMB) || stats.storageUsedMB < 0) {
    throw new Error('MEGA_DF_UNAVAILABLE');
  }
  return stats;
}

// MEGAcmd también imprime este aviso en stderr cuando el listado fue correcto.
// Aceptar únicamente el cartel completo, sin texto adicional ni comandos ejecutados.
const securityNotice = "Your account's security needs upgrading. Please execute: \"confirm --security\". " +
  "This only needs to be done once. If you have seen this message for this account before, please exit MEGAcmd.";

function isSecurityNotice(text) {
  const rows = text.trim().split(/\r?\n/).map(s => s.trim());
  if (!/^-{5,}$/.test(rows.shift()) || !/^-{5,}$/.test(rows.pop())) return false;
  if (!rows.every(s => /^\|.*\|$/.test(s))) return false;
  return rows.map(s => s.slice(1, -1).trim()).join(' ').replace(/\s+/g, ' ') === securityNotice;
}

const sessionError = /not logged in|session (?:invalid|expired)|invalid session|MEGA_SESSION_EXPIRED/i;
const temporary = /timeout|timed out|network|temporarily unavailable|ECONNRESET|EAI_AGAIN|ETIMEDOUT|EAGAIN/i;

export function auditFailure(error) {
  const message = String(error.message || '');
  if (sessionError.test(message)) return { code: 'SESSION_EXPIRED', status: 'EXPIRED' };
  if (/MEGA_IDENTITY_MISMATCH|invalid credentials|incorrect password|account suspended|account blocked/i.test(message)) {
    return { code: 'ACCOUNT_VERIFICATION_FAILED', status: 'ERROR' };
  }
  if (temporary.test(message) || /NO_PROXY/.test(message)) return { code: 'CONNECTION_PENDING' };
  return { code: message.match(/^MEGA_[A-Z_]+/)?.[0] || 'AUDIT_PENDING' };
}

// No interpretar un fallo del ejecutable, permisos o red como prueba de ausencia.
export async function listMegaFiles(runCmd, folder, { onSecurityNotice, requireListing = false, retryMs = 750 } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      const { out, err = '' } = await runCmd('mega-ls', [folder], {
        quiet: true, timeoutMs: 30000, direct: true, rejectTruncated: true,
      });
      if (typeof out !== 'string' || typeof err !== 'string') throw new Error('MEGA_LS_UNCERTAIN');
      if (sessionError.test(err) || sessionError.test(out)) throw new Error('MEGA_SESSION_EXPIRED');
      if (err.trim() && (!isSecurityNotice(err) || !out.trim())) throw new Error('MEGA_LS_UNCERTAIN');
      if (requireListing && !out.trim()) throw new Error('MEGA_LS_UNCERTAIN');
      if (/access denied|cmd err|^\s*(?:error:|warning:|\[.*(?:err|warn).*?\])|quota exceeded|network error/im.test(out)) {
        throw new Error('MEGA_LS_UNCERTAIN');
      }
      const lines = out.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      const header = folder.replace(/\/+$/, '') || '/';
      if (lines[0] === header + ':' || lines[0] === folder + ':') lines.shift();
      if (lines.some(s => /[\\/]/.test(s.replace(/\/$/, '')) || s === '.' || s === '..')) throw new Error('MEGA_LS_UNCERTAIN');
      if (err.trim()) onSecurityNotice?.();
      return lines;
    } catch (error) {
      if (attempt || !temporary.test(error.message)) throw error;
      await delay(retryMs);
    }
  }
}

// Una lectura incompleta no autoriza restauraciones. Confirmar las ausencias
// y verificar la identidad antes y después de cada inventario.
export async function readMegaInventory({ base, assets, list, verify, archiveName }) {
  await verify();
  const folders = async () => {
    const lines = (await list(base)).map(n => n.replace(/\/$/, ''));
    const names = new Set(lines);
    if (assets.length && !names.size) throw new Error('MEGA_EMPTY_ROOT');
    if (names.size !== lines.length) throw new Error('MEGA_DUPLICATE_FOLDER');
    return names;
  };
  const initial = await folders();
  const present = new Map();
  const inspect = async asset => {
    const name = await list(base.replace(/\/+$/, '') + '/' + asset.slug);
    return selectArchive(name, archiveName(asset.archiveName));
  };
  for (const asset of assets) {
    if (!initial.has(asset.slug)) continue;
    const file = await inspect(asset);
    if (file) present.set(asset.id, file);
  }
  if (present.size !== assets.length) {
    await verify();
    const confirmed = await folders();
    if (confirmed.size !== initial.size || [...initial].some(n => !confirmed.has(n))) throw new Error('MEGA_LIST_CHANGED');
    for (const asset of assets) {
      if (!present.has(asset.id) && confirmed.has(asset.slug) && await inspect(asset)) throw new Error('MEGA_LIST_CHANGED');
    }
  }
  await verify();
  return present;
}

export function selectArchive(files, expected) {
  if (expected && files.includes(expected)) return expected;
  const archives = files.filter(name => !/[\\/]/.test(name) && /\.(zip|7z|rar|tar|gz|stl|3mf)$/i.test(name));
  if (archives.length === 1) return archives[0];
  if (files.length) throw new Error('MEGA_AMBIGUOUS_ARCHIVE');
  return null;
}
