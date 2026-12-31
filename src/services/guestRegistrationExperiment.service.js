import { uniqueReceipts } from '../utils/commerceReceipts.js'

const DAY = 86400000
const WINDOW_DAYS = 7
const QA_ASSET = 2147483647
const VARIANTS = { guest_a_v1: 'A', guest_b_v1: 'B' }
const INLINE = 'guest_inline_v2'
const groupOf = reason => reason === INLINE ? 'inline' : 'experiment'
const identity = { anonId: { not: null }, sessionId: { not: null }, journeyId: { not: null } }
const realAsset = { gt: 0, lt: QA_ASSET }
const viewFilter = {
  ...identity, eventName: 'guest_registration_view', surface: 'detail', userId: null,
  reason: { in: [...Object.keys(VARIANTS), INLINE] }, assetId: realAsset,
  AND: ['originAssetId', 'intentAssetId'].map(field => ({
    OR: [{ [field]: null }, { [field]: { not: QA_ASSET } }],
  })),
}
const contextFields = { anonId: true, sessionId: true, journeyId: true }
const pathKey = (row, assetId) => JSON.stringify([row.sessionId, row.journeyId, assetId])

function summarize(visitors) {
  const empty = () => ({
    visitors: 0, starts: 0, registrations: 0, buyers: 0,
    matureVisitors: 0, matureStarts: 0, matureRegistrations: 0, matureBuyers: 0,
  })
  const variants = Object.values(VARIANTS).map(variant => ({ variant, ...empty() }))
  const inline = empty()
  function count(visitor, row) {
    row.visitors++
    if (visitor.mature) row.matureVisitors++
    for (const [field, mature] of [['starts', 'matureStarts'], ['registrations', 'matureRegistrations'], ['buyers', 'matureBuyers']]) {
      if (visitor[field]) {
        row[field]++
        if (visitor.mature) row[mature]++
      }
    }
  }
  for (const visitor of visitors.values()) {
    if (visitor.experiment) count(visitor.experiment, variants.find(v => v.variant === VARIANTS[visitor.experiment.reason]))
    if (visitor.inline) count(visitor.inline, inline)
  }
  return { windowDays: WINDOW_DAYS, variants, inline }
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
      visitor = { first: view.occurredAt, paths: new Map() }
      visitors.set(view.anonId, visitor)
    }
    // El experimento y el formulario tienen primeras vistas y plazos independientes.
    const group = groupOf(view.reason)
    if (!visitor[group] && view.occurredAt < end) {
      const expires = +view.occurredAt + WINDOW_DAYS * DAY
      visitor[group] = { reason: view.reason, expires, mature: expires <= now }
    }
    if (visitor[group] && visitor[group].reason !== view.reason) continue
    // Conservar los cambios de formato incluso tras el cierre para no atribuir
    // al experimento un alta posterior en el formulario de la misma ficha.
    const key = pathKey(view, view.assetId)
    if (!visitor.paths.has(key)) visitor.paths.set(key, [])
    const changes = visitor.paths.get(key)
    if (changes.at(-1)?.group !== group) changes.push({ group, at: view.occurredAt })
  }

  // Solo consultamos si estos visitantes ya habían participado en el historial conservado.
  // Acotar el IN evita exceder el límite de parámetros de Prisma en periodos amplios.
  const ids = [...visitors.keys()]
  for (let i = 0; i < ids.length; i += 5000) {
    const previous = await db.commerceEvent.groupBy({
      by: ['anonId', 'reason'],
      where: { ...viewFilter, anonId: { in: ids.slice(i, i + 5000) }, occurredAt: { lt: start } },
    })
    for (const row of previous) {
      const visitor = visitors.get(row.anonId)
      if (!visitor) continue
      delete visitor[groupOf(row.reason)]
      if (!visitor.experiment && !visitor.inline) visitors.delete(row.anonId)
    }
  }
  return visitors
}

function matchView(visitors, row, assetId, at) {
  const visitor = visitors.get(row.anonId)
  const seen = visitor?.paths.get(pathKey(row, assetId))?.findLast(change => change.at <= at)
  const exposure = seen && visitor[seen.group]
  return exposure && at < exposure.expires ? exposure : null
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
        surface: { in: ['register', 'detail'] }, reason: { in: ['email', 'google'] },
      },
      select: { ...contextFields, occurredAt: true, assetId: true, surface: true, reason: true },
    }),
    db.user.findMany({
      where: { ...identity, roleId: { not: 2 }, createdAt: interval, intentAssetId: realAsset },
      select: { ...contextFields, id: true, createdAt: true, originAssetId: true, intentAssetId: true },
    }),
  ])
  for (const event of starts) {
    const visitor = matchView(visitors, event, event.assetId, event.occurredAt)
    if (!visitor) continue
    const validStart = visitor.reason === INLINE
      ? event.surface === 'detail'
      : event.surface === 'register' || event.reason === 'google'
    if (validStart) visitor.starts = true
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
