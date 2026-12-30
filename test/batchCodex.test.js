import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { blockedByCodex, importReviews, recordDecision, readReviews, changeReviews, cleanupReviews } from '../src/services/batchCodex.service.js';
import { batchPreviewKey } from '../src/services/batchSourceFolder.js';

const report = [{id:7,folder:'original',reason:'Otra escala',state:'review',candidateId:12},
  {id:8,folder:'anterior',reason:'Copia',state:'archive'}];
const drafts = new Map([[7,{status:'DRAFT',images:['telegram_downloads_organized/original/1.jpg']}]]);
const ingest = data => importReviews(data, report, drafts, new Map([[12,{fileSizeB:1048576n}]]), 'test');
test('Las decisiones sobreviven al reinicio y a reimportar. Una pestaña vieja no puede pisarlas', t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'codex-batch-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'data.json');
  assert.equal(changeReviews(ingest,file),1);
  const first=readReviews(file).items[7];
  assert.equal(first.candidateMB,1);
  assert.ok(blockedByCodex(first));
  const discard=changeReviews(data=>recordDecision(data,7,'discard',first.version),file);
  assert.ok(blockedByCodex(discard));
  assert.throws(()=>changeReviews(data=>recordDecision(data,7,'keep',first.version),file));
  assert.equal(changeReviews(ingest,file),0);
  assert.equal(readReviews(file).history.length,1);
  assert.equal(readReviews(file).items[7].state,'discard');
  const keep=changeReviews(data=>recordDecision(data,7,'keep',discard.version),file);
  assert.equal(blockedByCodex(keep),false);
  assert.equal(blockedByCodex(undefined),false);
  assert.equal(blockedByCodex({state:'clear'}),false);
  changeReviews(data=>cleanupReviews(data,new Set()),file);
  assert.deepEqual(readReviews(file),{items:{},history:[]});
});
test('Rechaza una revisión para otra carpeta',()=>{
  assert.throws(()=>importReviews({items:{},history:[]},[{...report[0],folder:'otra'}],drafts,new Map(),'test'));
});
test('Una foto extraída del ZIP identifica exactamente su carpeta de Telegram', () => {
  const key = batchPreviewKey('telegram_downloads_organized/original');
  const internal = new Map([[7, { status:'DRAFT', images:['batch_previews/' + key + '/render.jpg'] }]]);
  const apply = folder => importReviews({items:{},history:[]},[{...report[0],folder}],internal,new Map(),'test');
  assert.equal(apply('original'), 1);
  assert.throws(() => apply('otra'));
});
