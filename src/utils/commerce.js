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
    intentAssetId: positiveId(body.intentAssetId),
    reelId: positiveId(body.reelId) || positiveId(reel?.[1]),
  }
}
