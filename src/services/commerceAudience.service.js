import { toCopAmountFromPayment } from '../utils/paymentCurrency.js'

const QA_ASSET = 2147483647
const DAY = 86400000
const MAX_BUYERS = 150
const MAX_DOWNLOADS = 20000
const MAX_EVENTS = 15000
const idOf = value => Number.isInteger(value) && value > 0 && value < QA_ASSET ? value : null
const reelOf = row => idOf(row?.reelId) || idOf(Number(/^reel[-_](\d+)$/i.exec(row?.utmCampaign || '')?.[1]))

// Las UTM pueden contener identificadores de cuenta o texto libre. Solo se exponen canales conocidos.
function channel(value) {
  const key = String(value || '').toLowerCase().split(':')[0].replace(/^www\./, '')
  if (/^(youtube(_short)?|youtube\.com|youtu\.be)$/.test(key)) return 'YouTube'
  if (/^instagram(_bio|\.com)?$/.test(key)) return 'Instagram'
  if (/^facebook(\.com)?$/.test(key)) return 'Facebook'
  return ({
    __proto__: null,
    threads: 'Threads', pinterest: 'Pinterest', tiktok: 'TikTok', bluesky: 'Bluesky',
    mastodon: 'Mastodon', tumblr: 'Tumblr', google: 'Google', 'google.com': 'Google',
    bing: 'Bing', 'bing.com': 'Bing', yandex: 'Yandex', 'yandex.com': 'Yandex',
    'yandex.ru': 'Yandex', direct: 'direct',
  })[key] || 'other'
}

