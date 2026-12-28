import test from 'node:test';
import assert from 'node:assert/strict';
import { checkRevision } from '../src/services/reelAudioRevision.js';

test('corregir audio conserva destinos aprobados futuros de un único original', () => {
  const plan = {assetId:3,from:'a'.repeat(64),to:'b'.repeat(64),ids:[4]};
  const row = {id:4,assetId:3,videoPath:'reels/original-'+plan.from+'-file.mp4', status:'PENDING',
    scheduledAt:new Date(Date.now()+3600000),approved:true,platforms:['tumblr'],language:'es',textMode:'manual',
    trendInfo:{plan:{platform:'tumblr',accountId:'blog',language:'es',assetId:3}}};
  checkRevision([row],plan);
  assert.throws(()=>checkRevision([row,row],plan));
  for (const changes of [{assetId:2},{publishing:true},{status:'FAILED'},{id:8},{approved:false},
    {scheduledAt:new Date()},{results:{tumblr:{id:'123'}}},{platforms:['facebook']},{videoPath:'reels/file.mp4'}]) {
    assert.throws(()=>checkRevision([{...row,...changes}],plan));
  }
});
