import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { blurRegions, blurBatchQrImage } from '../src/services/batchQrDetector.service.js';
import { planPhotoReview, coverFirst, riskFor } from '../src/services/batchPhotoPolicy.js';

const link = (top=900) => ({id:'a',kind:'text',text:'T.ME/Example',textType:'telegramLink',
  decision:null,box:{left:300,top,width:400,height:40}});
const photo = (...findings) => ({path:'one', width:1000,height:1000,findings});
const plan = (...images) => planPhotoReview({images});

test('Conserva los sellos repetidos y las decisiones previas',()=>{
  const mark={...link(),text:'@ArchiveStl',textType:'socialText'};
  const f=photo(mark,{...mark,id:'b'},{...mark,id:'c',decision:'blur'});
  plan(f);
  assert.deepEqual(f.findings.map(x=>x.decision),['discard','discard','blur']);
});
test('Enlace periférico con margen pequeño y vista previa sin alterar la fuente',async()=>{
  const f=photo(link());
  plan(f);
  assert.equal(f.findings[0].decision,'blur');
  assert.equal(blurRegions(f)[0].height,48);
  const input=await sharp({create:{width:1000,height:1000,channels:3,background:'white'}}).png().toBuffer();
  const original=Buffer.from(input);
  const preview=await blurBatchQrImage(input,f);
  assert.ok(preview.length);
  assert.deepEqual(original,input);
});
test('Bloquea zonas centrales, exceso acumulado, QR posible y foto ausente',()=>{
  const f=photo(link(450),{...link(),kind:'possible',id:'b'});
  assert.ok(plan(f).codexPhoto.reason);
  assert.deepEqual(f.findings.map(x=>x.decision),[null,null]);
  const g=photo(...[800,855,910].map((top,id)=>({...link(top),id})));
  assert.ok(plan(g).codexPhoto.reason);
  assert.throws(()=>plan());
});
test('Respeta portada manual y prioriza foto limpia. No permite ignorar un QR leído',()=>{
  const images=[photo(link()),{...photo(),path:'two'}];
  assert.equal(plan(...images).cover,'two');
  assert.equal(planPhotoReview({images,cover:'one'}).cover,'one');
  assert.deepEqual(coverFirst(['one','two'],'two'),['two','one']);
  assert.throws(()=>planPhotoReview({images:[photo({...link(),kind:'decoded'})]},{a:'discard'}));
  assert.ok(riskFor(photo({...link(450),kind:'decoded',decision:'blur'}),true));
});
