import { toCopAmountFromPayment } from '../utils/paymentCurrency.js'
import { receiptAttempts, uniqueReceipts } from '../utils/commerceReceipts.js'

const DAY = 86400000
const QA_ASSET = 2147483647
const MAX_GROUPS = 10000
const MAX_OUTPUT = 500
const MAX_PAYMENTS = 500
const MAX_DOWNLOADS = 25000
const interval = (gte, lt) => ({ gte, lt })
const localDay = date => new Date(date.getTime() - 5 * 3600000)
const validAsset = id => Number.isInteger(id) && id > 0 && id < QA_ASSET
const round = value => Math.round((value + Number.EPSILON) * 100) / 100

// Un pago solo puede quedar en una de tres categorías. Los indicios no suman ingresos atribuidos.
export function classifySales(payments, attempts, downloads) {
  const receipts = uniqueReceipts(payments)
  const rate = toCopAmountFromPayment({ amount: 1, currency: 'USD' })
  const linked = new Map()
  const byUser = new Map()
  const sales = []
  for (const a of receiptAttempts(receipts, attempts)) {
    if (!linked.has(a.paymentId)) linked.set(a.paymentId, [])
    linked.get(a.paymentId).push(a)
  }
  for (const p of receipts) {
    const approved = (linked.get(p.id) || []).filter(a => a.userId != null && a.userId === p.userId &&
      a.status === 'APPROVED' && !(a.createdAt > p.createdAt) && a.originAssetId !== QA_ASSET && a.intentAssetId !== QA_ASSET)
    const intents = new Set(approved.map(a => a.intentAssetId).filter(validAsset))
    const intent = intents.size === 1 ? [...intents][0] : null
    const cop = toCopAmountFromPayment(p)
    const sale = {
      assetId: intent, userId: p.userId, at: +(approved[0]?.paidAt || p.createdAt),
      type: intent ? 'direct' : 'unknown', cop,
      usd: p.currency?.toUpperCase() === 'USD' ? Number(p.amount) : cop / rate,
    }
    sales.push(sale)
    if (p.ambiguousUser) continue
    if (!byUser.has(p.userId)) byUser.set(p.userId, [])
    byUser.get(p.userId).push(sale)
  }
  for (const list of byUser.values()) list.sort((a, b) => b.at - a.at)
  // Ventana de 24 h. No reaprovechar la misma solicitud para dos compras próximas.
  for (const d of downloads) {
    const latest = byUser.get(d.userId)?.find(s => +d.downloadedAt >= s.at)
    if (latest?.type !== 'unknown' || +d.downloadedAt - latest.at >= DAY || !validAsset(d.assetId)) continue
    latest.type = 'inferred'
    latest.assetId = d.assetId
  }
  return sales
}

async function salesFor(prisma, range) {
  const payments = await prisma.payment.findMany({
    where: { status: 'COMPLETED', createdAt: interval(range.start, range.end) },
    select: { id: true, provider: true, externalOrderId: true, createdAt: true, userId: true, amount: true, currency: true, rawResponse: true },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: MAX_PAYMENTS + 1,
  })
  if (!payments.length) return { sales: [], partial: false }
  const selected = payments.slice(0, MAX_PAYMENTS)
  // La primera solicitud es una pista de las 24 h posteriores, incluso al cruzar medianoche.
  const until = new Date(Math.min(+range.end + DAY, range.now?.getTime() ?? Infinity))
  const [attempts, downloads] = await Promise.all([
    prisma.paymentAttempt.findMany({
      where: { paymentId: { in: selected.map(p => p.id) }, status: 'APPROVED' },
      select: { paymentId: true, intentAssetId: true, originAssetId: true, createdAt: true, status: true, paidAt: true, userId: true },
      orderBy: { id: 'desc' },
    }),
    prisma.downloadHistory.findMany({
      where: {
        userId: { in: [...new Set(selected.map(p => p.userId))] },
        downloadedAt: interval(range.start, until),
      },
      select: { userId: true, assetId: true, downloadedAt: true },
      orderBy: [{ downloadedAt: 'asc' }, { id: 'asc' }], take: MAX_DOWNLOADS + 1,
    }),
  ])
  // Una recompra posterior al cierre puede separar el pago de la descarga.
  // Solo se usa como límite de atribución, nunca se suma al informe.
  const candidates = downloads.slice(0, MAX_DOWNLOADS)
  const laterUsers = [...new Set(candidates.filter(d => d.downloadedAt >= range.end).map(d => d.userId))]
  const following = laterUsers.length ? await prisma.payment.groupBy({
    by: ['userId'], _min: { createdAt: true },
    where: { status: 'COMPLETED', userId: { in: laterUsers }, createdAt: interval(range.end, until) },
  }) : []
  const nextSale = new Map(following.map(p => [p.userId, p._min.createdAt]))
  const eligible = candidates.filter(d => !nextSale.has(d.userId) || d.downloadedAt < nextSale.get(d.userId))
  return {
    sales: classifySales(selected, attempts, eligible),
    partial: payments.length > MAX_PAYMENTS || downloads.length > MAX_DOWNLOADS,
  }
}

