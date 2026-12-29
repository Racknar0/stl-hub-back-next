// Al retirar búsquedas, conservar solo el término normalizado y recuentos diarios.
// No trasladar consultas con aspecto de correo, teléfono, dirección web o token.
function archiveTerm(raw) {
  if (!raw || raw.length > 80 || /@|:\/|www\.|[a-z0-9]{32,}/i.test(raw) || raw.replace(/\D/g, '').length >= 7) {
    return '[omitida]'
  }
  return raw
}

export function aggregateSearches(rows) {
  const groups = new Map()
  for (const row of rows) {
    const date = new Date(row.createdAt.getTime() - 5 * 3600000).toISOString().slice(0, 10)
    const queryNorm = archiveTerm(row.queryNormNoAccents)
    const key = date + ':' + queryNorm
    const group = groups.get(key) || { day: new Date(date), queryNorm, searches: 0, emptyCount: 0, clickCount: 0 }
    group.searches++
    if (row.resultCount === 0) group.emptyCount++
    group.clickCount += row.clickCount
    groups.set(key, group)
  }
  return [...groups.values()]
}

export async function archiveSearchBatch(prisma, cutoff, maxEvents) {
  const excess = (await prisma.searchEvent.count()) - maxEvents
  const rows = await prisma.searchEvent.findMany({
    where: excess > 0 ? {} : { createdAt: { lt: cutoff } },
    select: { id: true, createdAt: true, queryNormNoAccents: true, resultCount: true, clickCount: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: excess > 0 ? Math.min(100, excess) : 100,
  })
  if (!rows.length) return
  const groups = aggregateSearches(rows)
  await prisma.$transaction(async tx => {
    // Si otro proceso ya archivó parte del lote, la transacción se revierte.
    const { count } = await tx.searchEvent.deleteMany({ where: { id: { in: rows.map(row => row.id) } } })
    if (count !== rows.length) throw new Error('Concurrent search cleanup')
    for (const group of groups) {
      const { day, queryNorm, searches, emptyCount, clickCount } = group
      await tx.searchDaily.upsert({
        where: { day_queryNorm: { day, queryNorm } },
        create: group,
        update: {
          searches: { increment: searches },
          emptyCount: { increment: emptyCount },
          clickCount: { increment: clickCount },
        },
      })
    }
  })
}
