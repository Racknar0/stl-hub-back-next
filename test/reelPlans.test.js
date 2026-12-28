import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { parseManifest, draftData, ORIGINAL_PREFIX, bogotaTime, checkSlot } from '../src/utils/reelOriginals.js';
import { applyMonth, reviewHybrid, coverage } from '../src/services/reelPlans.service.js';
import { acceptsCoverFile, replaceCover, normalizeCover, runCovers } from '../src/services/reelCovers.service.js';

const day = '2099-01-01';
const now = +bogotaTime(day,'06:00');
const single = ['tumblr','pinterest','bluesky','mastodon'];
const make = (id,platform,time='08:00',date=day,accountId='A') => ({
  ...draftData({assetId:1,language:'en',title:'Title',description:'Base',hashtags:['Print3D'],day:date,time,platform,accountId,hybrid:true}, 'test'),
  id, publishing:false, videoPath:ORIGINAL_PREFIX + id + '.mp4', updatedAt:new Date(now),
});
function db(rows,existing=[]) {
  const writes = [];
  const database = { $transaction: fn => fn({reelPost:{
    findMany:async ({where}) => where.id ? rows : existing,
    update:async ({data}) => { writes.push(data); },
  }}) };
  return { database, writes, run:() => applyMonth(database,rows.map(({ id,updatedAt })=>({id,updatedAt})),now) };
}
test('solo Instagram y YouTube admiten adjuntar imagen desde nuestro publicador',async () => {
  for (const network of [...single,'facebook','threads']) {
    assert.equal(acceptsCoverFile(network),false);
    const row=make(1,network);
    await assert.rejects(replaceCover({reelPost:{findUnique:async()=>row}},1,Buffer.from('test')),/no envía una portada/);
  }
  for (const network of ['youtube','instagram']) assert.equal(acceptsCoverFile(network),true);
});

