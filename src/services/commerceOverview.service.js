import { toCopAmountFromPayment } from '../utils/paymentCurrency.js'

const DAY = 86400000
const BOGOTA = 5 * 3600000
const QA_ASSET = 2147483647
const round = value => Math.round((value + Number.EPSILON) * 100) / 100
const percent = (value, base) => base ? round(100 * value / base) : null
const localDay = date => new Date(+date - BOGOTA).toISOString().slice(0, 10)
const localMonth = date => localDay(date).slice(0, 7)
const monthStart = month => new Date(month + '-01T05:00:00.000Z')
const nextMonth = date => new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1, 5))
const during = (date, start, end) => date >= start && date < end
const sum = (rows, field) => round(rows.reduce((total, row) => total + row[field], 0))

// Los USD son una equivalencia indicativa. Los gastos e ingresos en COP respetan
// el cambio guardado al registrar cada operación, como en el panel de ventas.
const referenceRate = () => toCopAmountFromPayment({ amount: 1, currency: 'USD' })

async function receipts(db, windows, rate) {
  const rows = await db.payment.findMany({
    where: { status: 'COMPLETED', OR: windows.map(([gte, lt]) => ({ createdAt: { gte, lt } })) },
    select: { id: true, userId: true, createdAt: true, currency: true, amount: true, rawResponse: true },
  })
  return rows.map(row => {
    const grossCop = toCopAmountFromPayment(row)
    const grossUsd = row.currency.toUpperCase() === 'USD' ? Number(row.amount) : grossCop / rate
    return { id: row.id, userId: row.userId, createdAt: row.createdAt, grossCop, grossUsd }
  })
}

// Un reintento con el mismo dato no duplica la venta. Dos atribuciones
// incompatibles para el mismo pago impiden adjudicarlo a un único recorrido.
function attributed(payments, links, field) {
  const owners = new Map(payments.map(p => [p.id, p.userId]))
  const result = new Map()
  for (const link of links) {
    if (link.status !== 'APPROVED' || owners.get(link.paymentId) !== link.userId) continue
    const value = link[field]
    if (!value || value === QA_ASSET) continue
    if (result.has(link.paymentId) && result.get(link.paymentId) !== value) result.set(link.paymentId, null)
    else result.set(link.paymentId, value)
  }
  for (const [key, value] of result) if (value === null) result.delete(key)
  return result
}

async function coverage(db, { start, end }, payments) {
  // Contar en MySQL para evitar cargar en memoria todas las impresiones de las tarjetas.
  const [rows, links] = await Promise.all([
    db.$queryRaw`
      SELECT MIN(occurredAt) AS firstEvent, MAX(occurredAt) AS lastEvent,
             COUNT(*) AS events, COUNT(DISTINCT journeyId) AS journeys
      FROM commerceevent
      WHERE occurredAt >= ${start} AND occurredAt < ${end}
        AND (assetId IS NULL OR assetId <> ${QA_ASSET})`,
    payments.length ? db.paymentAttempt.findMany({
      where: { paymentId: { in: payments.map(p => p.id) } },
      select: { paymentId: true, userId: true, journeyId: true, intentAssetId: true, status: true },
    }) : [],
  ])
  const row = rows[0]
  return {
    firstEvent: row.firstEvent, lastEvent: row.lastEvent,
    events: Number(row.events), journeys: Number(row.journeys),
    linkedSales: attributed(payments, links, 'journeyId').size,
    intentSales: attributed(payments, links, 'intentAssetId').size,
  }
}

function summarize(sales, users, firstPurchases, start, end) {
  const registrations = users.filter(user => during(user.createdAt, start, end))
  const buyers = new Set(sales.map(p => p.userId))
  const converted = registrations.filter(user => buyers.has(user.id)).length
  const returningBuyers = [...buyers].filter(id => firstPurchases.get(id) < start).length
  const grossCop = sum(sales, 'grossCop')
  return {
    grossCop, grossUsd: sum(sales, 'grossUsd'), sales: sales.length,
    buyers: buyers.size, newBuyers: buyers.size - returningBuyers, returningBuyers,
    registrations: registrations.length, converted, conversion: percent(converted, registrations.length),
    averageCop: sales.length ? round(grossCop / sales.length) : null,
  }
}

function timeSeries(sales, users, { start, end, calendarEnd = end }) {
  const day = new Map(), week = new Map(), month = new Map()
  const bucket = (map, date) => {
    if (!map.has(date)) map.set(date, { date, sales: 0, registrations: 0, grossCop: 0, grossUsd: 0 })
    return map.get(date)
  }
  const points = date => {
    const key = localDay(date)
    const weekday = (new Date(+date - BOGOTA).getUTCDay() + 6) % 7
    return [
      bucket(day, key), bucket(week, localDay(date - weekday * DAY)), bucket(month, key.slice(0, 7) + '-01'),
    ]
  }
  // Al consultar justo a medianoche, hoy todavía debe aparecer con valor cero.
  for (let date = +start; date < +calendarEnd; date += DAY) points(date)
  for (const user of users) {
    if (during(user.createdAt, start, end)) for (const item of points(user.createdAt)) item.registrations++
  }
  for (const sale of sales) {
    for (const item of points(sale.createdAt)) {
      item.sales++
      item.grossCop += sale.grossCop
      item.grossUsd += sale.grossUsd
    }
  }
  const finish = map => [...map.values()].map(p => ({ ...p, grossCop: round(p.grossCop), grossUsd: round(p.grossUsd) }))
  return { day: finish(day), week: finish(week), month: finish(month) }
}

