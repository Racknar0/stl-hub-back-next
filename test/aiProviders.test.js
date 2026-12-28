import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { aiClient, requestBody, shapes, configure, charge, trackGoogle } from '../src/services/aiProvider.service.js';
import { privateStore, defaults, areas, loadProviderEnv } from '../src/services/aiRoutingStore.js';
import { classifySingleItem } from '../src/helpers/batchAi/callGoogleBatchScan.js';
import { isAssetNSFW } from '../src/middlewares/nsfwFilter.js';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'stlhub-provider-'));
  t.after(()=>fs.rmSync(dir,{force:true,recursive:true}));
  return privateStore(dir,{OPENAI_API_KEY:secret});
}
const ok = body => async () => ({
  ok:true, json:async()=>({status:'completed', usage:{input_tokens:100,output_tokens:20,total_tokens:120},
    output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(body)}]}]})
});
const args = {contents:['JSON', {inlineData:{mimeType:'image/webp',data:'dGVzdA=='}}]};
const secret = 'sk-'+'fake'.repeat(9);
const selected = {...defaults,providers:Object.fromEntries(areas.map(a=>[a,'openai']))};
const options = {apiKey:'google-test'};

test('Gemini conserva el objeto sin adaptar. El audio nunca pasa por OpenAI',async t=>{
  const db = fixture(t);
  const google = {models:{generateContent:x=>x}};
  const make = area=>aiClient(area,options,shapes.body,{db,google,send:()=>assert.fail()});
  assert.equal(await make('reels').models.generateContent(args),args);
  db.save(selected);
  assert.equal(await make('audio').models.generateContent(args),args);
  assert.equal(db.status().usage.calls,0);
  assert.equal(db.status().geminiUsage.byArea.audio.calls,1);
  assert.equal(db.status().geminiUsage.byArea.reels.calls,1);
  assert.equal(db.status().geminiUsage.priced,0);
});

test('El selector de portadas conserva la opción si escribe un cliente anterior',async t=>{
  const db = fixture(t);
  const {thumbnails,...legacy} = db.config();
  assert.equal(thumbnails,'openai');
  const local = await configure({...legacy,thumbnails:'local'},{db});
  assert.equal(local.thumbnails,'local');
  const update = {...legacy, revision:local.revision};
  await assert.rejects(configure({...update,thumbnails:'gemini'},{db}),/INVALID_CONFIG/);
  assert.equal((await configure(update,{db})).thumbnails,'local');
  const ticket = db.reserve('thumbnails',100,15);
  db.finish(ticket,30);
  assert.equal(db.status().usage.byArea.thumbnails,30);
});

test('Gemini registra llamadas y errores sin datos privados y estima solo el uso medido',async t=>{
  const db = fixture(t);
  assert.equal(db.status().geminiUsage.since,null);
  const answer = {text:secret,usageMetadata:{promptTokenCount:100,totalTokenCount:140}};
  const google = {models:{generateContent:()=>answer}};
  const client = aiClient('support',options,null,{db,google});
  assert.equal(await client.models.generateContent({...args, model:'gemini-3.5-flash-lite'}),answer);
  await trackGoogle('similarity','gemini-embedding-2',()=>({embeddings:[]}),db);
  await trackGoogle('batch','unknown',()=>answer,db);
  const err = new Error(secret);
  await assert.rejects(trackGoogle('translation','gemini-2.5-flash',()=>{throw err;},db),e=>e===err);
  const {geminiUsage:g,usage} = db.status();
  assert.equal(g.cycle,usage.cycle);
  assert.equal(usage.used,0);
  assert.equal(g.calls,4);
  assert.equal(g.errors,1);
  assert.equal(g.tokens,280);
  assert.equal(g.priced,1);
  assert.equal(g.measured,2);
  assert.equal(g.used,130);
  assert.equal(g.byArea.support.used,130);
  assert.equal(g.byArea.similarity.priced,0);
  assert.ok(!JSON.stringify(g).includes(secret));
});

