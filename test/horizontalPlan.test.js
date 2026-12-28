import test from 'node:test';
import assert from 'node:assert/strict';
import { channels, collectSources, dailySlots, clock, describe, planModels, shiftDay } from '../src/services/horizontalPlan.js';
import { claimDay, bogotaDay, rotatePages, publicModel } from '../src/services/horizontalShowcase.service.js';

const day='2026-12-31';
const released={approved:true,status:'PUBLISHED',publishedAt:new Date(day+'T17:00:00Z')};
const pool=Array.from({length:66},(_,i)=>({id:i+1,assetId:i+101,facebookEligible:true,
  modelUrl:'https://stlgratis.com/asset/item-'+i,assetTitle:'STL - Figura '+i}));

test('tres horarios en Bogotá, incluso en el cambio de mes',()=>{
  assert.equal(bogotaDay(),bogotaDay(Date.now()));
  assert.equal(bogotaDay('2027-01-01T04:59:00Z'),day);
  assert.deepEqual(dailySlots(day,'15:00').map(s=>clock(s.at)),['15:00','17:00','19:00']);
  assert.equal(clock(dailySlots(day,'19:59')[2].at),'23:59');
  assert.throws(()=>dailySlots(day,'20:00'));
  assert.equal(shiftDay(day,1),'2027-01-01');
});

test('72 destinos dan nueve modelos solo al estrenarse con ID real y corte disponible',()=>{
  const platforms=['youtube','facebook','threads','instagram','mastodon','tumblr','pinterest','bluesky'];
  const rows=Array.from({length:72},(_,i)=>({...released,id:i+1,assetId:1+Math.floor(i/8),
    videoPath:'reels/original-'+Math.floor(i/8)+'.mp4',results:{target:{id:'ok'}},trendInfo:{plan:{platform:platforms[i%8]}}}));
  const run=()=>collectSources(rows,r=>'cut'+r.assetId,()=>true,Date.parse('2027-01-01'));
  assert.equal(run().length,9);
  assert.equal(collectSources(rows,()=>null,()=>true,Date.parse('2027-01-01')).length,0);
  rows[1].approved=false;
  assert.equal(run().find(m=>m.assetId===1).facebookEligible,false);
  rows[0].results={};
  rows[8].simulated=true;
  rows[16].publishedAt=new Date('2027-01-02');
  rows[24].approved=false;
  rows[32].status='READY';
  assert.equal(run().length,4);
});

test('tres canales sin repetir figuras en el día con 54 a 66 modelos disponibles',()=>{
  for (let n=54;n<=66;n++) {
    const history=[];
    for (const channel of channels) {
      const params={pool:pool.slice(0,n),history,channel,day};
      const selection=planModels(params);
      assert.ok(selection.length>=18 && selection.length<=24);
      const ids=selection.map(m=>m.id);
      assert.deepEqual(planModels({...params,selectionIds:ids}),selection);
      assert.throws(()=>planModels({...params,selectionIds:Array(18).fill(1)}));
      history.push({...released,channelName:channel,assets:selection.map(m=>m.assetId)});
      assert.throws(()=>planModels({...params,selectionIds:ids}));
    }
    const all=history.flatMap(h=>h.assets);
    assert.equal(new Set(all).size,all.length);
  }
});

test('apertura reciente, control por red y capítulos cada diez segundos',()=>{
  const history=[{...released,publishedAt:new Date('2026-12-30T16:00Z'),channelName:channels[0],assets:[101]}];
  const options={pool:[{...pool[0],facebookEligible:false},...pool.slice(1)],history,day,channel:channels[0]};
  assert.equal(planModels(options)[0].id,2);
  assert.throws(()=>planModels({...options,facebook:true,heroId:1}));
  const models=planModels({...options,heroId:1});
  const text=describe(models,channels[0],'es',0);
  assert.equal(text.totalDurationSec,(models.length+1)*10);
  assert.equal(text.timestamps[6].time,'1:00');
  assert.ok(text.title.includes('Figura 0') && text.title.length<=95);
  for (const m of models) assert.ok(text.description.includes(m.modelUrl));
});

test('los capítulos admiten Premium público y excluyen borradores o enlaces restringidos',()=>{
  const model={status:'PUBLISHED',isPremium:true,slug:'figura',title:'Figura',tags:[],categories:[]};
  assert.equal(publicModel(model),true);
  assert.equal(publicModel({...model,status:'DRAFT'}),false);
  assert.equal(publicModel({...model,slug:''}),false);
  assert.equal(publicModel({...model,tags:[{slug:'nsfw'}]}),false);
  assert.equal(publicModel({...model,categories:[{slug:'nsfw'}]}),false);
  assert.equal(publicModel({...model,title:'Figura NSFW'}),false);
});

test('Facebook rota a partir del último éxito y tolera una página desconectada',()=>{
  const pages=['1','2','3'].map(id=>({id}));
  assert.deepEqual(rotatePages(pages,'2',4).map(p=>p.id),['3','1','2','3']);
  assert.deepEqual(rotatePages(pages,'4',1),[pages[0]]);
  assert.deepEqual(rotatePages([],'4',1),[]);
});

test('dos procesos no pueden reclamar el mismo turno',async()=>{
  let row;
  const db={systemSetting:{
    findUnique:async()=>row,
    create:async({data})=>{if(row) throw Object.assign(Error(),{code:'P2002'}); row=data;},
    updateMany:async({where,data})=>{
      if(row.value!==where.value) return {count:0};
      row=data;return {count:1};
    }
  }};
  for(const date of [day,shiftDay(day,1)]){
    const claims=await Promise.all([claimDay('slot',date,db),claimDay('slot',date,db)]);
    assert.equal(claims.filter(Boolean).length,1);
    assert.equal(await claimDay('slot',date,db),false);
  }
});
