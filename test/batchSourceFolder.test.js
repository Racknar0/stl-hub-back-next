import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { telegramFolderFromPhotos } from '../src/services/batchSourceFolder.js'

test('recupera la capitalización exacta desde la galería de Telegram solo si coincide el lote completo', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'batch-source-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const root = path.join(tmp, 'telegram_downloads_organized')
  const folder = path.join(root, 'Lisa')
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(path.join(folder, '1.jpg'), 'foto')
  const image = 'telegram_downloads_organized/Lisa/1.jpg'
  const resolve = (images, folderName = '') => telegramFolderFromPhotos(root, 'lisa', { folderName, images })
  assert.equal(resolve([image]), folder)
  assert.equal(resolve([image], 'nested'), null)
  assert.equal(resolve([]), null)
  assert.equal(resolve([image, 'telegram_downloads_organized/Lisa/missing.jpg']), null)
  assert.equal(resolve([image, 'telegram_downloads_organized/Other/1.jpg']), null)
  assert.equal(resolve(['telegram_downloads_organized/Lisa/../Lisa/1.jpg']), null)
  assert.equal(resolve(['batch_imports/Lisa/1.jpg']), null)
})
