import test from 'node:test';
import assert from 'node:assert/strict';
import { canRetry413, videoRate, ceiling, deliverHorizontal } from '../src/services/facebookDelivery.js';
import { fileURLToPath } from 'node:url';

test('horizontal pequeño conserva el archivo y se envía una sola vez', async () => {
  const file = fileURLToPath(import.meta.url);
  const sent = [];
  const result = await deliverHorizontal(file, p => { sent.push(p); return 47; });
  assert.deepEqual(sent,[file]);
  assert.equal(result,47);
});
test('presupuesto incluye margen para audio y contenedor', () => {
  for (const s of [180,200,300]) assert.ok((videoRate(s)+160)*s*125 < ceiling);
  for (const s of [0,NaN,Infinity,-1,7200]) assert.throws(() => videoRate(s));
});
test('solo un rechazo inequívoco de tamaño en la página pendiente es reintentable', () => {
  const fb = {pageId:'p',error:'Facebook no pudo recibir el video: HTTP 413'};
  const record = {status:'PUBLISHED',youtubeVideoId:'v',tags:{facebook:fb}};
  assert.equal(canRetry413(record,'p'),true);
  assert.equal(canRetry413(record,'q'),false);
  for (const changes of [{fbPostId:'id'},{fbSynced:true},{status:'FAILED'},{youtubeVideoId:null},
    {tags:{facebook:{...fb,error:'HTTP 500'}}},{tags:{facebook:{...fb,url:'u'}}}]) {
    assert.equal(canRetry413({...record,...changes},'p'),false);
  }
});