async function overview(db, range) {
  const { start, prevStart, end, now } = range
  const rate = referenceRate()
  const month = localMonth(now)
  const goalStart = monthStart(month)
  const [payments, users] = await Promise.all([
    receipts(db, [[prevStart, end], [goalStart, now]], rate),
    db.user.findMany({ where: { createdAt: { gte: prevStart, lt: end } }, select: { id: true, createdAt: true } }),
  ])
  const current = payments.filter(p => during(p.createdAt, start, end))
  const previous = payments.filter(p => during(p.createdAt, prevStart, start))
  const ids = [...new Set([...current, ...previous].map(s => s.userId))]
  const [tracked, first] = await Promise.all([
    coverage(db, range, current),
    ids.length ? db.payment.groupBy({
      by: ['userId'], where: { userId: { in: ids }, status: 'COMPLETED' }, _min: { createdAt: true },
    }) : [],
  ])
  const firstPurchases = new Map(first.map(row => [row.userId, row._min.createdAt]))
  return {
    current: summarize(current, users, firstPurchases, start, end),
    previous: summarize(previous, users, firstPurchases, prevStart, start),
    goal: { month, usd: sum(payments.filter(p => during(p.createdAt, goalStart, now)), 'grossUsd'), target: 100, rate },
    series: timeSeries(current, users, range), coverage: tracked,
  }
}

const SIGNALS = {
  login_required: 'loginRequired', premium_blocked: 'premiumBlocked', premium_offer_view: 'offerViews',
  premium_offer_click: 'offerClicks', registration_started: 'registrationStarts',
  registration_completed: 'registrations', download_error: 'errors',
}
const STEPS = ['model_view', 'download_click', 'premium_blocked', 'premium_offer_click', 'pricing_view', 'plan_selected']
const DIRECT = STEPS.slice(4)
const FUNNEL_EVENTS = [...new Set([...STEPS, ...Object.keys(SIGNALS)])]

async function readJourneys(db, { start, end }) {
  const journeys = new Map()
  // El orden de llegada de lotes no es el de interacción. Ante empate se respeta
  // el orden de inserción dentro del lote. Las impresiones quedan fuera del embudo.
  let last
  do {
    const rows = await db.commerceEvent.findMany({
      where: {
        occurredAt: { gte: start, lt: end }, journeyId: { not: null },
        eventName: { in: FUNNEL_EVENTS }, OR: [{ assetId: null }, { assetId: { not: QA_ASSET } }],
        ...(last && { AND: [{ OR: [
          { occurredAt: { gt: last.occurredAt } },
          { occurredAt: last.occurredAt, id: { gt: last.id } },
        ] }] }),
      },
      select: { id: true, assetId: true, journeyId: true, eventName: true, occurredAt: true },
      orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }], take: 5000,
    })
    for (const e of rows) {
      const { eventName: name, journeyId, assetId } = e
      if (!journeys.has(journeyId)) journeys.set(journeyId, { models: new Map(), path: 0, direct: 0, signals: new Set() })
      const state = journeys.get(journeyId)
      if (SIGNALS[name]) state.signals.add(SIGNALS[name])
      // La vista, descarga, bloqueo y oferta deben corresponder a la misma ficha.
      if (state.path < 4 && assetId) {
        const index = state.models.get(assetId) || 0
        if (name === STEPS[index]) {
          state.models.set(assetId, index + 1)
          state.path = Math.max(state.path, index + 1)
        }
      } else if (state.path >= 4 && name === STEPS[state.path]) {
        state.path++
        if (state.path === STEPS.length) state.pathAt = e.occurredAt
      }
      if (name === DIRECT[state.direct]) {
        state.direct++
        if (state.direct === DIRECT.length) state.directAt = e.occurredAt
      }
    }
    last = rows.length === 5000 ? rows.at(-1) : null
  } while (last)
  return journeys
}

function stages(journeys, field, steps) {
  const counts = [...steps, 'checkout', 'purchase'].map(() => 0)
  for (const state of journeys.values()) {
    for (let i = 0; i < state[field]; i++) counts[i]++
  }
  return [...steps, 'checkout', 'purchase'].map((key, i) => ({
    key, count: counts[i], rate: percent(counts[i], counts[i ? i - 1 : 0]), lost: i ? counts[i - 1] - counts[i] : 0,
  }))
}