function cover(images) {
  try {
    const parsed = typeof images === 'string' ? JSON.parse(images) : images
    const first = Array.isArray(parsed) ? parsed[0] : null
    return typeof first === 'string' ? first : null
  } catch { return null }
}

const signals = {
  model_view: 'views', download_click: 'clicks', premium_blocked: 'blocked',
  model_impression: 'impressions', premium_offer_click: 'offers', download_opened: 'opened',
}

async function models(prisma, range) {
  const [events, requests, attribution, registrations] = await Promise.all([
    prisma.commerceEvent.groupBy({
      by: ['assetId', 'eventName'],
      where: {
        occurredAt: interval(range.start, range.end), assetId: { gt: 0, lt: QA_ASSET },
        eventName: { in: Object.keys(signals) },
      },
      _count: { id: true }, orderBy: { _count: { id: 'desc' } }, take: MAX_GROUPS + 1,
    }),
    prisma.downloadHistory.groupBy({
      by: ['assetId'], where: { downloadedAt: interval(range.start, range.end) },
      _count: { id: true }, orderBy: { _count: { id: 'desc' } }, take: MAX_GROUPS + 1,
    }),
    salesFor(prisma, range),
    // Una cuenta por alta, aunque el navegador repita eventos o vuelva a iniciar sesión.
    prisma.user.groupBy({
      by: ['intentAssetId'],
      where: { createdAt: interval(range.start, range.end), roleId: { not: 2 } },
      _count: { id: true }, orderBy: { _count: { id: 'desc' } }, take: MAX_GROUPS + 1,
    }),
  ])
  const map = new Map()
  const get = id => {
    if (!map.has(id)) map.set(id, {
      id, impressions: 0, views: 0, clicks: 0, blocked: 0, offers: 0, requests: 0,
      registrations: 0, opened: 0, direct: 0, inferred: 0, cop: 0, usd: 0, buyers: new Set(),
    })
    return map.get(id)
  }
  for (const e of events) get(e.assetId)[signals[e.eventName]] = e._count.id
  for (const d of requests) if (validAsset(d.assetId)) get(d.assetId).requests = d._count.id
  const totals = { direct: 0, inferred: 0, unknown: 0, cop: 0, usd: 0, unlinkedRegistrations: 0 }
  for (const entry of registrations) {
    if (validAsset(entry.intentAssetId)) get(entry.intentAssetId).registrations = entry._count.id
    else if (entry.intentAssetId == null) totals.unlinkedRegistrations += entry._count.id
  }
  for (const sale of attribution.sales) {
    totals[sale.type]++
    if (!sale.assetId) continue
    const row = get(sale.assetId)
    row[sale.type]++
    if (sale.type === 'direct') {
      row.buyers.add(sale.userId)
      row.cop += sale.cop
      totals.cop += sale.cop
      row.usd += sale.usd
      totals.usd += sale.usd
    }
  }
  const rows = [...map.values()]
  for (const key of ['blocked', 'registrations', 'views', 'clicks', 'requests', 'opened']) {
    totals[key] = rows.reduce((sum, row) => sum + row[key], 0)
  }
  totals.usd = round(totals.usd)
  rows.sort((a, b) => b.direct - a.direct || b.registrations - a.registrations ||
    b.inferred - a.inferred || b.blocked - a.blocked ||
    b.clicks - a.clicks || b.requests - a.requests || b.views - a.views || b.impressions - a.impressions || a.id - b.id)
  const top = rows.slice(0, MAX_OUTPUT)
  const assets = top.length ? await prisma.asset.findMany({
    where: { id: { in: top.map(row => row.id) } },
    select: { id: true, title: true, titleEn: true, slug: true, status: true, images: true },
  }) : []
  const info = new Map(assets.map(a => [a.id, a]))
  return {
    totals, count: rows.length, partial: attribution.partial ||
      [events, requests, registrations].some(group => group.length > MAX_GROUPS),
    rows: top.map(row => {
      const asset = info.get(row.id)
      return { ...row, usd: round(row.usd), buyers: row.buyers.size, title: asset?.title, titleEn: asset?.titleEn,
        slug: asset?.status === 'PUBLISHED' ? asset.slug : null, image: cover(asset?.images) }
    }),
  }
}

