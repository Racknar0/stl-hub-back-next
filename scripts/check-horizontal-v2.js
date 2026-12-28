// Ensayo sin publicaciones ni escrituras en base de datos. --render genera archivos de prueba temporales.
import 'dotenv/config';
import assert from 'node:assert/strict';
import { rehearse, prisma } from '../src/services/horizontalShowcase.service.js';

try {
  const render=process.argv.includes('--render');
  // --covers permite una llamada de pago por canal solo cuando falta su fondo privado.
  const check=await rehearse({render,covers:process.argv.includes('--covers'),personalize:process.argv.includes('--personalize')});
  console.log(JSON.stringify(check));
  const ids=check.plans.flatMap(plan=>plan.assets);
  assert.equal(ids.length,new Set(ids).size,'Figuras repetidas');
  for(const plan of check.plans){
    assert.ok(plan.assets.length>=18 && plan.assets.length<=24,'Revisar capacidad de '+plan.channelName);
    assert.equal(plan.seconds,(plan.assets.length+1)*10);
  }
  if(render && check.plans.length) {
    const first=check.plans[0];
    assert.equal(first.rendered.duration,first.seconds);
    assert.ok(first.rendered.tracks>0 && first.rendered.bytes>0);
  }
} finally {await prisma.$disconnect();}
