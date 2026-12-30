import { addAttemptEvent } from '../utils/paymentAttempts.js'
import { uniqueReceipts } from '../utils/commerceReceipts.js'
import { toCopAmountFromPayment } from '../utils/paymentCurrency.js'

const DAY = 86400000
const QA_ASSET = 2147483647
const LINK = 'paypal_recovery_linked'
const CONFIRMED = 'paypal_recovery_confirmed'
const RETRY_REASONS = ['cancelled', 'error', 'declined']
const VIEW_REASONS = [...RETRY_REASONS, 'pending', 'review']
const RETRY_STATES = ['CANCELLED', 'ERROR', 'REJECTED']
const UNPAID = [...RETRY_STATES, 'STARTED', 'CHECKOUT_CREATED', 'REDIRECTED', 'RETURNED']
const history = { source: 'server', type: { in: [LINK, CONFIRMED] } }
const attemptFields = {
  id: true, userId: true, planId: true, provider: true, status: true, createdAt: true, paidAt: true,
  paymentId: true, externalCheckoutId: true, intentAssetId: true, originAssetId: true,
}

export function validRecoverySignal(provider, type, detail) {
  if (provider !== 'PAYPAL') return false
  if (type === 'paypal_recovery_view') return VIEW_REASONS.includes(detail)
  return type === 'paypal_recovery_check' && (detail == null || VIEW_REASONS.includes(detail))
}

const fromTest = attempt => [attempt.originAssetId, attempt.intentAssetId].includes(QA_ASSET)

function canLink(previous, next) {
  if (!previous || previous.provider !== 'PAYPAL' || !previous.userId || previous.userId !== next.userId ||
      previous.id >= next.id || previous.planId !== next.planId || fromTest(previous) || fromTest(next) ||
      !UNPAID.includes(previous.status) || previous.paymentId || previous.paidAt) return false
  if (previous.intentAssetId && next.intentAssetId && previous.intentAssetId !== next.intentAssetId) return false
  const elapsed = next.createdAt - previous.createdAt
  return elapsed >= 0 && elapsed <= DAY
}

// La señal del cliente expresa una acción de recuperación. Solo el servidor
// puede unir dos intentos, nunca por coincidencia de fecha, plan o visitante.
export async function linkPayPalRecovery(db, next, rawId) {
  if (typeof rawId !== 'number' && !(typeof rawId === 'string' && /^[1-9]\d{0,9}$/.test(rawId))) return
  const id = Number(rawId)
  if (!Number.isInteger(id) || id <= 0 || id >= next.id) return
  try {
    const previous = await db.paymentAttempt.findUnique({
      where: { id },
      select: {
        ...attemptFields,
        events: {
          where: { source: 'client', type: 'paypal_recovery_view' },
          orderBy: { id: 'desc' }, take: 1, select: { detail: true },
        },
      },
    })
    if (!canLink(previous, next)) return
    const viewed = previous.events[0]?.detail
    if (viewed ? !RETRY_REASONS.includes(viewed) : !RETRY_STATES.includes(previous.status)) return
    return await addAttemptEvent(db, next.id, {
      type: LINK, source: 'server', detail: next.provider === 'PAYPAL' ? 'retry' : 'switch',
      data: { recoveryFromAttemptId: previous.id },
    })
  } catch { /* Una falla del seguimiento no debe impedir pagar ni perder el nuevo intento. */ }
}

