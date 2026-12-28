import test from 'node:test'
import assert from 'node:assert/strict'
import { isAssetNSFW, buildNsfwWhere } from '../src/middlewares/nsfwFilter.js'
import { computeNsfwIndex } from '../src/services/nsfwPublishedIndex.service.js'

const bust = {
  id: 37759, title: 'STL - Busto de Gladiador con Espada',
  slug: 'stl---busto-de-gladiador-con-espada',
}

test('Solo se acepta el título revisado y se mantienen las restricciones por relación', () => {
  assert.equal(isAssetNSFW(bust), false)
  for (const changes of [{ id: 12 }, { title: 'Espada' }, { slug: 'otra-espada' },
    { tags: [{ slug: 'nsfw' }] }, { categories: [{ slug: 'armas' }] }]) {
    assert.equal(isAssetNSFW({ ...bust, ...changes }), true)
  }
  const { AND } = buildNsfwWhere(null)
  assert.ok(AND.some(part => part.tags?.none))
  assert.ok(AND.some(part => part.categories?.none))
  assert.deepEqual(AND.find(part => part.OR).OR[0], bust)
})

test('El índice conserva bloqueo de etiquetas incluso para el busto', () => {
  const assets = [bust, { ...bust, id: 12 }].map(row => ({ ...row, status: 'PUBLISHED' }))
  const index = assetIdsWithNsfwLinks => computeNsfwIndex({ assets, assetIdsWithNsfwLinks }).blockedIds
  assert.deepEqual(index([]), [12])
  assert.deepEqual(index([37759]), [12, 37759])
})
