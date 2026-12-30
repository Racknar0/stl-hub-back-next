import { uniqueReceipts } from '../utils/commerceReceipts.js'

const DAY = 86400000
const WINDOW_DAYS = 7
const QA_ASSET = 2147483647
const VARIANTS = { guest_a_v1: 'A', guest_b_v1: 'B' }
const identity = { anonId: { not: null }, sessionId: { not: null }, journeyId: { not: null } }
const realAsset = { gt: 0, lt: QA_ASSET }
const viewFilter = {
  ...identity, eventName: 'guest_registration_view', surface: 'detail', userId: null,
  reason: { in: Object.keys(VARIANTS) }, assetId: realAsset,
  AND: ['originAssetId', 'intentAssetId'].map(field => ({
    OR: [{ [field]: null }, { [field]: { not: QA_ASSET } }],
  })),
}
const contextFields = { anonId: true, sessionId: true, journeyId: true }
const pathKey = (row, assetId) => JSON.stringify([row.sessionId, row.journeyId, assetId])

function summarize(visitors) {
  const variants = Object.values(VARIANTS).map(variant => ({
    variant, visitors: 0, starts: 0, registrations: 0, buyers: 0,
    matureVisitors: 0, matureStarts: 0, matureRegistrations: 0, matureBuyers: 0,
  }))
  for (const visitor of visitors.values()) {
    const row = variants.find(v => v.variant === visitor.variant)
    row.visitors++
    if (visitor.mature) row.matureVisitors++
    for (const [field, mature] of [['starts', 'matureStarts'], ['registrations', 'matureRegistrations'], ['buyers', 'matureBuyers']]) {
      if (visitor[field]) {
        row[field]++
        if (visitor.mature) row[mature]++
      }
    }
  }
  return { windowDays: WINDOW_DAYS, variants }
}

async function firstExposures(db, start, end, until, now) {
  const views = await db.commerceEvent.findMany({
    where: { ...viewFilter, occurredAt: { gte: start, lt: until } },
    select: { ...contextFields, reason: true, occurredAt: true, assetId: true },
    orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
  })
  const visitors = new Map()
  for (const view of views) {
    let visitor = visitors.get(view.anonId)
    if (!visitor) {
      if (view.occurredAt >= end) continue
      const expires = +view.occurredAt + WINDOW_DAYS * DAY
      visitor = { variant: VARIANTS[view.reason], first: view.occurredAt, expires, mature: expires <= now, paths: new Map() }
      visitors.set(view.anonId, visitor)
    }
    // Una reapertura en otro recorrido habilita ese modelo, sin reiniciar los siete días.
    if (visitor.variant !== VARIANTS[view.reason] || view.occurredAt >= visitor.expires) continue
    const key = pathKey(view, view.assetId)
    if (!visitor.paths.has(key)) visitor.paths.set(key, view.occurredAt)
  }

  // Solo consultamos si estos visitantes ya habían participado en el historial conservado.
  // Acotar el IN evita exceder el límite de parámetros de Prisma en periodos amplios.
  const ids = [...visitors.keys()]
  for (let i = 0; i < ids.length; i += 5000) {
    const previous = await db.commerceEvent.groupBy({
      by: ['anonId'],
      where: { ...viewFilter, anonId: { in: ids.slice(i, i + 5000) }, occurredAt: { lt: start } },
    })
    for (const row of previous) visitors.delete(row.anonId)
  }
  return visitors
}

function matchView(visitors, row, assetId, at) {
  const visitor = visitors.get(row.anonId)
  const seen = visitor?.paths.get(pathKey(row, assetId))
  return seen && seen <= at && at < visitor.expires ? visitor : null
}

function approvedAt(payment) {
  const data = payment.rawResponse
  if (data?.live_mode === false || (Array.isArray(data?.links) &&
    data.links.some(link => /\.sandbox\.paypal\.com\//i.test(link?.href)))) return null
  // Mercado Pago puede crear la fila pendiente antes de aprobarla.
  const paid = data?.date_approved ?? data?.purchase_units?.[0]?.payments?.captures?.[0]?.create_time
  return paid ? new Date(paid) : payment.createdAt
}

export async function guestRegistrationExperiment(db, { start, end, now = new Date() }) {
  // El filtro selecciona la primera exposición. Los resultados pueden llegar después del cierre.
  const until = new Date(Math.min(+end + WINDOW_DAYS * DAY, +now))
  const visitors = await firstExposures(db, start, end, until, now)
  if (!visitors.size) return summarize(visitors)
  // El filtro «Todos» puede preceder en años al experimento. El mapa conserva el orden de la consulta.
  const interval = { gte: visitors.values().next().value.first, lt: until }
  const [starts, accounts] = await Promise.all([
    db.commerceEvent.findMany({
      where: {
        ...identity, eventName: 'registration_started', occurredAt: interval,
        assetId: realAsset, AND: viewFilter.AND,
        OR: [
          { surface: 'register', reason: { in: ['email', 'google'] } },
          { surface: 'detail', reason: 'google' },
        ],
      },
      select: { ...contextFields, occurredAt: true, assetId: true },
    }),
    db.user.findMany({
      where: { ...identity, roleId: { not: 2 }, createdAt: interval, intentAssetId: realAsset },
      select: { ...contextFields, id: true, createdAt: true, originAssetId: true, intentAssetId: true },
    }),
  ])
  for (const event of starts) {
    const visitor = matchView(visitors, event, event.assetId, event.occurredAt)
    if (visitor) visitor.starts = true
  }
  // Un alta real sigue siendo válida si se perdió la señal del navegador.
  const signups = new Map()
  for (const user of accounts) {
    if (user.originAssetId === QA_ASSET) continue
    const visitor = matchView(visitors, user, user.intentAssetId, user.createdAt)
    if (!visitor) continue
    visitor.registrations = true
    signups.set(user.id, { visitor, createdAt: user.createdAt })
  }
  if (!signups.size) return summarize(visitors)
  // Conservar también las demás cuentas del intervalo para detectar órdenes ambiguas.
  const payments = await db.payment.findMany({
    where: { status: 'COMPLETED', amount: { gt: 0 }, createdAt: interval },
    select: { id: true, userId: true, provider: true, externalOrderId: true, createdAt: true, rawResponse: true },
  })
  for (const payment of uniqueReceipts(payments)) {
    const signup = signups.get(payment.userId)
    if (!signup || payment.ambiguousUser) continue
    const paid = approvedAt(payment)
    if (paid && paid >= signup.createdAt && paid < signup.visitor.expires && paid < until) signup.visitor.buyers = true
  }
  return summarize(visitors)
}
