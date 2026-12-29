// Diagnóstico de la instrumentación. Solo lecturas y recuentos, sin identificadores en la salida.
// node --env-file=.env scripts/checkCommerce.js 24
import { PrismaClient } from '@prisma/client'

const prisma = new PrismaClient()
const hours = Number(process.argv[2] || 24)
if (!Number.isFinite(hours) || hours <= 0 || hours > 744) throw new Error('Indica entre 0 y 744 horas')
const since = new Date(Date.now() - hours * 3600000)
const recent = { createdAt: { gte: since } }
const linked = { journeyId: { not: null } }
async function coverage(model) {
  const total = await model.count({ where: recent })
  const identified = await model.count({ where: { ...recent, ...linked, sessionId: { not: null } } })
  return { total, identified }
}
try {
  const events = await prisma.commerceEvent.groupBy({
    by: ['eventName'], where: recent, _count: { _all: true }, _max: { createdAt: true },
  })
  const byEvent = Object.fromEntries(events.map(e => [e.eventName, e._count._all]))
  const attempts = await prisma.paymentAttempt.findMany({
    where: recent, select: { paymentId: true, intentAssetId: true, journeyId: true, sessionId: true },
  })
  const paid = await prisma.payment.findMany({
    where: { ...recent, status: 'COMPLETED' }, select: { id: true, amount: true, currency: true },
  })
  const attributed = new Set(attempts.filter(a => a.paymentId && a.intentAssetId).map(a => a.paymentId))
  const gross = {}
  for (const p of paid) gross[p.currency] = (gross[p.currency] || 0) + Number(p.amount)
  const sinceDownload = { downloadedAt: { gte: since } }
  console.log(JSON.stringify({
    since, lastEvent: events.length ? new Date(Math.max(...events.map(e => +e._max.createdAt))) : null,
    byEvent,
    reelEvents: await prisma.commerceEvent.count({ where: { ...recent, reelId: { not: null } } }),
    registrations: await coverage(prisma.user),
    searches: await coverage(prisma.searchEvent),
    downloads: {
      total: await prisma.downloadHistory.count({ where: sinceDownload }),
      linked: await prisma.downloadHistory.count({ where: { ...sinceDownload, ...linked } }),
    },
    attempts: { total: attempts.length, identified: attempts.filter(a => a.journeyId && a.sessionId).length },
    completedPayments: paid.length, withIntentInWindow: paid.filter(p => attributed.has(p.id)).length, gross,
  }, null, 2))
} finally {
  await prisma.$disconnect()
}
