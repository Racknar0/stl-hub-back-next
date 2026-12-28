import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { model, storage } from './aiRoutingStore.js';

// Solo el ensayo explícito pide imágenes. Los montajes automáticos nunca hacen llamadas de pago.
const scenes = {
  atelier: 'A real miniature painter’s oak workbench, splashes of carmine and ochre, worn paintbrushes and pigment jars, warm brass task light from upper left, burnt orange rim lighting, flecks of gold dust',
  gallery: 'An opulent art collector’s empty glass display cases, deep sapphire midnight walls, black marble, gleaming brass mouldings with narrow warm spotlights and prismatic reflections',
  studio: 'A professional small resin printing lab, brushed black steel, translucent amber machine covers, petrol blue task lights, silver bench tools, a cyan reflection on the worktop'
};
const reserve = 150000;
const area = 'thumbnails';
const fail = code => Object.assign(new Error(code), { sceneCode:code });

export function sceneCost(response, item) {
  const u = response?.usage;
  const image = item?.usage ?? response?.tool_usage?.image_gen ?? response?.tool_usage?.image_generation;
  const counts = [u?.input_tokens, u?.output_tokens, image?.input_tokens, image?.output_tokens];
  if (!counts.every(n => Number.isSafeInteger(n) && n >= 0) || !image.output_tokens) return reserve;
  // Micro-USD por token. El generador solo recibe texto, jamás fotografías.
  return Math.ceil(u.input_tokens * .1 + u.output_tokens * .5 + image.input_tokens * 5 + image.output_tokens * 30);
}

async function validate(buffer) {
  if (!buffer?.length || buffer.length > 10e6) throw fail('IMAGE_SIZE');
  const source = sharp(buffer, { limitInputPixels:8e6 });
  const meta = await source.metadata();
  if (!['jpeg','webp','png'].includes(meta.format) || meta.width < 1024 || meta.height < 576 ||
    meta.width <= meta.height) throw fail('IMAGE_FORMAT');
  const { channels:[gray] } = await source.clone().resize(120,68).greyscale().png().toBuffer().then(data => sharp(data).stats());
  if (gray.stdev < 10 || gray.mean < 12 || gray.mean > 240) throw fail('IMAGE_LIGHT');
}

async function generate(theme, key, limit, store, send) {
  const ticket = store.reserve(area, reserve, limit);
  let cost = reserve, error;
  try {
    const res = await send('https://api.openai.com/v1/responses', {
      method:'POST', signal:AbortSignal.timeout(110000),
      headers:{ Authorization:'Bearer ' + key, 'Content-Type':'application/json' },
      body:JSON.stringify({
        model, store:false,
        input:'Generate one cinematic photorealistic landscape background plate for a 16:9 editorial cover. ' +
          scenes[theme] + '. Rich tonal separation, atmospheric lighting, realistic film grain, shallow depth of field. ' +
          'Environment only, center-left calm and dark for later typesetting. Keep light and details visible at the outer edges. ' +
          'No text, characters, figures, people, hands, statues, logos, lettering, signage, watermarks or graphic overlays.',
        tools:[{type:'image_generation', model:'gpt-image-2.5-flare', size:'1536x1024', quality:'medium', output_format:'jpeg'}],
        tool_choice:{type:'image_generation'}, parallel_tool_calls:false
      })
    });
    if (!res.ok) {
      if (res.status >= 400 && res.status < 500) cost = 0;
      throw fail('OPENAI_' + res.status);
    }
    const json = await res.json();
    const item = json.output?.find(i => i.type === 'image_generation_call');
    cost = sceneCost(json, item);
    if (typeof item?.result !== 'string' || item.result.length > 14e6) throw fail('IMAGE_MISSING');
    const data = Buffer.from(item.result, 'base64');
    await validate(data);
    return {data, cost};
  } catch (err) {
    error = err.sceneCode || (err.name === 'TimeoutError' ? 'IMAGE_TIMEOUT' : 'IMAGE_FAILED');
    throw fail(error);
  } finally {
    store.finish(ticket, cost, error, false, area);
  }
}

export async function sceneFor(theme, { prepare = false, store = storage, send = fetch,
  dir = path.resolve('private-media/horizontal/scenes') } = {}) {
  if (!Object.hasOwn(scenes,theme)) throw fail('UNKNOWN_THEME');
  const settings = store.config();
  if (settings.thumbnails === 'local') throw fail('LOCAL_SELECTED');
  const file = path.join(dir, theme + '-v1.jpg');
  try {
    const data = await fs.readFile(file);
    await validate(data);
    return { data, cost:0, cached:true };
  } catch (e) {
    if (!prepare) throw fail(e.code === 'ENOENT' ? 'NO_SCENE' : 'INVALID_CACHE');
    if (e.code && e.code !== 'ENOENT') throw e;
  }
  const key = store.key();
  if (!key) throw fail('KEY_REQUIRED');
  await fs.mkdir(dir,{recursive:true, mode:0o700});
  const lock = file + '.lock';
  const handle = await fs.open(lock,'wx',0o600);
  try {
    const {data, cost} = await generate(theme, key, settings.monthlyUsd, store, send);
    const jpg = await sharp(data).resize(1536, 864).jpeg({quality:94}).toBuffer();
    await handle.writeFile(jpg);
    await handle.close();
    await fs.rename(lock,file);
    return {data:jpg, cost, cached:false};
  } finally {
    await handle.close();
    await fs.rm(lock,{force:true});
  }
}