async function funnel(db, range) {
  const { start, end } = range
  const where = { createdAt: { gte: start, lt: end } }
  const [payments, attempts, journeys] = await Promise.all([
    db.payment.findMany({ where: { ...where, status: 'COMPLETED' }, select: { id: true, userId: true, createdAt: true } }),
    db.paymentAttempt.findMany({
      where, select: { createdAt: true, journeyId: true, paymentId: true, userId: true, status: true },
    }),
    readJourneys(db, range),
  ])
  const sales = new Map(payments.map(p => [p.id, p]))
  const paidJourneys = attributed(payments, attempts, 'journeyId')
  const totals = { total: attempts.length, approved: 0, cancelled: 0, failed: 0, pending: 0 }
  for (const attempt of attempts) {
    if (attempt.status === 'APPROVED') totals.approved++
    else if (attempt.status === 'CANCELLED') totals.cancelled++
    else if (['REJECTED', 'ERROR', 'FAILED', 'REFUNDED', 'CHARGED_BACK', 'DISPUTED'].includes(attempt.status)) totals.failed++
    else totals.pending++
    const state = journeys.get(attempt.journeyId)
    if (!state) continue
    const sale = sales.get(attempt.paymentId)
    const paid = sale && sale.userId === attempt.userId && sale.createdAt >= attempt.createdAt
      && attempt.status === 'APPROVED' && paidJourneys.get(sale.id) === attempt.journeyId
    // Nunca aceptar una compra indicada por el navegador.
    for (const [key, steps] of [['path', STEPS], ['direct', DIRECT]]) {
      if (state[key + 'At'] && state[key + 'At'] <= attempt.createdAt) {
        state[key] = Math.max(state[key], steps.length + (paid ? 2 : 1))
      }
    }
  }
  const signals = Object.fromEntries(Object.values(SIGNALS).map(name => [name, 0]))
  for (const journey of journeys.values()) for (const key of journey.signals) signals[key]++
  return {
    stages: stages(journeys, 'path', STEPS), directStages: stages(journeys, 'direct', DIRECT),
    signals, attempts: totals, sales: payments.length, coverage: await coverage(db, range, payments),
  }
}

function balance(grossCop, expensesCop) {
  const netCop = expensesCop == null ? null : round(grossCop - expensesCop)
  return { grossCop, expensesCop, netCop, margin: netCop == null ? null : percent(netCop, grossCop) }
}

async function profit(db, { start, end, calendarEnd = end, now }) {
  const from = monthStart(localMonth(start))
  const to = nextMonth(monthStart(localMonth(+calendarEnd - 1)))
  const rate = referenceRate()
  const [payments, expenses] = await Promise.all([
    receipts(db, [[from, to > now ? now : to]], rate),
    db.monthlyExpense.findMany({
      where: { startMonth: { lte: localMonth(+to - 1) }, OR: [
        { startMonth: { gte: localMonth(from) } },
        { recurring: true, OR: [{ endMonth: null }, { endMonth: { gte: localMonth(from) } }] },
      ] },
      select: { name: true, recurring: true, amountCop: true, startMonth: true, endMonth: true },
      orderBy: { amountCop: 'desc' },
    }),
  ])
  const months = []
  for (let date = from; date < to && date <= now; date = nextMonth(date)) {
    const month = localMonth(date)
    const items = expenses.filter(e => e.recurring
      ? e.startMonth <= month && (!e.endMonth || e.endMonth >= month)
      : e.startMonth === month
    ).map(({ name, recurring, amountCop }) => ({ name, recurring, amountCop }))
    const sales = payments.filter(p => localMonth(p.createdAt) === month)
    months.push({
      month, current: month === localMonth(now), items, sales: sales.length,
      ...balance(sum(sales, 'grossCop'), items.length ? sum(items, 'amountCop') : null),
    })
  }
  const coveredMonths = months.filter(m => m.items.length > 0).length
  const recordedCop = sum(months, 'expensesCop')
  const totals = {
    coveredMonths, recordedCop, sales: payments.length,
    ...balance(sum(months, 'grossCop'), coveredMonths && coveredMonths === months.length ? recordedCop : null),
  }
  // El detalle conserva meses calendario. Solo se descuentan gastos del rango
  // elegido si abarca meses enteros ya cerrados y todos tienen gastos registrados.
  const sales = payments.filter(p => during(p.createdAt, start, end))
  const fullMonths = +start === +from && +end === +to && to <= now
  const selected = {
    sales: sales.length, grossUsd: sum(sales, 'grossUsd'), fullMonths,
    ...balance(sum(sales, 'grossCop'), fullMonths ? totals.expensesCop : null),
  }
  return { selected, months, totals, rate }
}

export async function getOverview(prisma, range, tab) {
  if (tab === 'overview') return overview(prisma, range)
  if (tab === 'funnel') return funnel(prisma, range)
  if (tab === 'profit') return profit(prisma, range)
  throw new RangeError('Vista comercial desconocida')
}