test('la activación valida, no devuelve secretos y conserva la selección si falla',async t=>{
  const db = fixture(t);
  const denied = async()=>({ok:false,status:401});
  await assert.rejects(configure(selected,{db,send:denied}),/OPENAI_401/);
  assert.deepEqual(db.config(),defaults);
  const result=await configure(selected,{db,send:ok({ok:true})});
  assert.ok(!JSON.stringify(result).includes(secret));
  assert.equal(result.usage.used,20);
  await assert.rejects(configure(selected,{db,send:ok({ok:true})}),/STALE/);
  await assert.rejects(configure({...db.config(),key:secret+'2'},{db,send:denied}),/INVALID_CONFIG/);
  assert.equal(db.key(),secret);
  await configure({...defaults,revision:1},{db,send:()=>assert.fail()});
  assert.equal(db.config().providers.reels,'gemini');
  for(const bad of [{monthlyUsd:0},{monthlyUsd:101},{fallback:'yes'},{providers:{audio:'openai'}}]) {
    await assert.rejects(configure({...db.config(),...bad},{db}),/INVALID_CONFIG/);
  }
});

test('la variable externa tiene prioridad, la copia anterior solo se retira tras verificar y se conserva al reiniciar',t=>{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'stlhub-env-'));
  t.after(()=>fs.rmSync(dir,{force:true,recursive:true}));
  const previous = path.join(dir,'credential.json');
  fs.writeFileSync(previous,JSON.stringify({secret}));
  const env={};
  loadProviderEnv(dir,env);
  assert.equal(env.OPENAI_API_KEY,secret);
  assert.equal(fs.existsSync(previous),false);
  const again={};
  loadProviderEnv(dir,again);
  assert.deepEqual(again,env);
  const external={OPENAI_API_KEY:'external'};
  loadProviderEnv(dir,external);
  assert.equal(external.OPENAI_API_KEY,'external');
});

test('el cliente conserva el JSON y los metadatos y solo envía las entradas previstas',async t=>{
  const db=fixture(t);db.save(selected);
  const send=async (url,init)=>{
    assert.equal(url,'https://api.openai.com/v1/responses');
    assert.equal(init.redirect,'error');
    const body=JSON.parse(init.body);
    assert.equal(body.store,false);
    assert.equal(body.input[0].content[1].image_url,'data:image/webp;base64,dGVzdA==');
    assert.equal(body.text.format.schema.additionalProperties,false);
    return ok({body:'Listo'})();
  };
  const result=await aiClient('reels',options,shapes.body,{db,send}).models.generateContent(args);
  assert.equal(JSON.parse(result.text).body,'Listo');
  assert.equal(result.usageMetadata.totalTokenCount,120);
  assert.equal(db.status().usage.byArea.reels,20);
  assert.equal(charge({input_tokens:300000,output_tokens:100}),60075);
  assert.throws(()=>requestBody({contents:[{inlineData:{mimeType:'audio/wav',data:'x'}}]},shapes.body));
  assert.equal(shapes.pins(3,false).properties.variations.minItems,3);
  assert.ok(shapes.pins(1,true).required.includes('imageReview'));
});

test('respaldo técnico opcional. Una reserva simultánea no supera el presupuesto',async t=>{
  const db=fixture(t);db.save({...selected,monthlyUsd:1});
  const google={models:{generateContent:()=>({text:'google'})}};
  const run=send=>aiClient('reels',options,shapes.body,{db,google,send}).models.generateContent(args);
  assert.equal((await run(ok({wrong:true}))).text,'google');
  const pending=db.reserve('reels',950000,1);
  assert.equal((await run(()=>assert.fail())).text,'google');
  assert.equal(db.status().usage.fallbacks,2);
  assert.equal(db.status().geminiUsage.byArea.reels.fallbacks,2);
  assert.equal(db.status().geminiUsage.calls,2);
  db.finish(pending,0);
  db.save({...db.config(),fallback:false});
  await assert.rejects(run(async()=>({ok:false,status:429})),/OPENAI_429/);
  assert.equal(db.status().usage.fallbacks,2);
});

test('Upload Batch mantiene la restricción ante rechazo, salida incompleta o clasificación ilegible',async t=>{
  const db=fixture(t);db.save({...selected,fallback:false});
  const payload={dbCatalog:{categories:[{id:1,name:'Anime',slug:'anime'},{id:2,name:'Adultos',slug:'adultos'}],tags:[]}};
  for(const body of [{status:'completed',output:[{type:'message',content:[{type:'refusal'}]}]},
    {status:'incomplete'}, {status:'completed',output:[]}]) {
    const ai=aiClient('batch',options,null,{db,send:async()=>({ok:true,json:async()=>body})});
    const {results:[out]}=await classifySingleItem(ai,payload,{itemId:42,sourceTitle:'Item'});
    assert.equal(out.categoria.slug,'adultos');
    assert.equal(isAssetNSFW({categories:[out.categoria],tags:out.tags}),true);
  }
});
