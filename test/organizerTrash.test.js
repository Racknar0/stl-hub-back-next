import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { inspectOrganizerTrash, purgeOrganizerTrash } from '../src/services/organizerTrash.service.js'
import { purgeTrash } from '../src/controllers/organizerTrash.controller.js'

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'organizer-trash-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const source = path.join(root, 'telegram_downloads')
  const trash = path.join(source, '.trash')
  const write = async (file, data) => {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, data)
  }
  return { root, source, trash, write }
}

test('purga exclusivamente la papelera, incluyendo descartes antiguos en subcarpetas', async t => {
  const { root, source, trash, write } = await fixture(t)
  const protectedFiles = [
    path.join(source, 'modelo.zip'),
    path.join(root, 'telegram_downloads_organized', 'modelo', 'modelo.zip'),
    path.join(root, 'batch_imports', '.trash', 'modelo.zip'),
  ]
  for (const file of protectedFiles) await write(file, 'intacto')
  await write(path.join(trash, 'modelo.zip'), '123')
  await write(path.join(trash, 'histórico', 'otra', 'foto 1.png'), '4567')
  const summary = await inspectOrganizerTrash(source)
  assert.equal(summary.count, 2)
  assert.equal(summary.bytes, 7)
  assert.deepEqual(await purgeOrganizerTrash(source, summary.version), { removed: 2, bytes: 7, skipped: 0 })
  assert.deepEqual(await fs.readdir(trash), [])
  for (const file of protectedFiles) assert.equal(await fs.readFile(file, 'utf8'), 'intacto')
})

test('una papelera inexistente o vacía no borra archivos ni crea directorios', async t => {
  const { source, trash } = await fixture(t)
  const summary = await inspectOrganizerTrash(source)
  assert.equal(summary.count, 0)
  assert.equal((await purgeOrganizerTrash(source, summary.version)).removed, 0)
  await assert.rejects(fs.stat(trash), { code: 'ENOENT' })
})

test('rechaza la confirmación de carpeta completa y una versión ausente', async () => {
  const res = { status: code => ({ json: () => code }) }
  for (const body of [{}, { confirm: 'PURGAR', version: 'a'.repeat(64) }, { confirm: 'PAPELERA' }]) {
    assert.equal(await purgeTrash({ body }, res), 400)
  }
})

test('si llega otro descarte o se reemplaza un archivo tras confirmar, no borra nada', async t => {
  const { source, trash, write } = await fixture(t)
  const first = path.join(trash, 'uno.rar')
  await write(first, 'abc')
  const before = await inspectOrganizerTrash(source)
  await write(path.join(trash, 'nuevo.jpg'), 'foto')
  await assert.rejects(purgeOrganizerTrash(source, before.version), { code: 'TRASH_CHANGED' })
  const after = await inspectOrganizerTrash(source)
  await fs.unlink(first)
  await write(first, 'otro archivo')
  await assert.rejects(purgeOrganizerTrash(source, after.version), { code: 'TRASH_CHANGED' })
  assert.equal((await fs.readdir(trash)).length, 2)
})

test('no sigue enlaces en la raíz de la papelera ni en subdirectorios', async t => {
  const { root, source, trash, write } = await fixture(t)
  const outside = path.join(root, 'otra')
  await write(path.join(outside, 'modelo.zip'), 'intacto')
  await fs.mkdir(source)
  await fs.symlink(outside, trash, 'junction')
  await assert.rejects(inspectOrganizerTrash(source), { code: 'TRASH_CHANGED' })
  await fs.unlink(trash)
  await fs.mkdir(trash)
  await fs.symlink(outside, path.join(trash, 'enlace'), 'junction')
  await assert.rejects(purgeOrganizerTrash(source, '0'.repeat(64)), { code: 'TRASH_CHANGED' })
  assert.equal(await fs.readFile(path.join(outside, 'modelo.zip'), 'utf8'), 'intacto')
})
