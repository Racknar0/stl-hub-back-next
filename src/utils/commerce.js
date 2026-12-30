const label = v => typeof v === 'string' && /^[a-zA-Z0-9_-]{8,64}$/.test(v) ? v : null
const positiveId = v => {
  if (typeof v !== 'number' && !(typeof v === 'string' && /^\d{1,10}$/.test(v))) return null
  return Number.isInteger(+v) && +v > 0 && +v <= 2147483647 ? +v : null
}

function readCookie(req, key) {
  try {
    const value = req.cookies?.[key] ?? req.headers?.cookie?.split(/;\s*/).find(pair => pair.startsWith(key + '='))?.slice(key.length + 1)
    return value ? decodeURIComponent(value) : null
  } catch { return null }
}

// Datos de atribución, jamás identidad autenticada, autorización ni importe cobrado.
export function getCommerceContext(req = {}) {
  if (req.headers?.dnt === '1' || req.headers?.['sec-gpc'] === '1') return {}
  const body = req.body || {}
  const campaign = body.tracking?.utm_campaign ?? body.utmCampaign
  const reel = typeof campaign === 'string' && /^reel[-_](\d+)$/i.exec(campaign)
  return {
    anonId: label(body.anonId) || label(readCookie(req, 'mkt_anon_id')),
    sessionId: label(body.sessionId) || label(readCookie(req, 'mkt_session_id')),
    journeyId: label(body.journeyId),
    originAssetId: positiveId(body.originAssetId),
    intentAssetId: Object.hasOwn(body, 'intentAssetSlug') ? null : positiveId(body.intentAssetId),
    reelId: positiveId(body.reelId) || positiveId(reel?.[1]),
  }
}

// En altas y pagos prevalece la ficha explícita del flujo. Una compra genérica
// envía slug nulo para descartar cualquier bloqueo anterior de la pestaña.
export async function getConversionContext(prisma, req = {}) {
  const context = getCommerceContext(req)
  const slug = req.body?.intentAssetSlug
  if (!context.journeyId || !context.sessionId || typeof slug !== 'string' ||
      !/^[\p{L}\p{N}_-]{1,191}$/u.test(slug)) return context
  let timer
  try {
    const asset = await Promise.race([
      prisma.asset.findUnique({ where: { slug }, select: { id: true, slug: true, status: true } }),
      new Promise(resolve => { timer = setTimeout(resolve, 350) }),
    ])
    if (asset?.slug === slug && asset.status === 'PUBLISHED' && asset.id < 2147483647) {
      context.intentAssetId = positiveId(asset.id)
    }
  } catch { /* La atribución es opcional y nunca debe impedir un alta o un pago. */ }
  finally { clearTimeout(timer) }
  return context
}
