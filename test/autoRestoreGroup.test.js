import test from 'node:test';
import path from 'node:path';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

// Ejecutar el flujo del cron sin inicializar sesiones MEGA, Prisma ni temporales.
const source = readFileSync(new URL('../src/utils/autoBackupAssetsToMain.js', import.meta.url), 'utf8');
const group = source.slice(source.indexOf('async function processSingleMainGroup('),
  source.indexOf('export async function runAutoRestoreMain('));

for (const limit of [null, 1]) {
  test('inventario principal completo con respaldo incompleto, límite ' + limit, async () => {
    const assets = [1, 2].map(id => ({ id, slug: String(id), megaLink: 'ok' }));
    const notices = [];
    const run = runInNewContext(group + '\nprocessSingleMainGroup', {
      prisma: { asset: { findMany: async () => assets } },
      path, log: { info() {} },
      checking: (_, fn) => fn(), withMegaLock: fn => fn(),
      setStickyProxyForAccount: () => ({ ok: true }),
      decryptToJson() {}, safeMegaLogout() {}, buildCtx() {}, megaLogin() {}, recordMetrics() {},
      inventory: (_, list) => ({ present: new Map(list.map(a => [a.id, 'test.zip'])) }),
      inspectAccount: (b, list) => ({ accountId: b.id, missing: [list[0].id] }),
      reportBackup: (_, main, backup, missing) => notices.push([main, backup, ...missing]),
      reportRestore: (_, main, missing) => notices.push([main, ...missing]),
      notifyAudit() {},
    });
    const result = await run({ id: 10, credentials: {}, backups: [{ backupAccount: { id: 11, credentials: {} } }] }, limit);
    assert.equal(result.ok, true);
    assert.equal(result.existing, limit || 2);
    assert.deepEqual(notices, limit ? [] : [[10, 11, 1], [10]]);
  });
}
