/**
 * Limpia por reglas las descripciones publicadas. Hay dos juegos de reglas:
 *   muletillas  quita «ideal para / perfecto para» (src/helpers/fillerPhrases.js)
 *   datos       quita datos que nadie comprobó: material, licencia, número de piezas, soportes (src/helpers/unverifiedClaims.js)
 * Trabaja solo con texto y MySQL: no llama a la IA ni actualiza Qdrant, así que no gasta cuota de Google.
 * Guarda antes los textos originales en .backups/, una ficha por línea.
 *
 * Uso: node --env-file=.env scripts/cleanDescriptions.js --reglas=muletillas|datos [--aplicar] [--excluir=1,2,3] [--muestra=20]
 *      Sin --aplicar solo cuenta los cambios y muestra ejemplos.
 */
import fs from 'fs';
import path from 'path';
import { PrismaClient } from '@prisma/client';
import { removeFillerPhrases } from '../src/helpers/fillerPhrases.js';
import { removeUnverifiedClaims } from '../src/helpers/unverifiedClaims.js';

const prisma = new PrismaClient();
const PAGE = 500;
const CONCURRENCY = 5;

/** Cada regla recibe (texto, idioma, título) y devuelve { text, unresolved }. */
const LEFT = {
  es: /\b(?:ideal(?:es)?|perfect[oa]s?)\s+(?:para|como)\b/i,
  en: /\b(?:ideal|perfect)\s+(?:for|as)\b/i,
};
const RULES = {
  muletillas: (text, lang) => {
    const out = removeFillerPhrases(text, lang);
    return { text: out, unresolved: LEFT[lang].test(out) ? 1 : 0 };
  },
  datos: removeUnverifiedClaims,
};

// Textos redactados mirando las fotos: sus datos salen de la imagen y no se tocan
const HANDWRITTEN = ['2026-12-sitemap.json', '2026-12-vacias.json'];

async function main() {
  const args = process.argv.slice(2);
  const value = (name) => args.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
  const rule = RULES[value('reglas')];
  if (!rule) throw new Error(`Falta --reglas=${Object.keys(RULES).join('|')}`);
  const apply = args.includes('--aplicar');
  const excluded = new Set((value('excluir') || '').split(',').filter(Boolean).map(Number));
  for (const f of HANDWRITTEN) {
    JSON.parse(fs.readFileSync(new URL(`./seo-descriptions/${f}`, import.meta.url), 'utf8')).forEach((i) => excluded.add(i.id));
  }
  const sampleSize = Number(value('muestra') || 0);

  let backup;
  if (apply) {
    fs.mkdirSync('.backups', { recursive: true });
    backup = path.join('.backups', `${value('reglas')}-${Date.now()}.jsonl`);
    console.log(`Respaldo (una ficha por línea): ${backup}`);
  }

  const total = { read: 0, changed: 0, left: 0, short: 0 };
  const samples = [];
  let cursor = 0;
  for (;;) {
    const page = await prisma.asset.findMany({
      where: { id: { gt: cursor }, status: 'PUBLISHED' },
      orderBy: { id: 'asc' },
      take: PAGE,
      select: { id: true, slug: true, title: true, titleEn: true, description: true, descriptionEn: true },
    });
    if (!page.length) break;
    cursor = page[page.length - 1].id;
    total.read += page.length;

    const changes = [];
    for (const old of page) {
      if (excluded.has(old.id)) continue;
      const data = {};
      let unresolved = 0;
      for (const [k, lang] of [['description', 'es'], ['descriptionEn', 'en']]) {
        if (!old[k]) continue;
        const result = rule(old[k], lang, `${old.title || ''} ${old.titleEn || ''}`);
        unresolved += result.unresolved;
        data[k] = result.text;
      }
      if (unresolved) total.left += 1;
      // Un texto vacío nunca se guarda
      for (const k of Object.keys(data)) if (!data[k] || data[k] === old[k]) delete data[k];
      if (Object.values(data).some((t) => t.split(/\s+/).length < 30)) total.short += 1;
      if (Object.keys(data).length) changes.push({ old, data });
    }
    total.changed += changes.length;
    if (sampleSize) samples.push(...changes);

    if (apply && changes.length) {
      fs.appendFileSync(backup, changes.map((c) => `${JSON.stringify(c.old)}\n`).join(''));
      for (let i = 0; i < changes.length; i += CONCURRENCY) {
        await Promise.all(changes.slice(i, i + CONCURRENCY)
          .map((c) => prisma.asset.update({ where: { id: c.old.id }, data: c.data, select: { id: true } })));
      }
      console.log(`Guardadas ${total.changed} (hasta el id ${cursor})`);
    }
  }
  console.log(`Leídas: ${total.read} · ${apply ? 'cambiadas' : 'por cambiar'}: ${total.changed} · con algo sin resolver: ${total.left} · quedan en menos de 30 palabras: ${total.short}`);

  for (let i = 0; i < Math.min(sampleSize, samples.length); i += 1) {
    const [{ old, data }] = samples.splice(Math.floor(Math.random() * samples.length), 1);
    console.log(`\n#${old.id}`);
    for (const k of Object.keys(data)) console.log(`- ${old[k]}\n+ ${data[k]}`);
  }
}

main()
  .catch((e) => { console.error('Error:', e.message); process.exitCode = 1; })
  .finally(() => prisma.$disconnect().then(() => process.exit()));
