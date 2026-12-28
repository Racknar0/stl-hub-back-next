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

// Los titulares siguen el selector de miniaturas y nunca se desvían a Google.
export async function thumbnailJson(instruction,contents,properties,{db=storage,send=globalThis.fetch}={}) {
  const settings=db.config();
  if (settings.thumbnails !== 'openai') throw invalid('LOCAL_SELECTED');
  const args={contents,config:{systemInstruction:instruction,maxOutputTokens:420,abortSignal:AbortSignal.timeout(14000)}};
  const result=await ask({area:'thumbnails',args,shape:object(properties),key:db.key(),settings,db,send,allowFallback:false});
  return JSON.parse(result.text);
}

// Microdólares por token a tarifa estándar, sin cuotas gratuitas ni descuentos.
// https://aistudio.google.com/docs/pricing y https://cloud.google.com/model-garden/pricing
const googleRates = new Map([
  ['gemini-2.5-flash', {input:0.30, audio:1, output:2.50}],
  ['gemini-3.1-flash-lite', {input:0.25, audio:0.50, output:1.50}],
  ['gemini-3.5-flash-lite', {input:0.30, audio:0.30, output:2.50}],
]);
function googleCost(name, usage) {
  const rates = googleRates.get(name);
  if (!rates) return null;
  const { promptTokenCount:input, totalTokenCount:total, cachedContentTokenCount:cached = 0 } = usage || {};
  if (![input,total,cached].every(n=>Number.isSafeInteger(n) && n>=0) ||
      cached > input || total < input || usage.toolUsePromptTokenCount) return null;
  const audio = usage.promptTokensDetails?.find(d=>d.modality==='AUDIO')?.tokenCount || 0;
  if (audio > input || (audio && cached && rates.input !== rates.audio)) return null;
  return Math.ceil((input - cached * 0.9) * rates.input + audio * (rates.audio - rates.input) + (total - input) * rates.output);
}

// Nunca persistir prompts, archivos, mensajes de error ni credenciales.
export async function trackGoogle(area, name, run, db = storage, fallback = false) {
  const started = Date.now();
  let result, error = true;
  try {
    result = await run();
    error = false;
    return result;
  } finally {
    try {
      const usage = result?.usageMetadata;
      db.recordGoogle({area,started,error,fallback,tokens:usage?.totalTokenCount,cost:googleCost(name,usage)});
    } catch {
      console.warn('[AI] No se registró el consumo de Gemini.');
    }
  }
}

// Mantiene intacta la configuración nativa de Google, incluso en la ruta de respaldo.
export function aiClient(area, googleOptions, shape, {db=storage, send=globalThis.fetch, google} = {}) {
  const original = (args, fallback) => trackGoogle(area, args.model,
    () => (google || new GoogleGenAI(googleOptions)).models.generateContent(args), db, fallback);
  return { models:{ async generateContent(args) {
    if (area === 'audio') return original(args);
    let settings;
    try { settings = db.config(); }
    catch { throw invalid('CONFIG_UNAVAILABLE'); }
    if (settings.providers[area] !== 'openai') return original(args);
    try {
      return await ask({area,args,shape,settings,db,send,key:db.key(),allowFallback:settings.fallback && googleOptions.apiKey});
    } catch(e) {
      if (e.fallback) return original(args,true);
      throw e;
    }
  }}};
}
export function available(area,googleKey) {
  return Boolean(googleKey || (storage.config().providers[area]==='openai' && storage.key()));
}
export async function configure(input, {db=storage,send=globalThis.fetch}={}) {
  const settings = validateSettings(input);
  if (Object.keys(input).some(k=>!['providers','fallback','monthlyUsd','revision','thumbnails'].includes(k))) throw invalid('INVALID_CONFIG');
  const current = db.config();
  if (input.thumbnails === undefined) settings.thumbnails = current.thumbnails;
  if (current.revision !== settings.revision) throw invalid('STALE');
  const switching = Object.entries(settings.providers).some(([a,v])=>v==='openai' && current.providers[a]!==v);
  if (switching) {
    const answer = await ask({area:'test',args:{contents:'Devuelve el campo ok con valor true.',config:{maxOutputTokens:150}},
      shape:object({ok:{type:'boolean'}}),key:db.key(),settings,db,send,allowFallback:false});
    if (!JSON.parse(answer.text).ok) throw invalid('INVALID_RESULT');
  }
  return db.save(settings);
}
