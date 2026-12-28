// Comprobación explícita de pago, sin escrituras en el catálogo ni llamadas de publicación.
import 'dotenv/config';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { storage, areas, model } from '../src/services/aiRoutingStore.js';
import { aiClient, shapes } from '../src/services/aiProvider.service.js';
import { classifySingleItem } from '../src/helpers/batchAi/callGoogleBatchScan.js';
import { generatePinVariations } from '../src/services/pinterestAi.service.js';
import { generateReelTexts } from '../src/services/reelsAi.service.js';
import { getGeminiChatDecision } from '../src/services/supportChatGemini.service.js';

const status = storage.status();
console.log(JSON.stringify(status));
if (!process.argv.includes('--probe')) process.exit(0);
assert.ok(status.connected && areas.every(a=>status.providers[a]==='openai'));
const photo=await sharp({create:{width:128,height:128,channels:3,background:'#2563eb'}}).png().toBuffer();
const picture={inlineData:{mimeType:'image/png',data:photo.toString('base64')}};
const demo={title:'Maceta hexagonal',titleEn:'Hexagonal planter',description:'A 3D printable planter',tags:[],categories:[]};
const client=area=>aiClient(area,{}).models;
async function check(area,probe) {
  try {
    const before=storage.status().usage;
    assert.ok(await probe());
    const after=storage.status().usage;
    assert.ok(after.byArea[area] > (before.byArea[area] || 0) && after.fallbacks===before.fallbacks && after.errors===before.errors);
    console.log(area,'OK');
  } catch { process.exitCode=1; console.error(area,'FAILED'); }
}
await check('assets', async()=>{
  const data=await client('assets').generateContent({contents:['What is the main color in English? Use one lowercase word in body.',picture],config:{responseJsonSchema:shapes.body}});
  return data.modelVersion===model && /blue/i.test(JSON.parse(data.text).body);
});
await check('batch', async()=>{
  const payload={dbCatalog:{categories:[{id:1,name:'Macetas',nameEn:'Planters',slug:'macetas'}],tags:[]}};
  const {results:[item]}=await classifySingleItem(aiClient('batch',{}),payload,{sourceTitle:demo.title,itemId:1});
  return item.nombre.es && item.descripcion.en && item.categoria.slug==='macetas' && item.tags.length===3;
});
await check('reels', async()=>{
  const reel=await generateReelTexts({asset:demo});
  return reel.youtubeTitle && reel.facebookCaption && reel.instagramCaption;
});
await check('pinterest',async()=>{
  const {variations:[pin]}=await generatePinVariations(demo);
  return pin.pinTitle && pin.pinDescription;
});
await check('translation',async()=>{
  const data=await client('translation').generateContent({contents:'Translate "azul" to English in the translation field.',
    config:{responseJsonSchema:{type:'object',properties:{translation:{type:'array',items:{type:'string'}}}}}});
  return /blue/i.test(JSON.parse(data.text).translation[0]);
});
await check('support',async()=>Boolean((await getGeminiChatDecision({message:'Hola',locale:'es',history:[]}))?.text));
console.log(JSON.stringify(storage.status().usage));
