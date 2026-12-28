import test from 'node:test';
import assert from 'node:assert/strict';
import { addReelPreviews } from '../src/services/reelPreviews.js';

test('744 destinos comparten sus 93 portadas sin consultas ni cambios en los planes', async () => {
  const posts = Array.from({ length: 744 }, (_, i) => ({
    videoPath: 'reels/' + Math.floor(i/8) + '.mp4', assetId: 1,
    trendInfo: { plan: i%8 === 6 ? { cover: 'reels/' + Math.floor(i/8) + '.jpg' } : { frameMs: 750 } },
  }));
  await addReelPreviews({}, posts);
  assert.equal(new Set(posts.map(p => p.previewImage)).size, 93);
  assert.equal(posts[0].previewImage, 'reels/0.jpg');
  assert.deepEqual(posts[0].trendInfo.plan, { frameMs: 750 });
});

test('históricos con y sin imagen válida en una sola consulta', async () => {
  let calls = 0;
  const db = { asset: { findMany: async ({ where }) => {
    calls++;
    assert.deepEqual(where.id.in, [1,2,3]);
    return [{ id:1, images:['images/a.webp'] }, { id:2, images:'["images/b.jpg"]' }, { id:3, images:'incompleto' }];
  } } };
  const posts = [1,2,1,3,null].map(assetId => ({ assetId }));
  await addReelPreviews(db, posts);
  assert.equal(calls, 1);
  assert.deepEqual(posts.map(p => p.previewImage), ['images/a.webp','images/b.jpg','images/a.webp',null,null]);
});
