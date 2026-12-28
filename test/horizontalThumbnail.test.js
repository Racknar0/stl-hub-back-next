import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import sharp from 'sharp';
import { renderThumbnail, thumbnailDesign, hybridPlacement } from '../src/services/horizontalThumbnail.js';

const channels = ['Ozaru_art', 'stlgratis', 'stl-gratis'];

test('rotación en Bogotá: un titular por lado y un formato horizontal cada día',()=>{
  const seen = channels.map(()=>new Set());
  for (let i=0;i<31;i++) {
    const day=new Date(Date.UTC(2026,11,28+i)).toISOString().slice(0,10);
    const slots=channels.map((channel,k)=>{
      const p=hybridPlacement(channel,day);
      seen[k].add(p);
      return ['top','bottom'].includes(p)?'banner':p.split('-')[0];
    });
    assert.deepEqual(slots.sort(),['banner','left','right']);
  }
  assert.deepEqual(seen.map(s=>s.size),[6,6,6]);
});

test('miniaturas: 1.200 diseños por canal y sin repeticiones consecutivas, incluso al reiniciar el ciclo', () => {
  const all = new Set();
  for (const channel of channels) {
    const keys = ['background', 'layout', 'typography', 'palette'];
    const options = keys.map(() => new Set());
    let last = thumbnailDesign(channel, 1199);
    for (let seed = 0; seed < 1200; seed++) {
      const design = thumbnailDesign(channel, seed);
      keys.forEach((key, index) => {
        options[index].add(design[key]);
        assert.notEqual(design[key], last[key]);
      });
      all.add(JSON.stringify(design));
      last = design;
    }
    assert.deepEqual(options.map(set => set.size), [10, 6, 5, 4]);
    assert.deepEqual(thumbnailDesign(channel, 0), thumbnailDesign(channel.toLowerCase(), 1200));
  }
  assert.equal(all.size, 3600);
});

test('miniaturas: rechaza opciones incorrectas y duplicados', async () => {
  const options = { channel:'Ozaru_art', language:'es', seed:1, outputPath:path.resolve('never.jpg') };
  for (const seed of [-1, 2.3, undefined, '3']) assert.throws(() => thumbnailDesign('stlgratis', seed), /semilla/);
  for (const channel of ['tiktok', '__proto__', '']) assert.throws(() => thumbnailDesign(channel, 0), /Canal/);
  await assert.rejects(renderThumbnail([], { ...options, language:'fr' }), /Idioma/);
  await assert.rejects(renderThumbnail([], { ...options, outputPath:'path.jpg' }), /absoluta/);
  await assert.rejects(renderThumbnail([], { ...options, outputPath:path.resolve('file.mp4') }), /JPG/);
  const duplicates = [{assetId:1, videoPath:'a.mp4'}, {assetId:1, videoPath:'b.mp4'}, {assetId:2, videoPath:'a.mp4'}];
  await assert.rejects(renderThumbnail(duplicates, options), /tres modelos distintos/);
});

test('miniaturas: genera las seis composiciones con FFmpeg, conserva los tres colores y no abre archivos externos', async t => {
  const initial = process.cwd();
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'horizontal-thumbnail-'));
  t.after(async () => {
    process.chdir(initial);
    await fs.rm(temp, { recursive:true, force:true });
  });
  process.chdir(temp);
  await fs.mkdir('uploads');
  const opts = { channel:'stlgratis', seed:0, language:'en', outputPath:path.resolve('out.jpg') };
  const models = ['red', 'lime', 'blue'].map((color, index) => ({ id:index+1, assetId:index+1, videoPath:color + ' shot.mp4' }));
  await fs.writeFile('outside.mp4', 'outside');
  await assert.rejects(renderThumbnail([{videoPath:'../outside.mp4'}, ...models], opts), /fuera de uploads/);
  await assert.rejects(renderThumbnail([{videoPath:path.resolve('outside.mp4')}, ...models], opts), /Ruta/);
  await assert.rejects(renderThumbnail(models, opts), { code:'ENOENT' });
  for (const model of models) {
    const color = model.videoPath.split(' ')[0];
    execFileSync('ffmpeg', ['-loglevel', 'error', '-nostdin', '-f', 'lavfi', '-i', 'color=c=' + color + ':s=90x160:d=10:r=4',
      '-c:v', 'mpeg4', path.join('uploads', model.videoPath)], { windowsHide:true, timeout:15000 });
  }
  const layouts = new Set();
  const variants = [0, 1, 2, 3, 4, 5].map(seed => ['stlgratis', seed]);
  variants.push(['Ozaru_art', 0], ['stl-gratis', 0]);
  for (const [channel, seed] of variants) {
    const design = await renderThumbnail([models[0], { ...models[0], videoPath:'missing.mp4' }, ...models.slice(1)], {
      ...opts, language: channel === 'Ozaru_art' ? 'es' : 'en', seed, channel
    });
    assert.deepEqual(design, thumbnailDesign(channel, seed));
    layouts.add(design.layout);
    const jpg = await fs.readFile(opts.outputPath);
    const info = await sharp(jpg).metadata();
    assert.deepEqual([info.width, info.height, info.format], [1280, 720, 'jpeg']);
    assert.ok(jpg.length < 2000000);
    const pixels = await sharp(jpg).resize(128, 72).raw().toBuffer();
    const counts = [0, 0, 0];
    for (let i = 0; i < pixels.length; i += 3) {
      for (let c = 0; c < 3; c++) {
        if (pixels[i+c] > 220 && pixels[i+(c+1)%3] < 35 && pixels[i+(c+2)%3] < 35) counts[c]++;
      }
    }
    assert.ok(counts.every(n => n > 800), 'Falta una foto completa en ' + design.layout);
  }
  assert.equal(layouts.size, 6);
  const failed = await renderThumbnail(models, {...opts,hybrid:true,getScene:async()=>{throw new Error('private');}});
  assert.equal(failed.mode,'local');
  assert.equal(failed.reason,'COMPOSITION');
  const data = await fs.readFile(opts.outputPath);
  const sheet = await sharp(data).resize(1536,1024,{fit:'fill'}).png().toBuffer();
  for (const [channel,seed] of variants) {
    const design = await renderThumbnail(models, {...opts,channel,seed,hybrid:true,getLetters:async()=>({data:sheet}),getScene:async (theme,options)=>{
      assert.equal(options.prepare,false);
      return {data,cached:true,cost:0};
    }});
    assert.equal(design.mode,'hybrid');
    assert.equal(design.typography.includes('letters'),channel !== 'Ozaru_art');
    const meta=await sharp(opts.outputPath).metadata();
    assert.deepEqual([meta.width,meta.height,meta.format],[1280,720,'jpeg']);
  }
});