async function salesFor(prisma, createdAt, buyers) {
  const payments = await prisma.payment.findMany({
    where: { createdAt, status: 'COMPLETED' },
    select: {
      id: true, userId: true, createdAt: true, amount: true, currency: true, rawResponse: true,
      utmCampaign: true, utmSource: true, planType: true,
      ...(buyers && { user: { select: { createdAt: true, utmSource: true } } }),
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  })
  if (!payments.length) return []
  const attempts = await prisma.paymentAttempt.findMany({
    where: { paymentId: { in: payments.map(p => p.id) }, status: 'APPROVED' },
    orderBy: { id: 'asc' },
    select: {
      paymentId: true, userId: true, reelId: true, utmSource: true, utmCampaign: true,
      intentAssetId: true, originAssetId: true, journeyId: true, paidAt: true,
    },
  })
  const linked = new Map()
  for (const a of attempts) {
    if (!linked.has(a.paymentId)) linked.set(a.paymentId, [])
    linked.get(a.paymentId).push(a)
  }
  // Un pago con intentos contradictorios sigue siendo una sola venta sin atribución definitiva.
  return payments.map(p => {
    const valid = (linked.get(p.id) || []).filter(a => a.userId === p.userId)
    const unique = read => {
      const candidates = new Set(valid.map(read).filter(Boolean))
      return candidates.size === 1 ? [...candidates][0] : null
    }
    const reelIds = new Set(valid.map(reelOf).filter(Boolean))
    const reelId = reelIds.size ? unique(reelOf) : reelOf(p)
    const source = reelId && reelIds.size
      ? unique(a => reelOf(a) === reelId && a.utmSource) || (reelOf(p) === reelId && p.utmSource)
      : p.utmSource || unique(a => a.utmSource)
    return {
      userId: p.userId, createdAt: p.createdAt, registeredAt: p.user?.createdAt,
      paidAt: valid.find(a => a.paidAt)?.paidAt || p.createdAt, cop: toCopAmountFromPayment(p),
      plan: p.planType, reelId, source: channel(source || (!reelId && p.user?.utmSource)),
      originId: unique(a => idOf(a.originAssetId)), intentId: unique(a => idOf(a.intentAssetId)),
      journeyId: unique(a => a.journeyId),
    }
  })
}

function counters() {
  return { clicks: 0, visits: 0, registrations: 0, payments: 0, cop: 0 }
}

async function reels(prisma, createdAt) {
  const campaigns = [{ startsWith: 'reel-' }, { startsWith: 'reel_' }].map(utmCampaign => ({ utmCampaign }))
  const [sales, clicks, visits, signups, intents] = await Promise.all([
    salesFor(prisma, createdAt, false),
    prisma.shortLinkClick.groupBy({ by: ['shortLinkId', 'source'], where: { createdAt }, _count: { _all: true } }),
    prisma.marketingVisit.groupBy({
      by: ['utmSource', 'utmCampaign'], where: { createdAt, OR: campaigns }, _count: { _all: true },
    }),
    prisma.user.groupBy({
      by: ['utmSource', 'utmCampaign', 'reelId'],
      where: { createdAt, OR: [...campaigns, { reelId: { not: null } }] }, _count: { _all: true },
    }),
    prisma.commerceEvent.groupBy({
      by: ['reelId'], where: { occurredAt: createdAt, eventName: 'premium_blocked',
        reelId: { not: null }, assetId: { not: QA_ASSET } }, _count: { _all: true },
    }),
  ])
  const links = clicks.length ? await prisma.shortLink.findMany({
    where: { id: { in: clicks.map(c => c.shortLinkId) }, refType: 'reel' },
    select: { id: true, refId: true, code: true },
  }) : []
  const linkById = new Map(links.map(l => [l.id, l]))
  const rows = new Map()
  const totals = { ...counters(), rotatingClicks: 0, blocks: 0, otherSales: 0 }
  function getRow(id) {
    if (!rows.has(id)) rows.set(id, { id, ...counters(), blocks: 0, channels: new Map() })
    return rows.get(id)
  }
  function add(id, network, metric, count) {
    if (!id) return
    const row = getRow(id)
    if (!row.channels.has(network)) row.channels.set(network, { network, ...counters() })
    row.channels.get(network)[metric] += count
    row[metric] += count
    totals[metric] += count
  }
  for (const c of clicks) {
    const link = linkById.get(c.shortLinkId)
    if (!link) continue
    // /v/hoy cambia de destino. Sin instantánea del enlace, el refId actual no prueba los clics anteriores.
    if (link.code === 'hoy' || c.source === 'instagram_bio') {
      totals.rotatingClicks += c._count._all
      continue
    }
    add(idOf(link.refId), channel(c.source), 'clicks', c._count._all)
  }
  for (const visit of visits) add(reelOf(visit), channel(visit.utmSource), 'visits', visit._count._all)
  for (const signup of signups) {
    const network = signup.reelId && reelOf({ utmCampaign: signup.utmCampaign }) !== signup.reelId
      ? 'other' : channel(signup.utmSource)
    add(reelOf(signup), network, 'registrations', signup._count._all)
  }
  for (const intent of intents) {
    if (!idOf(intent.reelId)) continue
    getRow(intent.reelId).blocks += intent._count._all
    totals.blocks += intent._count._all
  }
  for (const sale of sales) {
    if (!sale.reelId) { totals.otherSales++; continue }
    add(sale.reelId, sale.source, 'payments', 1)
    add(sale.reelId, sale.source, 'cop', sale.cop)
  }
  const posts = await prisma.reelPost.findMany({
    where: { OR: [{ id: { in: [...rows.keys()] } }, { publishedAt: createdAt, simulated: false }] },
    select: { id: true, assetTitle: true, title: true, subject: true, publishedAt: true, simulated: true },
  })
  for (const p of posts) {
    Object.assign(getRow(p.id), { title: p.assetTitle || p.title || p.subject, publishedAt: p.simulated ? null : p.publishedAt })
  }
  const items = [...rows.values()].map(row => ({
    ...row, channels: [...row.channels.values()].sort((a, b) => b.visits - a.visits || b.clicks - a.clicks),
  })).sort((a, b) => b.payments - a.payments || b.visits - a.visits || b.clicks - a.clicks || b.id - a.id)
  return { totals, items }
}

async function buyers(prisma, createdAt) {
  const sales = await salesFor(prisma, createdAt, true)
  const byUser = new Map()
  for (const sale of sales) {
    if (!byUser.has(sale.userId)) byUser.set(sale.userId, [])
    byUser.get(sale.userId).push(sale)
  }
  const ids = [...byUser.keys()]
  const totals = { buyers: ids.length, repeat: 0, payments: sales.length, cop: sales.reduce((sum, p) => sum + p.cop, 0) }
  if (!ids.length) return { totals, items: [], limited: false }
  const selected = ids.slice(0, MAX_BUYERS)
  const userId = { in: selected }
  const journeyIds = selected.map(id => byUser.get(id)[0].journeyId).filter(Boolean)
  const before = { gte: new Date(+createdAt.gte - DAY), lt: createdAt.lt }
  const [history, downloads, events, searchClicks] = await Promise.all([
    prisma.payment.groupBy({
      by: ['userId'], where: { status: 'COMPLETED', userId: { in: ids }, createdAt: { lt: createdAt.gte } },
      _count: { _all: true }, _min: { createdAt: true },
    }),
    prisma.downloadHistory.findMany({
      where: { userId, downloadedAt: createdAt, assetId: { not: QA_ASSET } },
      select: { userId: true, assetId: true, assetTitle: true, downloadedAt: true },
      orderBy: [{ downloadedAt: 'asc' }, { id: 'asc' }], take: MAX_DOWNLOADS + 1,
    }),
    prisma.commerceEvent.findMany({
      where: {
        OR: [{ userId }, ...(journeyIds.length ? [{ journeyId: { in: journeyIds }, userId: null }] : [])],
        occurredAt: before, eventName: { in: ['model_view', 'premium_blocked', 'plan_selected', 'checkout_started'] },
        AND: [{ OR: [{ assetId: null }, { assetId: { not: QA_ASSET } }] }],
      },
      select: { userId: true, journeyId: true, occurredAt: true, eventName: true, assetId: true },
      orderBy: { occurredAt: 'desc' }, take: MAX_EVENTS + 1,
    }),
    prisma.searchClick.findMany({
      where: { createdAt: before, event: { userId }, assetId: { not: QA_ASSET } },
      select: { assetId: true, createdAt: true, event: { select: { userId: true } } },
      orderBy: { createdAt: 'desc' }, take: MAX_EVENTS + 1,
    }),
  ])
  const prior = new Map(history.map(h => [h.userId, h]))
  totals.repeat = ids.filter(id => prior.has(id) || byUser.get(id).length > 1).length
  const limited = downloads.length > MAX_DOWNLOADS || events.length > MAX_EVENTS || searchClicks.length > MAX_EVENTS
  const requests = new Map(selected.map(id => [id, []]))
  for (const d of downloads.slice(0, MAX_DOWNLOADS)) {
    if (d.downloadedAt >= byUser.get(d.userId)[0].paidAt) requests.get(d.userId).push(d)
  }
  const assetIds = new Set()
  const details = selected.map(id => {
    const orders = byUser.get(id)
    const latest = orders[0]
    const withinDay = date => date <= latest.paidAt && +latest.paidAt - date <= DAY
    const interactions = events.filter(e => (e.userId === id || (latest.journeyId && !e.userId && e.journeyId === latest.journeyId))
      && withinDay(e.occurredAt))
    const timeline = ['model_view', 'premium_blocked', 'plan_selected', 'checkout_started']
      .map(name => interactions.find(e => e.eventName === name)).filter(Boolean)
      .map(e => ({ name: e.eventName, date: e.occurredAt, assetId: e.assetId }))
    const click = searchClicks.find(c => c.event.userId === id && withinDay(c.createdAt))
    if (click) timeline.push({ name: 'search_click', date: click.createdAt, assetId: click.assetId })
    timeline.sort((a, b) => a.date - b.date)
    const usage = requests.get(id)
    const models = [...new Set(usage.map(d => d.assetId))]
    for (const item of [...timeline.map(e => e.assetId), latest.intentId, latest.originId, ...models]) {
      if (item) assetIds.add(item)
    }
    return { latest, orders, timeline, models, usage }
  })
  const assets = assetIds.size ? await prisma.asset.findMany({
    where: { id: { in: [...assetIds] } },
    select: { id: true, title: true, categories: { select: { name: true } } },
  }) : []
  const lookup = new Map(assets.map(a => [a.id, a]))
  const title = id => id ? lookup.get(id)?.title || '#' + id : null
  const items = details.map(({ latest: p, orders, timeline, models, usage }, index) => {
    const past = prior.get(p.userId)
    const categories = new Map()
    for (const id of models) {
      for (const category of lookup.get(id)?.categories || []) {
        categories.set(category.name, 1 + (categories.get(category.name) || 0))
      }
    }
    const first = usage[0]
    return {
      number: index + 1, source: p.source, reelId: p.reelId, paidAt: p.paidAt, registeredAt: p.registeredAt,
      prior: past?._count._all || 0, firstPaidAt: past?._min.createdAt || orders.at(-1).paidAt,
      purchases: orders.map(o => ({ date: o.paidAt, plan: o.plan, cop: o.cop })),
      cop: orders.reduce((sum, o) => sum + o.cop, 0),
      origin: title(p.originId), intent: title(p.intentId),
      timeline: timeline.map(t => ({ name: t.name, date: t.date, model: title(t.assetId) })),
      firstRequest: first ? { date: first.downloadedAt, title: first.assetTitle || title(first.assetId) } : null,
      distinctModels: models.length, requests: usage.length,
      days: new Set(usage.map(d => new Date(+d.downloadedAt - 5 * 3600000).toISOString().slice(0, 10))).size,
      categories: [...categories.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4),
      models: models.slice(0, 8).map(title),
    }
  })
  return { totals, items, limited }
}

export async function getAudience(prisma, range, tab) {
  const createdAt = { gte: range.start, lt: range.end }
  return tab === 'reels' ? reels(prisma, createdAt) : buyers(prisma, createdAt)
}
