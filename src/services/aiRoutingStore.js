import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const areas = ['reels', 'pinterest', 'assets', 'batch', 'translation', 'support'];
export const model = 'gpt-6-luna';
export const defaults = {
  providers: Object.fromEntries(areas.map(area => [area, 'gemini'])),
  monthlyUsd: 15, fallback: true, revision: 0,
};
export const invalid = message => Object.assign(new Error(message), { publicError: true });
export function validateSettings(value) {
  const { providers, monthlyUsd, fallback, revision } = value || {};
  if (!providers || Object.keys(providers).length !== areas.length ||
      areas.some(a => !['gemini', 'openai'].includes(providers[a])) ||
      !Number.isInteger(monthlyUsd) || monthlyUsd < 1 || monthlyUsd > 100 ||
      typeof fallback !== 'boolean' || !Number.isSafeInteger(revision) || revision < 0) {
    throw invalid('INVALID_CONFIG');
  }
  return { providers, monthlyUsd, fallback, revision };
}

// Solo el proceso del backend tiene acceso al directorio privado. Nunca se sirve por HTTP.
export function privateStore(dir = path.resolve('private-media/ai')) {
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
  function edit(fn) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const lock = file('write.lock');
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
  const key = () => read('credential.json', null)?.secret || process.env.OPENAI_API_KEY?.trim() || '';
  const month = () => new Date().toISOString().slice(0,7);
  const totals = cycle => read(cycle + '.json', { cycle, used:0, calls:0, fallbacks:0, errors:0, byArea:{} });
  function status() {
    return { ...config(), model, connected: Boolean(key()), usage: totals(month()) };
  }
  function save(input, secret) {
    const next = validateSettings(input);
    return edit(() => {
      if (next.revision !== config().revision) throw invalid('STALE');
      if (!secret && !key() && Object.values(next.providers).includes('openai')) throw invalid('KEY_REQUIRED');
      if (secret) write('credential.json', { secret });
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
  return { status, config, key, save, reserve, finish };
}
export const storage = privateStore();
