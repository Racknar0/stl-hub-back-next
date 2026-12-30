import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { withMegaHost, ownsMegaHost } from '../src/utils/megaHostLock.js';
import { assertMegaAccount, listMegaFiles, selectArchive, verifiedMetrics } from '../src/utils/megaIntegrity.js';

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
