import { PrismaClient } from '@prisma/client'
import { commerceRange } from '../utils/commerceRange.js'
import { getOverview } from '../services/commerceOverview.service.js'
import { getCatalog } from '../services/commerceCatalog.service.js'
import { getAudience } from '../services/commerceAudience.service.js'

const prisma = new PrismaClient()
const reports = new Map([
  ['overview', getOverview], ['funnel', getOverview], ['profit', getOverview],
  ['models', getCatalog], ['demand', getCatalog],
  ['reels', getAudience], ['buyers', getAudience],
])
const pending = new Map()

export async function commerceReport(req, res) {
  res.set('Cache-Control', 'private, no-store')
  const { tab, period = '30' } = req.query
  const report = reports.get(tab)
  const range = commerceRange(period)
  if (!report || !range) return res.status(400).json({ error: 'invalid_report' })
  const key = [tab, period, range.end.toISOString()].join('/')
  try {
    // Compartir únicamente cálculos simultáneos. Recargar siempre lee el último dato.
    if (!pending.has(key)) {
      pending.set(key, Promise.resolve(report(prisma, range, tab)).finally(() => pending.delete(key)))
    }
    const data = await pending.get(key)
    return res.json({ tab, period, range, data })
  } catch (error) {
    console.warn('commerceReport', tab, error?.code || error?.name)
    return res.status(503).json({ error: 'report_unavailable' })
  }
}
