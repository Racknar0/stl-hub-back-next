import test from 'node:test'
import assert from 'node:assert/strict'
import { getCommerceContext } from '../src/utils/commerce.js'

test('recupera identidad de cookies, ignora IDs no válidos y normaliza reels', () => {
  for (const utm_campaign of ['reel-113', 'reel_113']) {
    const ctx = getCommerceContext({
      headers: {cookie: 'lang=en; mkt_anon_id=visitor_abc; mkt_session_id=session_abc'},
      body: { userId: 12, anonId: 'x@y.example', tracking: {utm_campaign}, originAssetId:'42', intentAssetId: 2 ** 31, journeyId:'journey_1' },
    })
    assert.deepEqual(ctx, {anonId:'visitor_abc',sessionId:'session_abc',originAssetId:42,intentAssetId:null,reelId:113,journeyId:'journey_1'})
  }
})

test('atribución opcional no lanza con cookies o propiedades corruptas', () => {
  const ctx = getCommerceContext({headers:{cookie:'mkt_session_id=%ZZ'}, body:{originAssetId:[3], intentAssetId:true, reelId:{}, tracking:{utm_campaign:'organic'}}})
  assert.ok(Object.values(ctx).every(v => v === null))
})
