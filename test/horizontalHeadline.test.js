import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { heroHeadline } from '../src/services/horizontalHeadline.js';

test('titular individual, verificación ciega y reuso limitado al mismo montaje', async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'headline-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const params={hero:{assetId:12,assetTitle:'Dragón rojo'},channel:'Ozaru_art',day:'2026-12-28',language:'es',placement:'right',seed:1};
  let calls=0,transcript='DRAGÓN ROJO';
  const ask=async (prompt,data,schema)=>{
    calls++;
    if (schema.clear) {
      assert.ok(data[0].inlineData.data.length>100);
      assert.ok(!prompt.includes('DRAGÓN'));
      return {transcript,clear:true};
    }
    return {phrase:'DRAGÓN ROJO',artDirection:'Blood red brush strokes with gold edges'};
  };
  const draw=async prompt=>{
    assert.ok(prompt.includes('DRAGÓN ROJO'));
    return {data:await sharp({create:{width:1200,height:800,channels:3,background:'white'}}).jpeg().toBuffer()};
  };
  const deps={dir,ask,draw};
  assert.equal(await heroHeadline({...params,cachedOnly:true},deps),null);
  assert.equal(calls,0);
  assert.equal((await heroHeadline(params,deps)).cached,false);
  assert.equal((await heroHeadline(params,deps)).cached,true);
  assert.equal(calls,2);
  transcript='DRAGON ROJO';
  await assert.rejects(heroHeadline({...params,day:'2026-12-29'},deps),/UNREADABLE/);
  assert.equal(calls,4);
  assert.equal((await fs.readdir(dir)).length,1);
  const reviewed={...params,day:'2026-12-29',preview:true,cachedOnly:true,review:{assetId:12,phrase:'DRAGÓN ROJO',hash:'bad'}};
  const proof=await draw('DRAGÓN ROJO');
  await fs.writeFile(path.join(dir,'Ozaru_art-proof.jpg'),proof.data);
  await assert.rejects(heroHeadline(reviewed,deps),/PROOF_CHANGED/);
  reviewed.review.hash=(await import('node:crypto')).createHash('sha256').update(proof.data).digest('hex');
  assert.equal((await heroHeadline(reviewed,deps)).phrase,'DRAGÓN ROJO');
  assert.equal(calls,4);
});
