// Solo eventos observables en el navegador. Los importes facturados y las compras
// se consultan en Payment, nunca a partir de un evento enviado por el cliente.
const MODEL_EVENTS = new Set([
  'model_impression', 'model_view', 'model_active_time', 'gallery_interaction',
  'related_model_click', 'search_result_click', 'model_click', 'download_click', 'download_opened',
  'login_required', 'premium_blocked', 'premium_offer_view', 'premium_offer_click', 'download_error',
  'guest_registration_view',
])
const FUNNEL_EVENTS = new Set([
  'pricing_view', 'plan_selected', 'registration_started', 'registration_completed', 'login_completed', 'checkout_started',
])
const SURFACES = new Set([
  'home', 'search', 'related', 'catalog', 'modal', 'detail', 'freebies', 'free_models',
  'register', 'login', 'pricing', 'chat', 'upgrade',
])
const REASONS = new Set([
  'slide', 'fullscreen', 'premium', 'free', 'no_sub', 'expired', 'limit_free', 'limit_premium',
  'missing_link', 'request_failed', 'window_blocked', 'login', 'detail', 'modal',
  'suggestion', 'prev', 'next', 'category', 'tag', 'email', 'google', 'paypal', 'mercadopago',
])
const PLANS = new Set(['1m', '3m', '6m', '12m'])
// El formulario universal tiene su propio motivo, fuera de los grupos A/B históricos.
const GUEST_VIEW_REASONS = new Set(['guest_a_v1', 'guest_b_v1', 'guest_inline_v2'])
const opaqueId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{8,64}$/.test(value) ? value : null
const positiveInt = (value, max = 2147483647) => Number.isInteger(value) && value > 0 && value <= max ? value : null

function eventTime(value, now) {
  const time = typeof value === 'string' && value.length <= 32 ? Date.parse(value) : NaN
  return new Date(time >= now - 86400000 && time <= now + 60000 ? time : now)
}

function eventContext(event, context, key) {
  // Una clave nula explícita en el evento anterior no puede heredar el modelo
  // motivador de otro evento más reciente que viaje en el mismo lote.
  return Object.hasOwn(event, key) ? event[key] : context[key]
}

export function buildCommerceRows(events, context, { domain, userId, now }) {
  const rows = new Map()
  for (const item of events) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const eventId = opaqueId(item.eventId)
    const eventName = item.eventName
    if (!eventId || rows.has(eventId)) continue
    const assetId = positiveInt(item.assetId)
    if (MODEL_EVENTS.has(eventName) ? !assetId : !FUNNEL_EVENTS.has(eventName)) continue
    const anonId = opaqueId(eventContext(item, context, 'anonId'))
    const sessionId = opaqueId(eventContext(item, context, 'sessionId'))
    if (!anonId || !sessionId) continue
    const journeyId = opaqueId(eventContext(item, context, 'journeyId'))
    const guestView = eventName === 'guest_registration_view'
    if (guestView && (userId || !journeyId || item.surface !== 'detail' || !GUEST_VIEW_REASONS.has(item.reason))) continue
    const durationMs = eventName === 'model_active_time' ? positiveInt(item.durationMs, 86400000) : null
    if (eventName === 'model_active_time' && !durationMs) continue
    const planId = PLANS.has(item.planId) ? item.planId : null
    const isPrice = (eventName === 'plan_selected' || eventName === 'checkout_started') && planId
      && ['COP', 'USD'].includes(item.currency) && Number.isFinite(item.amount)
      && item.amount > 0 && item.amount <= 100000000
    rows.set(eventId, {
      eventId, eventName, domain, userId, anonId, sessionId, assetId,
      journeyId,
      originAssetId: positiveInt(eventContext(item, context, 'originAssetId')),
      intentAssetId: positiveInt(eventContext(item, context, 'intentAssetId')),
      reelId: positiveInt(eventContext(item, context, 'reelId')),
      surface: SURFACES.has(item.surface) ? item.surface : null,
      reason: guestView || REASONS.has(item.reason) ? item.reason : null,
      position: positiveInt(item.position, 1000000),
      durationMs, planId,
      amount: isPrice ? Math.round(item.amount * 100) / 100 : null,
      currency: isPrice ? item.currency : null,
      occurredAt: eventTime(item.occurredAt, now),
    })
  }
  return [...rows.values()]
}

// Purgas pequeñas e indexadas, independientes del tiempo de respuesta de la web.
export async function purgeCommerceEvents(prisma, now) {
  const cutoff = new Date(now - 120 * 86400000)
  const expired = await prisma.commerceEvent.findMany({
    where: { createdAt: { lt: cutoff } }, select: { id: true },
    orderBy: { createdAt: 'asc' }, take: 2000,
  })
  if (expired.length) {
    await prisma.commerceEvent.deleteMany({ where: { id: { in: expired.map(row => row.id) } } })
  }
}
