/**
 * Quita «ideal para / perfecto para» (y «ideal for / perfect for») de las descripciones publicadas.
 * Trabaja solo con texto y MySQL: no llama a la IA ni actualiza Qdrant, así que no gasta cuota de Google.
 * Guarda antes los textos originales en .backups/, en el formato de applyAssetDescriptions.js.
 *
 * Uso: node --env-file=.env scripts/removeFillerPhrases.js [--aplicar] [--excluir=1,2,3] [--muestra=20]
 *      Sin --aplicar solo cuenta los cambios y muestra ejemplos.
 */
import fs from 'fs';
import path from 'path';
import { PrismaClient } from '@prisma/client';
import { removeFillerPhrases } from '../src/helpers/fillerPhrases.js';

const prisma = new PrismaClient();
const PAGE = 500;
const CONCURRENCY = 5;

const LEFT_ES = /\b(?:ideal(?:es)?|perfect[oa]s?)\s+(?:para|como)\b/i;
const LEFT_EN = /\b(?:ideal|perfect)\s+(?:for|as)\b/i;

async function main() {
  const args = process.argv.slice(2);
  const value = (name) => args.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
  const apply = args.includes('--aplicar');
  const excluded = new Set((value('excluir') || '').split(',').filter(Boolean).map(Number));
  const sampleSize = Number(value('muestra') || 0);

  let backup;
  if (apply) {
    fs.mkdirSync('.backups', { recursive: true });
    backup = path.join('.backups', `muletillas-${Date.now()}.jsonl`);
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
      select: { id: true, slug: true, description: true, descriptionEn: true },
    });
    if (!page.length) break;
    cursor = page[page.length - 1].id;
    total.read += page.length;

    const changes = [];
    for (const old of page) {
      if (excluded.has(old.id)) continue;
      const data = {};
      if (LEFT_ES.test(old.description || '')) data.description = removeFillerPhrases(old.description, 'es');
      if (LEFT_EN.test(old.descriptionEn || '')) data.descriptionEn = removeFillerPhrases(old.descriptionEn, 'en');
      if (LEFT_ES.test(data.description || '') || LEFT_EN.test(data.descriptionEn || '')) total.left += 1;
      if (Object.values(data).some((t) => t.split(/\s+/).length < 30)) total.short += 1;
      // Un texto vacío nunca se guarda
      for (const k of Object.keys(data)) if (!data[k] || data[k] === old[k]) delete data[k];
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
  console.log(`Leídas: ${total.read} · ${apply ? 'cambiadas' : 'por cambiar'}: ${total.changed} · con alguna muletilla sin resolver: ${total.left} · de menos de 30 palabras: ${total.short}`);

  for (let i = 0; i < Math.min(sampleSize, samples.length); i += 1) {
    const [{ old, data }] = samples.splice(Math.floor(Math.random() * samples.length), 1);
    console.log(`\n#${old.id}`);
    for (const k of Object.keys(data)) console.log(`- ${old[k]}\n+ ${data[k]}`);
  }
}

main()
  .catch((e) => { console.error('Error:', e.message); process.exitCode = 1; })
  .finally(() => prisma.$disconnect().then(() => process.exit()));