function isTestPayment(row) {
  const raw = row.rawResponse
  if (raw?.live_mode === false) return true
  const capture = raw?.purchase_units?.[0]?.payments?.captures?.[0]
  return [raw, capture].some(data => Array.isArray(data?.links) &&
    data.links.some(link => /\.sandbox\.paypal\.com\//i.test(link?.href)))
}

const orderKey = (provider, order) => provider + ':' + order
const orderFor = attempt => attempt.provider === 'PAYPAL' ? attempt.externalCheckoutId : attempt.externalPaymentId
const round = value => Math.round((value + Number.EPSILON) * 100) / 100

// La fecha es la del cobro. Un pago de Mercado Pago pudo nacer pendiente en otra fecha.
export async function paypalRecoveryReport(db, { start, end }) {
  const totals = { recoveredSales: 0, retriedSales: 0, switchedSales: 0, grossUsd: 0, grossCop: 0, verifiedOrders: 0 }
  const attempts = await db.paymentAttempt.findMany({
    where: {
      status: 'APPROVED', provider: { in: ['PAYPAL', 'MERCADOPAGO'] }, paymentId: { not: null },
      paidAt: { gte: start, lt: end }, events: { some: history },
    },
    select: {
      ...attemptFields, externalPaymentId: true,
      events: { where: history, select: { type: true, data: true, status: true } },
    },
  })
  const byOrder = new Map()
  const sourceIds = new Set()
  const orders = new Set()
  for (const attempt of attempts) {
    const order = orderFor(attempt)
    if (!order) continue
    orders.add(order)
    const key = orderKey(attempt.provider, order)
    // Dos intentos atribuidos a la misma orden hacen ambigua la recuperación.
    byOrder.set(key, byOrder.has(key) ? null : attempt)
    for (const event of attempt.events) {
      const id = event.data?.recoveryFromAttemptId
      if (event.type === LINK && Number.isSafeInteger(id) && id > 0) sourceIds.add(id)
    }
  }
  if (!orders.size) return totals
  // Verificar todas las copias de cada orden, incluidas las registradas fuera del intervalo.
  const [payments, sources] = await Promise.all([
    db.payment.findMany({
      where: { externalOrderId: { in: [...orders] } },
      select: {
        id: true, provider: true, userId: true, user: { select: { roleId: true } }, externalOrderId: true,
        status: true, amount: true, currency: true, rawResponse: true, planType: true, createdAt: true,
      },
    }),
    sourceIds.size ? db.paymentAttempt.findMany({ where: { id: { in: [...sourceIds] } }, select: attemptFields }) : [],
  ])
  const previous = new Map(sources.map(row => [row.id, row]))
  const rate = toCopAmountFromPayment({ amount: 1, currency: 'USD' })
  const valid = []
  const amounts = new Map()
  for (const row of payments) {
    const key = orderKey(row.provider, row.externalOrderId)
    const attempt = byOrder.get(key)
    if (!attempt) continue
    const amountKey = row.currency + ':' + row.amount
    if ((amounts.has(key) && amounts.get(key) !== amountKey) ||
        row.userId !== attempt.userId || row.planType !== attempt.planId || row.status !== 'COMPLETED' ||
        !row.user || row.user.roleId === 2 || !Number.isFinite(row.amount) || row.amount <= 0 ||
        !['USD', 'COP'].includes(row.currency) || fromTest(attempt) || isTestPayment(row)) {
      byOrder.delete(key)
      continue
    }
    amounts.set(key, amountKey)
    valid.push(row)
  }
  for (const row of uniqueReceipts(valid)) {
    const attempt = byOrder.get(orderKey(row.provider, row.externalOrderId))
    if (!attempt || row.ambiguousUser || !row.paymentIds.includes(attempt.paymentId)) continue
    const links = attempt.events.filter(event => event.type === LINK)
    // Consultar un pago que ya estaba registrado no es una venta recuperada.
    // Un reintento posteriormente conciliado se cuenta una única vez, como reintento.
    if (!links.length) {
      if (attempt.provider === 'PAYPAL' && attempt.events.some(event =>
        event.type === CONFIRMED && event.status === 'APPROVED' && event.data?.paymentId === attempt.paymentId)) {
        totals.verifiedOrders++
      }
      continue
    }
    const source = previous.get(links[0].data?.recoveryFromAttemptId)
    if (links.length !== 1 || !canLink(source, attempt)) continue
    if (row.provider === 'PAYPAL' && source.externalCheckoutId === row.externalOrderId) continue
    const cop = toCopAmountFromPayment(row)
    totals.recoveredSales++
    if (row.provider === 'PAYPAL') totals.retriedSales++
    else totals.switchedSales++
    totals.grossCop += cop
    totals.grossUsd += row.currency === 'USD' ? row.amount : cop / rate
  }
  return { ...totals, grossCop: round(totals.grossCop), grossUsd: round(totals.grossUsd) }
}
