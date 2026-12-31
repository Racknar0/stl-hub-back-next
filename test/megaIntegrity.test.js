import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { withMegaHost, ownsMegaHost } from '../src/utils/megaHostLock.js';
import { assertMegaAccount, listMegaFiles, selectArchive, verifiedMetrics, readMegaInventory, auditFailure } from '../src/utils/megaIntegrity.js';

test('dos procesos no pueden controlar MEGA a la vez, incluso si uno falla', async () => {
  const source = 'import {withMegaHost} from "./src/utils/megaHostLock.js"; console.log(JSON.stringify(await withMegaHost(()=>42,{wait:false})))';
  const child = async () => JSON.parse((await promisify(execFile)(process.execPath, ['--input-type=module', '-e', source])).stdout);
  await assert.rejects(withMegaHost(async () => {
    assert.equal(ownsMegaHost(), true);
    assert.equal(await withMegaHost(() => 12), 12);
    assert.equal((await child()).reason, 'MEGA_BUSY');
    throw new Error('cierre');
  }), /cierre/);
  assert.equal(ownsMegaHost(), false);
  assert.equal(await child(), 42);
});

test('el correo debe coincidir exactamente antes de usar o guardar una sesión', async () => {
  const db = { megaAccount: { findUnique: async () => ({ email: 'cuenta+64@example.com' }) } };
  const check = out => assertMegaAccount(db, async () => ({ out }), 10);
  await check('Account e-mail: CUENTA+64@example.com\n');
  for (const out of ['', 'cuenta+640@example.com', 'Not logged in.', 'otra@example.com cuenta+64@example.com']) {
    await assert.rejects(check(out), /IDENTITY/);
  }
});

test('una sesión caducada o una respuesta incierta no significa carpeta vacía', async () => {
  for (const reason of ['Not logged in.', 'Access denied', 'timeout', 'network unavailable', 'unrecognized']) {
    await assert.rejects(listMegaFiles(async () => { throw new Error(reason); }, '/base'));
  }
  await assert.rejects(listMegaFiles(async () => ({ out: 'Not logged in.' }), '/base'));
  assert.deepEqual(await listMegaFiles(async () => ({ out: 'a.zip\r\n' }), '/base'), ['a.zip']);
  assert.deepEqual(await listMegaFiles(async () => ({ out: '' }), '/base'), []);
  const listing = out => listMegaFiles(async () => ({ out }), '/STLHUB/modelo');
  assert.deepEqual(await listing('/STLHUB/modelo:\n'), []);
  assert.deepEqual(await listing('/STLHUB/modelo:\nmodelo.zip\n'), ['modelo.zip']);
  assert.equal(selectArchive(['archivo.7z', 'foto.jpg'], 'archivo.7z'), 'archivo.7z');
  assert.throws(() => selectArchive(['a.zip','b.zip'], 'c.zip'));
  assert.throws(() => selectArchive(['../a.zip'], 'a.zip'));
});

test('no se reemplazan métricas por ceros inventados', () => {
  for (const data of ['Not logged in.', '', 'error']) assert.throws(() => verifiedMetrics(data));
  assert.equal(verifiedMetrics('USED STORAGE: 0 MB 0% of 20 GB').storageTotalMB, 20480);
});

const securityBanner = [
  ' -------------',
  "| Your account's security needs upgrading. |",
  '|  Please execute: "confirm --security".   |',
  '| This only needs to be done once. If you have seen this message for |',
  '| this account before, please exit MEGAcmd. |',
  ' -------------',
].join('\n');

test('acepta solo el aviso conocido en una consulta exitosa sin ejecutar instrucciones de la respuesta', async () => {
  let alerts = 0;
  const list = (out, err) => listMegaFiles(async (cmd, args, options) => {
    assert.equal(cmd, 'mega-ls');
    assert.deepEqual(args, ['/STLHUB']);
    assert.ok(options.direct && options.rejectTruncated);
    return { out, err };
  }, '/STLHUB', { onSecurityNotice: () => alerts++, retryMs: 0 });
  assert.deepEqual(await list('/STLHUB:\nfigura\n', securityBanner), ['figura']);
  for (const other of ['otro aviso', securityBanner + '\nAccess denied', securityBanner.slice(0, 80), 'Not logged in.']) {
    await assert.rejects(list('figura', other));
  }
  await assert.rejects(list('', securityBanner));
  await assert.rejects(listMegaFiles(async () => ({ out: '' }), '/base', { requireListing: true }));
  await assert.rejects(list('CMD ERR: failure', securityBanner));
  await assert.rejects(listMegaFiles(async () => { throw Error('No such file or directory'); }, '/'));
  assert.equal(alerts, 1);
});

test('reintenta un corte temporal sin convertir errores inciertos en sesiones vencidas', async () => {
  let calls = 0;
  const files = await listMegaFiles(async () => {
    if (++calls === 1) throw Error('network unavailable');
    return { out: 'modelo.zip' };
  }, '/base', { retryMs: 0 });
  assert.deepEqual(files, ['modelo.zip']);
  assert.equal(calls, 2);
  assert.equal(auditFailure(Error('MEGA_LS_UNCERTAIN')).status, undefined);
  assert.equal(auditFailure(Error('MEGA_SESSION_EXPIRED')).status, 'EXPIRED');
  assert.equal(auditFailure(Error('MEGA_IDENTITY_MISMATCH')).status, 'ERROR');
});

test('un listado irregular, ambiguo o con cambio de cuenta nunca prueba una ausencia', async () => {
  const assets = [{ id: 21, slug: 'modelo', archiveName: 'pieza.zip' }];
  const inspect = (answers, verify = async () => {}) => readMegaInventory({
    assets, base: '/base', archiveName: name => name, verify, list: async () => answers.shift(),
  });
  await assert.rejects(inspect([['otro'], ['modelo']]), /CHANGED/);
  await assert.rejects(inspect([['modelo'], [], ['modelo'], ['pieza.zip']]), /CHANGED/);
  await assert.rejects(inspect([['modelo', 'modelo']]), /DUPLICATE/);
  await assert.rejects(inspect([[]]), /EMPTY/);
  let checks = 0;
  await assert.rejects(inspect([['otro'], ['otro']], async () => {
    if (++checks === 3) throw Error('IDENTITY');
  }), /IDENTITY/);
  assert.equal((await inspect([['otro'], ['otro']])).size, 0);
  assert.equal((await inspect([['modelo'], ['pieza.zip']])).get(21), 'pieza.zip');
});
