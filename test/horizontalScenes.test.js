import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import sharp from 'sharp';
import { sceneFor, sceneCost, letterSheet } from '../src/services/horizontalScenes.js';
import { privateStore } from '../src/services/aiRoutingStore.js';

test('el fondo se prepara una vez, sin enviar imágenes, y el montaje diario no consume API',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'scene-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const store=privateStore(dir,{OPENAI_API_KEY:'test'});
  const result=await sharp(Buffer.from('<svg width="1280" height="720"><rect width="1280" height="720" fill="red"/><rect width="640" height="720" fill="white"/></svg>')).jpeg().toBuffer();
  let calls=0;
  const send=async (url,req)=>{
    calls++;
    const data=JSON.parse(req.body);
    assert.equal(data.store,false);
    assert.equal(data.tool_choice.type,'image_generation');
    assert.equal(typeof data.input,'string');
    return {ok:true,json:async()=>({usage:{input_tokens:100,output_tokens:80},output:[{
      type:'image_generation_call',result:result.toString('base64'),usage:{input_tokens:200,output_tokens:1000}
    }]})};
  };
  const params={dir,store,send};
  await assert.rejects(sceneFor('atelier',params),/NO_SCENE/);
  await assert.rejects(sceneFor('../bad',params),/UNKNOWN_THEME/);
  assert.equal(calls,0);
  const first=await sceneFor('atelier',{...params,prepare:true});
  assert.equal(first.cost,31050);
  assert.equal(first.cached,false);
  assert.equal((await sceneFor('atelier',params)).cached,true);
  assert.equal((await sceneFor('atelier',{...params,prepare:true})).cost,0);
  assert.equal(store.status().usage.byArea.thumbnails,31050);
  await assert.rejects(sceneFor('atelier',{...params,store:{config:()=>({thumbnails:'local'})}}),/LOCAL_SELECTED/);
  assert.equal(calls,1);
  assert.equal(sceneCost({},{}),150000);
  await assert.rejects(sceneFor('gallery',{...params,prepare:true,send:async()=>({ok:false,status:403})}),/OPENAI_403/);
  assert.equal(store.status().usage.used,31050);
  assert.equal(store.status().usage.errors,1);
  await fs.writeFile(path.join(dir,'atelier-v1.jpg'),Buffer.from('bad'));
  await assert.rejects(sceneFor('atelier',params),/INVALID_CACHE/);
  await assert.rejects(sceneFor('studio',{...params,prepare:true,store:{config:()=>({}),key:()=>''}}),/KEY_REQUIRED/);
  assert.equal(calls,1);
  const sheet=await letterSheet('studio',{...params,prepare:true});
  await assert.rejects(letterSheet('studio',params));
  assert.equal((await letterSheet('studio',{...params,approve:sheet.hash})).cached,true);
  assert.equal((await letterSheet('studio',params)).hash,sheet.hash);
  assert.equal(calls,2);
});
