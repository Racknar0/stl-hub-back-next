import jwt from 'jsonwebtoken'
import { buildCommerceRows, purgeCommerceEvents } from '../services/commerceMetrics.service.js'
import { isAutomatedAnalyticsAgent } from '../utils/analyticsUserAgent.js'

const BOT = /bot|crawler|spider|curl|wget|slurp|facebookexternalhit|whatsapp|headless|python|axios|go-http|httpx|aiohttp|scrapy|node-fetch|undici/i

function viewer(req) {
  const header = req.headers.authorization
  if (!header?.startsWith('Bearer ') || !process.env.JWT_SECRET) return null
  try {
    return jwt.verify(header.slice(7), process.env.JWT_SECRET)
  } catch {
    return null
  }
}

function getDomain(headers, isAllowedTrackingHost) {
  try {
    const url = new URL(headers.origin || headers.referer)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
    return url.hostname.length <= 80 && isAllowedTrackingHost(url.hostname) ? url.hostname : null
  } catch {
    return null
  }
}

export function createCommerceHandler(prisma, { getCommerceContext, isAllowedTrackingHost, ipKey, clock = Date.now }) {
  const volume = new Map()
  let minute = -1
  let lastPurge = -Infinity

  return async (req, res) => {
    try {
      const events = req.body?.events
      if (!Array.isArray(events) || !events.length) return res.status(400).json({ ok: false })
      if (events.length > 40 || Number(req.headers['content-length']) > 65536) return res.status(413).json({ ok: false })
      const skip = () => res.status(200).json({ ok: true, inserted: 0, ignored: events.length })
      if (req.headers['sec-gpc'] === '1' || req.headers.dnt === '1') return skip()
      const domain = getDomain(req.headers, isAllowedTrackingHost)
      const userAgent = req.headers['user-agent']
      if (!domain || !userAgent || BOT.test(userAgent) || isAutomatedAnalyticsAgent(userAgent)) return skip()

      const now = clock()
      const bucket = Math.floor(now / 60000)
      if (minute !== bucket) {
        volume.clear()
        minute = bucket
      }
      const key = ipKey(req)
      const used = volume.get(key) || { requests: 0, events: 0 }
      if (used.requests >= 120 || used.events + events.length > 600 || (!used.requests && volume.size >= 20000)) {
        return res.status(429).json({ ok: false })
      }
      volume.set(key, { requests: used.requests + 1, events: used.events + events.length })

      const user = viewer(req)
      if (Number(user?.roleId) === 2) return skip()
      const id = Number(user?.id)
      const userId = Number.isInteger(id) && id > 0 && id <= 2147483647 ? id : null
      const data = buildCommerceRows(events, getCommerceContext(req), { domain, userId, now })
      if (!data.length) return skip()
      const { count } = await prisma.commerceEvent.createMany({ data, skipDuplicates: true })
      if (now - lastPurge >= 15 * 60000) {
        lastPurge = now
        void purgeCommerceEvents(prisma, now).catch(err => console.warn('commerce purge', err?.code || 'failed'))
      }
      return res.status(200).json({ ok: true, inserted: count, ignored: events.length - count })
    } catch (err) {
      console.warn('commerce write', err?.code || 'failed')
      return res.status(503).json({ ok: false })
    }
  }
}