// Misma instantánea para no duplicar búsquedas si se archivan durante una lectura.
function queries(prisma, start, end, calendarEnd = end) {
  const createdAt = interval(start, end)
  const options = { by: ['queryNormNoAccents'], _count: { id: true },
    orderBy: { _count: { id: 'desc' } }, take: MAX_GROUPS + 1 }
  return [
    prisma.searchEvent.groupBy({ ...options, where: { createdAt }, _sum: { clickCount: true } }),
    prisma.searchEvent.groupBy({ ...options, where: { createdAt, resultCount: 0 } }),
    prisma.searchDaily.groupBy({
      // El archivo conserva fechas de Bogotá sin hora, incluso si el día de hoy está incompleto.
      by: ['queryNorm'], where: { day: interval(localDay(start), localDay(calendarEnd)) },
      _sum: { searches: true, emptyCount: true, clickCount: true },
      orderBy: { _sum: { searches: 'desc' } }, take: MAX_GROUPS + 1,
    }),
  ]
}

function safeTerm(term) {
  return term && term !== '[omitida]' && term.length <= 80 &&
    !/@|:\/|www\.|[a-z0-9]{32,}/i.test(term) && term.replace(/\D/g, '').length < 7
}

export function combineDemand(current, previous) {
  const rows = new Map()
  const totals = { searches: 0, empty: 0, clicks: 0, previous: 0 }
  for (const [batches, prior] of [[current, false], [previous, true]]) {
    for (let i = 0; i < batches.length; i++) {
      for (const item of batches[i]) {
        const term = item.queryNormNoAccents || item.queryNorm
        const searches = i === 0 ? item._count.id : i === 2 ? item._sum.searches : 0
        const clicks = item._sum?.clickCount || 0
        const empty = i === 1 ? item._count.id : item._sum?.emptyCount || 0
        if (prior) totals.previous += searches
        else {
          totals.searches += searches
          totals.empty += empty
          totals.clicks += clicks
        }
        if (!safeTerm(term) || (prior && !rows.has(term))) continue
        const row = rows.get(term) || { term, searches: 0, empty: 0, clicks: 0, previous: 0 }
        if (prior) row.previous += searches
        else {
          row.searches += searches
          row.empty += empty
          row.clicks += clicks
        }
        rows.set(term, row)
      }
    }
  }
  const all = [...rows.values()].map(row => ({ ...row, change: row.searches - row.previous }))
  all.sort((a, b) => b.searches - a.searches || b.clicks - a.clicks || a.term.localeCompare(b.term))
  // Preservar incluso términos de baja frecuencia cuando no hubo coincidencias.
  const retained = new Set([...all.filter(row => row.empty).slice(0, 150), ...all.slice(0, MAX_OUTPUT)])
  return {
    totals, count: all.length, rows: [...retained].sort((a, b) => b.searches - a.searches),
    partial: [...current, ...previous].some(list => list.length > MAX_GROUPS),
  }
}

// Pistas sobre personajes y temas. Un modelo puede pertenecer a varias etiquetas.
async function clickedTopics(prisma, range) {
  const ranked = await prisma.searchClick.groupBy({
    by: ['assetId'], where: { createdAt: interval(range.start, range.end) },
    _count: { id: true }, orderBy: { _count: { id: 'desc' } }, take: 500,
  })
  if (!ranked.length) return []
  const counts = new Map(ranked.map(row => [row.assetId, row._count.id]))
  const assets = await prisma.asset.findMany({
    where: { id: { in: [...counts.keys()] }, status: 'PUBLISHED' },
    select: { id: true, tags: { select: { name: true, nameEn: true, slug: true } } },
  })
  const topics = new Map()
  for (const asset of assets) {
    for (const tag of asset.tags) {
      const topic = topics.get(tag.slug) || { ...tag, clicks: 0, models: 0 }
      topic.clicks += counts.get(asset.id)
      topic.models++
      topics.set(tag.slug, topic)
    }
  }
  return [...topics.values()].sort((a, b) => b.clicks - a.clicks || b.models - a.models).slice(0, 8)
}

export async function getCatalog(prisma, range, tab) {
  if (tab === 'models') return models(prisma, range)
  if (tab !== 'demand') throw new Error('Unknown catalog report')
  const groups = await prisma.$transaction([
    ...queries(prisma, range.start, range.end, range.calendarEnd), ...queries(prisma, range.prevStart, range.start),
  ], { isolationLevel: 'RepeatableRead' })
  const topics = await clickedTopics(prisma, range)
  return { ...combineDemand(groups.slice(0, 3), groups.slice(3)), topics }
}
