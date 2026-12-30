import { parseStorageFromDfText } from './megaDfParser.js';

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

// Una consulta fallida nunca prueba que falte un archivo.
export async function listMegaFiles(runCmd, folder) {
  try {
    const { out, err } = await runCmd('mega-ls', [folder], { quiet: true, timeoutMs: 30000 });
    if (err?.trim() || typeof out !== 'string' || /not logged in|access denied|cmd err/i.test(out)) {
      throw new Error('MEGA_LS_UNCERTAIN');
    }
    // MEGAcmd imprime la ruta como cabecera incluso en directorios vacíos.
    const lines = out.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const header = folder.replace(/\/+$/, '') || '/';
    if (lines[0] === header + ':' || lines[0] === folder + ':') lines.shift();
    return lines;
  } catch (e) {
    if (/not logged in|access denied|timeout|session|network|quota/i.test(e.message)) throw e;
    if (/(?:remote )?(?:folder|path|directory) (?:not found|does not exist)|couldn.t find (?:the )?(?:remote )?(?:folder|path)|no such file or directory/i.test(e.message)) return [];
    throw e;
  }
}

export function selectArchive(files, expected) {
  if (expected && files.includes(expected)) return expected;
  const archives = files.filter(name => !/[\\/]/.test(name) && /\.(zip|7z|rar|tar|gz|stl|3mf)$/i.test(name));
  if (archives.length === 1) return archives[0];
  if (files.length) throw new Error('MEGA_AMBIGUOUS_ARCHIVE');
  return null;
}
