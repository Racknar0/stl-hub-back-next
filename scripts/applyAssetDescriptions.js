/**
 * Publica descripciones (ES + EN) preparadas en un JSON: [{ id, slug, description, descriptionEn }].
 * Guarda antes las descripciones anteriores en .backups/ con el mismo formato, así que para deshacer
 * basta con pasarle ese respaldo. Después actualiza el vector de búsqueda, igual que al editar un asset en el panel.
 *
 * Uso: node --env-file=.env scripts/applyAssetDescriptions.js <archivo.json> [--aplicar | --solo-vectores] [--sin-respaldo]
 *      Sin opciones solo comprueba y muestra lo que haría.
 */
import fs from 'fs';
import path from 'path';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();
const VECTOR_CONCURRENCY = 3;

/** Limpia espacios sobrantes conservando los párrafos (la ficha los muestra). */
const clean = (value) => String(value || '')
  .split(/\n\s*\n/)
  .map((p) => p.replace(/\s+/g, ' ').trim())
  .filter(Boolean)
  .join('\n\n') || null;

async function updateVectors(ids) {
  const { upsertAssetMultimodalVector } = await import('../src/services/qdrantMultimodal.service.js');
  const queue = [...ids];
  const failed = [];
  await Promise.all(Array.from({ length: VECTOR_CONCURRENCY }, async () => {
    while (queue.length) {
      const id = queue.shift();
      const ok = await upsertAssetMultimodalVector(id).catch(() => false);
      if (!ok) failed.push(id);
    }
  }));
  console.log(`Vectores: ${ids.length - failed.length} bien, ${failed.length} con error ${failed.join(',')}`);
}

async function main() {
  const args = process.argv.slice(2);
  const noBackup = args.includes('--sin-respaldo');
  const [file, option] = args.filter((a) => a !== '--sin-respaldo');
  if (!file) throw new Error('Falta el archivo JSON');
  if (option && !['--aplicar', '--solo-vectores'].includes(option)) throw new Error(`Opción desconocida: ${option}`);

  const items = JSON.parse(fs.readFileSync(file, 'utf8'));
  const current = new Map((await prisma.asset.findMany({
    where: { id: { in: items.map((i) => i.id) } },
    select: { id: true, slug: true, description: true, descriptionEn: true },
  })).map((a) => [a.id, a]));

  // El slug debe coincidir: evita escribir en otro asset si el id no es el esperado
  const valid = items.filter((i) => current.get(i.id)?.slug === i.slug);
  const skipped = items.filter((i) => current.get(i.id)?.slug !== i.slug);
  const pending = valid.filter((i) => {
    const old = current.get(i.id);
    return old.description !== clean(i.description) || old.descriptionEn !== clean(i.descriptionEn);
  });
  console.log(`En el archivo: ${items.length} · por cambiar: ${pending.length} · omitidos: ${skipped.length} ${skipped.map((i) => i.id).join(',')}`);

  if (option === '--solo-vectores') return updateVectors(valid.map((i) => i.id));
  if (option !== '--aplicar' || !pending.length) return undefined;

  if (!noBackup) {
    const backup = path.join('.backups', `descripciones-${path.basename(file, '.json')}-${Date.now()}.json`);
    fs.mkdirSync('.backups', { recursive: true });
    fs.writeFileSync(backup, JSON.stringify(pending.map((i) => current.get(i.id)), null, 1));
    console.log(`Respaldo: ${backup}`);
  }

  for (const i of pending) {
    await prisma.asset.update({
      where: { id: i.id },
      data: { description: clean(i.description), descriptionEn: clean(i.descriptionEn) },
    });
  }
  console.log(`Descripciones guardadas: ${pending.length}`);
  return updateVectors(pending.map((i) => i.id));
}

main()
  .catch((e) => { console.error('Error:', e.message); process.exitCode = 1; })
  .finally(() => prisma.$disconnect().then(() => process.exit()));
