import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { preparePreviewDirectory } from '../src/services/batchPreviewAccess.js'

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'stlhub-preview-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const base = path.join(root, 'batch_previews')
  const folder = path.join(base, 'a'.repeat(64))
  const name = 'b'.repeat(64) + '.jpg'
  return { root, base, folder, name, file: path.join(folder, name) }
}

test('las vistas previas nuevas y existentes se leen con el grupo web incluso con umask 0077',
  { skip: process.platform === 'win32' }, async t => {
    const { base, folder, name, file } = await fixture(t)
    const original = process.umask(0o077)
    try {
      for (let i = 0; i < 2; i++) {
        const share = await preparePreviewDirectory(folder)
        if (!i) await fs.writeFile(file, 'foto', { mode: 0o600 })
        await share(name)
        assert.equal((await fs.stat(base)).mode & 0o7777, 0o2710)
        assert.equal((await fs.stat(folder)).mode & 0o7777, 0o2710)
        assert.equal((await fs.stat(file)).mode & 0o7777, 0o640)
        assert.equal((await fs.stat(file)).gid, (await fs.stat(base)).gid)
        assert.equal(await fs.readFile(file, 'utf8'), 'foto')
        assert.equal(process.umask(), 0o077)
        if (!i) {
          await fs.chmod(folder, 0o700)
          await fs.chmod(file, 0o600)
        }
      }
    } finally {
      process.umask(original)
    }
  })

test('la reparación rechaza rutas externas y enlaces sin dar acceso al original', async t => {
  const { root, folder, name, file } = await fixture(t)
  const original = path.join(root, 'privado.zip')
  await fs.writeFile(original, 'privado', { mode: 0o600 })
  const mode = (await fs.stat(original)).mode
  const share = await preparePreviewDirectory(folder)
  await assert.rejects(share('../../privado.zip'))
  await fs.link(original, file)
  await assert.rejects(share(name))
  if (process.platform !== 'win32') {
    await fs.unlink(file)
    await fs.symlink(original, file)
    await assert.rejects(share(name))
  }
  assert.equal((await fs.stat(original)).mode, mode)
})
