import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { renderShowcase, showcasePlaylist } from '../src/services/horizontalRender.js';

const run = promisify(execFile);
const opts = {channel:'stl-gratis', language:'en', seed:12};
const inputs = Array.from({length:18},(_,i) => ({
  id:i+1, assetId:300+i, videoPath:'part'+i+'.mp4', title:'Model '+i,
}));
const catalog = Array.from({length:17},(_,i) => ({
  canal:['Ozaru_art','stlgratis','stl-gratis'][i%3], archivo:'track'+i+'.mp3', duracion_s:22,
}));

test('selección musical reproducible y distinta según la semilla, sin repetir piezas', () => {
  const available = [...catalog, {archivo:'rejected.mp3', duracion_s:200, aprobada:false}];
  const select = seed => showcasePlaylist(available,seed,opts.channel,250);
  const tracks = select(12);
  assert.equal(tracks[0].canal, opts.channel);
  assert.deepEqual(tracks,select(12));
  assert.notDeepEqual(tracks,select(13));
  const count = catalog.filter(t=>t.canal===opts.channel).length;
  assert.equal(new Set(Array.from({length:count},(_,i)=>select(i)[0].archivo)).size,count);
  assert.equal(select(count)[0].archivo,select(0)[0].archivo);
  assert.equal(new Set(tracks.map(t => t.archivo)).size,tracks.length);
  assert.ok(tracks.every(t => t.aprobada !== false));
  assert.ok(tracks.reduce((sum,t) => sum+t.duracion_s,0) - 1.2*(tracks.length-1) >= 250);
  assert.throws(() => showcasePlaylist([...catalog,catalog[0]],12,opts.channel,250),/repetida/);
  assert.throws(() => showcasePlaylist(catalog.slice(0,2),12,opts.channel,250),/insuficiente/);
});

test('bloquea cantidades incorrectas, modelos duplicados, identificadores no numéricos y rutas absolutas', async () => {
  await assert.rejects(renderShowcase(inputs.slice(0,17),opts),/18 y 24/);
  await assert.rejects(renderShowcase([...inputs,...inputs.slice(0,7)],opts),/18 y 24/);
  await assert.rejects(renderShowcase([...inputs,{...inputs[0],videoPath:'new.mp4'}],opts),/duplicadas/);
  await assert.rejects(renderShowcase([...inputs,{...inputs[0],assetId:800}],opts),/duplicadas/);
  await assert.rejects(renderShowcase([{...inputs[0],assetId:'<x>'},...inputs.slice(1)],opts),/inválidas/);
  await assert.rejects(renderShowcase([{...inputs[0],videoPath:path.resolve('outside.mp4')},...inputs.slice(1)],opts),/inválida/);
});

// Prueba explícita en una carpeta temporal. Requiere las pistas privadas locales y FFmpeg.
test('mezcla cortes de 5, 10 y 12 s con música continua, cierre y limpieza', {
  skip: process.env.TEST_HORIZONTAL_RENDER !== '1',
}, async () => {
  const cwd = process.cwd();
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(),'showcase-test-'));
  const mediaDir = 'private-media/horizontal/music';
  const catalogFile = 'assets/horizontal/music/catalogo.json';
  try {
    process.chdir(tmp);
    await fs.mkdir('uploads');
    await fs.mkdir(path.dirname(catalogFile),{recursive:true});
    await fs.copyFile(path.join(cwd,catalogFile),catalogFile);
    const list = JSON.parse((await fs.readFile(catalogFile,'utf8')).replace(/^\uFEFF/,''));
    for (const t of list.filter(t => t.duracion_s < 25).slice(0,4)) {
      const dst = path.join(mediaDir,t.archivo);
      await fs.mkdir(path.dirname(dst),{recursive:true});
      await fs.copyFile(path.join(cwd,dst),dst);
    }
    const models = inputs.slice(0,3);
    for (const [i,m] of models.entries()) {
      await run('ffmpeg',['-v','error','-f','lavfi','-i','color=c=teal:size=180x320:rate=24',
        '-t',String([5,10,12][i]),'-c:v','libx264',path.join('uploads',m.videoPath)]);
    }
    const output = await renderShowcase(models,{...opts,preview:true});
    assert.equal(output.durationSec,40);
    assert.ok(output.music.length > 1);
    assert.equal(output.sizeB,(await fs.stat(path.join('uploads',output.relPath))).size);
    assert.deepEqual(await fs.readdir('uploads/horizontal'),['completed']);
    const {stdout} = await run('ffprobe',['-v','error','-show_streams','-of','json',path.join('uploads',output.relPath)]);
    const {streams} = JSON.parse(stdout);
    assert.equal(streams[0].nb_frames,'960');
    assert.equal(streams[1].codec_name,'aac');
    await fs.unlink(path.join('uploads',models[2].videoPath));
    await assert.rejects(renderShowcase(models,{...opts,preview:true}),/ENOENT/);
    assert.equal((await fs.readdir('uploads/horizontal/completed')).length,1);
  } finally {
    process.chdir(cwd);
    await fs.rm(tmp,{recursive:true,force:true});
  }
});