test('enero completo, tres vídeos por día, ocho redes por vídeo con reservas sin aprobación',async () => {
  const rows=[];
  for (let d=1; d<=31; d++) for(const time of ['08:00','14:00','20:00']) {
    for(const p of [...single,'youtube','facebook','instagram','threads']) {
      rows.push(make(rows.length+1,p,time,'2099-01-'+String(d).padStart(2,'0'),single.includes(p)?'A':time));
    }
  }
  const {run,writes}=db(rows);
  assert.equal((await run()).scheduled,744);
  assert.ok(writes.every(w=>w.approved===false && w.scheduledAt instanceof Date));
  assert.equal(writes.at(-1).scheduledAt.toISOString(),'2099-02-01T01:00:00.000Z');
});
test('los conflictos rechazan el lote completo sin mover la cola',async () => {
  for(const p of single) {
    const rows=['08:00','14:00','20:00','21:00'].map((time,i)=>make(i+1,p,time));
    const bad=db(rows);
    await assert.rejects(bad.run(), /tres reels/);
    assert.equal(bad.writes.length,0);
    const taken=db(rows.slice(0,2),[{ ...make(9,p), scheduledAt:bogotaTime(day,'14:00') }]);
    await assert.rejects(taken.run(),/repetido/);
    assert.equal(taken.writes.length,0);
    assert.throws(()=>checkSlot(rows[0],bogotaTime(day,'09:00'),[{...rows[0],scheduledAt:bogotaTime(day,'08:00')}]));
  }
  await assert.rejects(db([make(1,'youtube'),make(2,'youtube','15:00')]).run(),/un reel/);
  await assert.rejects(db([make(1,'youtube','01:00')]).run(),/vencida/);
  await assert.rejects(db([{...make(1,'youtube'),approved:true}]).run(),/modificado/);
});
test('cobertura por cuenta, los borradores y errores no prolongan una racha',()=>{
  const rows=['01','02','03','04'].map((d,i)=>({...make(i+1,'youtube'),approved:i!==1,scheduledAt:bogotaTime('2099-01-'+d,'08:00')}));
  rows.push({...make(6,'youtube','08:00',day,'B'),status:'FAILED',scheduledAt:bogotaTime(day,'08:00')});
  assert.deepEqual(coverage(rows,now).map(r=>[r.days,r.nextGap]),[[1,'2099-01-02'],[0,day]]);
});
test('no permite TikTok, frame inválido ni tipos de configuración ambiguos',()=>{
  const entry={ platform:'pinterest',day,time:'09:30',language:'es',title:'Nombre',description:'Texto',accountId:'A' };
  const parse=overrides=>parseManifest({assetId:3,file:'a.mp4',destinations:[{...entry,...overrides}]},'a.mp4');
  for(const item of [{platform:'tiktok'},{frameMs:-1},{hybrid:'true'},{platform:'youtube',frameMs:1500}]) assert.throws(()=>parse(item));
  assert.equal(parse({frameMs:1000,hybrid:true})[0].frameMs,1000);
});
test('modo híbrido solo propone, ni siquiera un fallo toca la base',async () => {
  const row={ ...make(8,'youtube'), scheduledAt:bogotaTime(day,'08:00') };
  const writes=[];
  const prisma={asset:{findUnique:async()=>({tags:[{nameEn:'Winged Lion'}]})},
    reelPost:{findMany:async()=>[row],updateMany:async({data})=>writes.push(data)}};
  for (const query of [async()=>({news:['Winged Lion']}),async()=>({news:['Football']}),async()=>{throw new Error()}]) await reviewHybrid(prisma,query,now);
  assert.deepEqual(writes.map(d=>d.trendInfo.review.state),['suggested','unrelated','failed']);
  assert.equal(writes[0].trendInfo.review.tag,'WingedLion');
  assert.ok(writes.every(d=>Object.keys(d).join()==='trendInfo'));
  row.trendInfo=writes[0].trendInfo;
  await reviewHybrid(prisma,()=>assert.fail(),now);
  assert.equal(writes.length,3);
});
test('validación real de proporción, formato y bytes de miniatura',async()=>{
  const sample=height=>sharp({create:{width:720,height,channels:3,background:'#fff'}}).png().toBuffer();
  assert.equal((await sharp(await normalizeCover(await sample(1280))).metadata()).format,'jpeg');
  await assert.rejects(normalizeCover(await sample(720)));
  await assert.rejects(normalizeCover(Buffer.from('no image')));
});
test('miniatura diferida aguarda procesamiento, luego se aplica sin volver a publicar',async()=>{
  const row=make(7,'youtube');
  row.status='PUBLISHED';
  row.results={'youtube:A':{id:'video'}};
  row.trendInfo.plan.cover='reels/cover-12345678-1234-1234-1234-123456789abc.jpg';
  row.trendInfo.coverJob={state:'pending',attempts:0,next:0};
  const prisma={reelPost:{findMany:async()=>[row],updateMany:async({data})=>Object.assign(row,data)}};
  await runCovers(prisma,async()=> 'pending',now);
  await runCovers(prisma,async()=>assert.fail(),now+2000);
  assert.equal(row.trendInfo.coverJob.attempts,1);
  await runCovers(prisma,async({videoId})=>{assert.equal(videoId,'video');return 'done';},now+61000);
  assert.equal(row.trendInfo.coverJob.state,'done');
  assert.equal(row.status,'PUBLISHED');
});

test('cola anterior distingue todas las cuentas de una selección vacía y excluye TikTok',()=>{
  const rows=[{platforms:['youtube','facebook','pinterest','tiktok'],youtubeChannels:null,facebookPages:[],status:'PENDING',approved:true,scheduledAt:bogotaTime(day,'10:00')}];
  assert.deepEqual(coverage(rows,now).map(c=>[c.platform,c.accountId,c.coveredDates]),[['youtube','*',[day]],['pinterest','*',[day]]]);
});
