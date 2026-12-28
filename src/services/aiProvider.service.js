import { GoogleGenAI } from '@google/genai';
import { invalid, model, storage, validateSettings } from './aiRoutingStore.js';

const text = { type:'string' };
const array = items => ({ type:'array', items });
const object = properties => ({ type:'object', properties, required:Object.keys(properties), additionalProperties:false });
const pin = { pinTitle:text, pinDescription:text, pinHashtags:array(text) };
const level = { type:'string', enum:['none','mild','strong'] };
export const shapes = {
  reel: object({ subject:text, instagramBody:text, facebookBody:text, hashtags:array(text), youtubeTitle:text, youtubeDescription:text }),
  title: object({ title:text, description:text }),
  body: object({ body:text }),
  keywords: object({ keywords:array(text) }),
  trends: object({ keywords:array(object({keyword:text, from:{type:['string','null']}})) }),
  pins: (count, review) => review
    ? object({ ...pin, imageReview:object({sexual:level,violence:level,realWeapons:level,hate:level,reason:text}) })
    : count === 1 ? object(pin) : object({variations:{ ...array(object(pin)), minItems:count, maxItems:count }}),
};

// Los contratos de Gemini tienen objetos abiertos. Responses exige declarar todas las propiedades.
function strict(schema) {
  if (schema.type === 'array') return { ...schema, items:strict(schema.items) };
  if (schema.type !== 'object') return schema;
  return object(Object.fromEntries(Object.entries(schema.properties).map(([k,v])=>[k,strict(v)])));
}
function matches(value, schema) {
  if (schema.type === 'object') return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.entries(schema.properties).every(([k,s])=>matches(value[k],s));
  if (schema.type === 'array') return Array.isArray(value) && value.length >= (schema.minItems || 0) &&
    value.length <= (schema.maxItems ?? Infinity) && value.every(v=>matches(v,schema.items));
  if (Array.isArray(schema.type)) return schema.type.includes(value === null ? 'null' : typeof value);
  return typeof value === schema.type && (!schema.enum || schema.enum.includes(value));
}
function part(p) {
  const content = typeof p === 'string' ? p : p?.text;
  if (typeof content === 'string') return {type:'input_text',text:content};
  const { mimeType, data } = p?.inlineData || {};
  if (!/^image\/(jpeg|jpg|png|webp|gif)$/i.test(mimeType) || typeof data !== 'string' || !data) throw invalid('UNSUPPORTED_INPUT');
  return {type:'input_image',image_url:'data:'+mimeType.replace(/jpg$/i,'jpeg')+';base64,'+data};
}
export function requestBody({contents,config = {}}, shape) {
  const schema = strict(shape || config.responseJsonSchema);
  const parts = Array.isArray(contents) ? contents : [contents];
  return {
    model, store:false, reasoning:{effort:'none'},
    ...(config.systemInstruction ? {instructions:config.systemInstruction} : {}),
    input:[{role:'user',content:parts.map(part)}],
    text:{format:{type:'json_schema',name:'stlhub',strict:true,schema}},
    max_output_tokens:config.maxOutputTokens || 8192,
  };
}
export function charge(usage) {
  if (![usage?.input_tokens,usage?.output_tokens].every(n=>Number.isSafeInteger(n) && n>=0)) return null;
  const long = usage.input_tokens > 272000;
  return Math.ceil(usage.input_tokens * (long ? 0.2 : 0.1) + usage.output_tokens * (long ? 0.75 : 0.5));
}

async function ask({ area, args, shape, key, settings, db, send, allowFallback }) {
  let ticket, cost, failure;
  try {
    if (!key) throw invalid('KEY_REQUIRED');
    const payload = requestBody(args,shape);
    const limit = Math.max(150, payload.max_output_tokens);
    // Reservar el máximo conservador por solicitud y liquidar solo los tokens informados.
    ticket = db.reserve(area, Math.ceil(100000 + limit * 0.75), settings.monthlyUsd);
    const timeout = AbortSignal.timeout(area === 'support' ? 4200 : area === 'translation' ? 7500 : 45000);
    const signal = args.config?.abortSignal ? AbortSignal.any([args.config.abortSignal,timeout]) : timeout;
    const res = await send('https://api.openai.com/v1/responses', {
      method:'POST', redirect:'error', signal,
      headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify(payload),
    });
    if (!res.ok) {
      if (res.status >= 400 && res.status < 500) cost = 0;
      throw invalid('OPENAI_'+res.status);
    }
    const json = await res.json();
    cost = charge(json.usage);
    const msg = json.output?.find(item=>item.type==='message');
    if (msg?.content?.some(c=>c.type==='refusal')) throw invalid('REFUSED');
    if (json.status !== 'completed') throw invalid('INCOMPLETE');
    const value = msg?.content?.find(c=>c.type==='output_text')?.text;
    let parsed;
    try { parsed = JSON.parse(value); } catch { throw invalid('INVALID_RESULT'); }
    if (!matches(parsed,payload.text.format.schema)) throw invalid('INVALID_RESULT');
    const u = json.usage || {};
    return { text:value, usageMetadata:{promptTokenCount:u.input_tokens,candidatesTokenCount:u.output_tokens,totalTokenCount:u.total_tokens}, modelVersion:model };
  } catch (err) {
    failure = err.publicError ? err : invalid(err.name==='TimeoutError'?'TIMEOUT':'UNAVAILABLE');
    failure.fallback = Boolean(allowFallback && !args.config?.abortSignal?.aborted && failure.message!=='REFUSED');
    throw failure;
  } finally {
    try { db.finish(ticket,cost ?? ticket?.amount,failure?.message, failure?.fallback, area); }
    catch { console.warn('[AI] No se pudo liquidar la reserva. Se conserva el importe reservado.'); }
  }
}

// Mantiene intacta la configuración nativa de Google, incluso en la ruta de respaldo.
export function aiClient(area, googleOptions, shape, {db=storage, send=globalThis.fetch, google} = {}) {
  const original = args => (google || new GoogleGenAI(googleOptions)).models.generateContent(args);
  return { models:{ async generateContent(args) {
    if (area === 'audio') return original(args);
    let settings;
    try { settings = db.config(); }
    catch { throw invalid('CONFIG_UNAVAILABLE'); }
    if (settings.providers[area] !== 'openai') return original(args);
    try {
      return await ask({area,args,shape,settings,db,send,key:db.key(),allowFallback:settings.fallback && googleOptions.apiKey});
    } catch(e) {
      if (e.fallback) return original(args);
      throw e;
    }
  }}};
}
export function available(area,googleKey) {
  return Boolean(googleKey || (storage.config().providers[area]==='openai' && storage.key()));
}
export async function configure(input, {db=storage,send=globalThis.fetch}={}) {
  const settings = validateSettings(input);
  const secret = typeof input.key === 'string' ? input.key.trim() : '';
  if (secret && !/^sk-[A-Za-z0-9_-]{20,450}$/.test(secret)) throw invalid('KEY_FORMAT');
  const current = db.config();
  if (current.revision !== settings.revision) throw invalid('STALE');
  const switching = Object.entries(settings.providers).some(([a,v])=>v==='openai' && current.providers[a]!==v);
  if (secret || switching) {
    const answer = await ask({area:'test',args:{contents:'Devuelve el campo ok con valor true.',config:{maxOutputTokens:150}},
      shape:object({ok:{type:'boolean'}}),key:secret || db.key(),settings,db,send,allowFallback:false});
    if (!JSON.parse(answer.text).ok) throw invalid('INVALID_RESULT');
  }
  return db.save(settings,secret);
}
