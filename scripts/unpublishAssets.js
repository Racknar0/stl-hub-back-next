/**
 * Pasa assets a borrador (o los vuelve a publicar) por su slug. No borra nada: ni archivos, ni fotos, ni MEGA.
 *
 * Uso: node --env-file=.env scripts/unpublishAssets.js <slug> [<slug>...] [--republicar] [--aplicar]
 *      Sin --aplicar solo muestra lo que haría.
 */
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function main() {
  const args = process.argv.slice(2);
  const slugs = args.filter((a) => !a.startsWith('--'));
  if (!slugs.length) throw new Error('Faltan los slugs');
  const [from, to] = args.includes('--republicar') ? ['DRAFT', 'PUBLISHED'] : ['PUBLISHED', 'DRAFT'];

  const found = await prisma.asset.findMany({
    where: { slug: { in: slugs } },
    select: { id: true, slug: true, status: true },
  });
  const missing = slugs.filter((s) => !found.some((a) => a.slug === s));
  if (missing.length) throw new Error(`No existen: ${missing.join(', ')}`);

  for (const a of found) {
    const change = a.status === from;
    if (change && args.includes('--aplicar')) await prisma.asset.update({ where: { id: a.id }, data: { status: to } });
    console.log(`${a.id} ${a.slug}: ${a.status}${change ? ` -> ${to}` : ' (sin cambios)'}`);
  }
  if (!args.includes('--aplicar')) console.log('Simulación: añade --aplicar para guardar.');
}

main()
  .catch((e) => { console.error('Error:', e.message); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
