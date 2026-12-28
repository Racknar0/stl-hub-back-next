import { storage } from '../services/aiRoutingStore.js';
import { configure } from '../services/aiProvider.service.js';

function reply(res, fn) {
  res.set('Cache-Control','no-store');
  return Promise.resolve().then(fn).then(data=>res.json(data)).catch(e=>{
    res.status(e.publicError ? 422 : 503).json({error:e.publicError ? e.message : 'CONFIG_UNAVAILABLE'});
  });
}

export function readProviders(req,res) {
  return reply(res,()=>storage.status());
}

export function writeProviders(req,res) {
  if (!req.is('application/json')) return res.status(415).end();
  return reply(res,async ()=>{
    const input = req.body;
    try { return await configure(input); }
    finally { if (input) delete input.key; }
  });
}
