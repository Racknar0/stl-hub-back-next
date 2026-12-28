import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import 'dotenv/config';
import { parse } from 'dotenv';

export const areas = ['reels', 'pinterest', 'assets', 'batch', 'translation', 'support'];
export const model = 'gpt-6-luna';
export const defaults = {
  providers: Object.fromEntries(areas.map(area => [area, 'gemini'])),
  monthlyUsd: 15, fallback: true, revision: 0, thumbnails: 'openai',
};
export const invalid = message => Object.assign(new Error(message), { publicError: true });
export function validateSettings(value) {
  const { providers, monthlyUsd, fallback, revision, thumbnails = defaults.thumbnails } = value || {};
  if (!providers || Object.keys(providers).length !== areas.length ||
      areas.some(a => !['gemini', 'openai'].includes(providers[a])) ||
      !['openai', 'local'].includes(thumbnails) ||
      !Number.isInteger(monthlyUsd) || monthlyUsd < 1 || monthlyUsd > 100 ||
      typeof fallback !== 'boolean' || !Number.isSafeInteger(revision) || revision < 0) {
    throw invalid('INVALID_CONFIG');
  }
  return { providers, monthlyUsd, fallback, revision, thumbnails };
}

// Solo el proceso del backend tiene acceso al directorio privado. Nunca se sirve por HTTP.
const privateDir = path.resolve('private-media/ai');

// Se respeta la variable inyectada por el entorno o cargada desde el .env principal.
// Convertir una sola vez la credencial del primer despliegue, sin exponerla por HTTP.
export function loadProviderEnv(dir, env) {
  if (env.OPENAI_API_KEY?.trim()) return;
  const target = path.join(dir, '.env');
  const previous = path.join(dir, 'credential.json');
  const old = fs.existsSync(previous) ? JSON.parse(fs.readFileSync(previous, 'utf8')).secret : '';
  if (old && !fs.existsSync(target)) {
    if (!/^sk-[A-Za-z0-9_-]{20,450}$/.test(old)) throw invalid('KEY_FORMAT');
    const tmp = path.join(dir, randomUUID() + '.tmp');
    try {
      fs.writeFileSync(tmp, '# Autenticación de las solicitudes de generación de STL HUB en OpenAI.\nOPENAI_API_KEY=' + old + '\n',
        {mode:0o600, flag:'wx', flush:true});
      try { fs.linkSync(tmp, target); } catch(e) { if (e.code !== 'EEXIST') throw e; }
    } finally { fs.rmSync(tmp, {force:true}); }
  }
  if (!fs.existsSync(target)) return;
  const value = parse(fs.readFileSync(target)).OPENAI_API_KEY?.trim();
  if (!value) return;
  env.OPENAI_API_KEY = value;
  if (old && value === old) fs.rmSync(previous,{force:true});
}

try { loadProviderEnv(privateDir, process.env); }
catch { console.warn('[AI] No se pudo cargar la configuración privada de OpenAI.'); }

export function privateStore(dir = privateDir, env = process.env) {
  const file = name => path.join(dir, name);
  function read(name, initial) {
    try { return JSON.parse(fs.readFileSync(file(name), 'utf8')); }
    catch (e) { if (e.code === 'ENOENT') return initial; throw e; }
  }
  function write(name, value) {
    const tmp = file(randomUUID() + '.tmp');
    try {
      fs.writeFileSync(tmp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
      fs.renameSync(tmp, file(name));
    } finally { fs.rmSync(tmp, { force: true }); }
  }
  function edit(fn, lockName = 'write.lock') {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const lock = file(lockName);
    // No mantener el cerrojo durante una llamada de red.
    try { fs.mkdirSync(lock); }
    catch (err) {
      if (err.code !== 'EEXIST' || Date.now() - fs.statSync(lock).mtimeMs < 60000) throw err;
      fs.rmdirSync(lock);
      fs.mkdirSync(lock);
    }
    try { return fn(); } finally { fs.rmdirSync(lock); }
  }
  const config = () => validateSettings(read('settings.json', defaults));
  const key = () => env.OPENAI_API_KEY?.trim() || '';
  const month = () => new Date().toISOString().slice(0,7);
  const totals = cycle => read(cycle + '.json', { cycle, used:0, calls:0, fallbacks:0, errors:0, byArea:{} });
  const counters = () => ({ calls:0, errors:0, fallbacks:0, tokens:0, measured:0, priced:0, used:0 });
  const googleTotals = cycle => read('gemini-' + cycle + '.json', { cycle, ...counters(), byArea:{}, since:null });
  // Registro independiente: un lote de embeddings no bloquea el presupuesto de OpenAI.
  function recordGoogle({area, started, error, fallback, tokens, cost}) {
    if (![...areas,'audio','similarity'].includes(area)) throw invalid('INVALID_AREA');
    edit(() => {
      const date = new Date(started).toISOString();
      const cycle = date.slice(0,7);
      const data = googleTotals(cycle);
      if (!data.since || data.since > date) data.since = date;
      const entry = data.byArea[area] ||= counters();
      for (const row of [data,entry]) {
        row.calls++;
        if (error) row.errors++;
        if (fallback) row.fallbacks++;
        if (Number.isSafeInteger(tokens) && tokens >= 0) {
          row.tokens += tokens;
          row.measured++;
        }
        if (Number.isSafeInteger(cost) && cost >= 0) {
          row.used += cost;
          row.priced++;
        }
      }
      write('gemini-' + cycle + '.json', data);
    }, 'gemini.lock');
  }
  function status() {
    const cycle = month();
    return { ...config(), model, connected: Boolean(key()), google:Boolean(env.GEMINI_API_KEY || env.GOOGLE_API_KEY),
      usage:totals(cycle), geminiUsage:googleTotals(cycle) };
  }
  function save(input) {
    const next = validateSettings(input);
    return edit(() => {
      const current = config();
      if (next.revision !== current.revision) throw invalid('STALE');
      if (input.thumbnails === undefined) next.thumbnails = current.thumbnails;
      if (!key() && (Object.values(next.providers).includes('openai') ||
          (current.thumbnails !== next.thumbnails && next.thumbnails === 'openai'))) throw invalid('KEY_REQUIRED');
      write('settings.json', { ...next, revision: next.revision + 1 });
      return status();
    });
  }
  // Importes en microdólares. Las reservas sobreviven a reinicios y protegen el límite concurrente.
  function reserve(area, amount, limit) {
    return edit(() => {
      const cycle = month();
      const data = totals(cycle);
      if (data.used + amount > limit * 1e6) throw invalid('BUDGET');
      data.used += amount;
      data.calls++;
      write(cycle + '.json', data);
      return { cycle, amount, area };
    });
  }
  function finish(ticket, cost, error, fallback, area) {
    edit(() => {
      const cycle = ticket?.cycle || month();
      const data = totals(cycle);
      if (ticket) {
        data.used += cost - ticket.amount;
        data.byArea[ticket.area] = (data.byArea[ticket.area] || 0) + cost;
      }
      if (error) {
        data.errors++;
        data.lastError = { at: new Date().toISOString(), area, code:error };
      }
      if (fallback) data.fallbacks++;
      write(cycle + '.json', data);
    });
  }
  return { status, config, key, save, reserve, finish, recordGoogle };
}
export const storage = privateStore();
