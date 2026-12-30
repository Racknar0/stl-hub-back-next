import { PrismaClient } from '@prisma/client'
import { commerceRange, commerceQueryRange } from '../utils/commerceRange.js'
import { getOverview } from '../services/commerceOverview.service.js'
import { getCatalog } from '../services/commerceCatalog.service.js'
import { getAudience } from '../services/commerceAudience.service.js'
import { guestRegistrationExperiment } from '../services/guestRegistrationExperiment.service.js'
import { paypalRecoveryReport } from '../services/paypalRecovery.service.js'

const defaultReports = new Map([
  ['overview', getOverview], ['funnel', getOverview], ['profit', getOverview],
  ['models', getCatalog], ['demand', getCatalog],
  ['reels', getAudience], ['buyers', getAudience],
  ['guest-registration', guestRegistrationExperiment],
  ['paypal-recovery', paypalRecoveryReport],
])

export function createCommerceReport(prisma, { reports = defaultReports, clock = () => new Date() } = {}) {
  const pending = new Map()
  return async (req, res) => {
    res.set('Cache-Control', 'private, no-store')
    const { tab, period = '30', from, to } = req.query
    const report = reports.get(tab)
    const range = commerceRange(period, clock(), { from, to })
    if (!report || !range) return res.status(400).json({ error: 'invalid_report' })
    const key = [tab, period, +range.start, +range.end].join('/')
    try {
      // Compartir solo cálculos simultáneos para las mismas fechas y su hora real de corte.
      if (!pending.has(key)) {
        pending.set(key, Promise.resolve(report(prisma, commerceQueryRange(range), tab))
          .then(data => ({ tab, period, range, data }))
          .finally(() => pending.delete(key)))
      }
      return res.json(await pending.get(key))
    } catch (error) {
      console.warn('commerceReport', tab, error?.code || error?.name)
      return res.status(503).json({ error: 'report_unavailable' })
    }
  }
}

export const commerceReport = createCommerceReport(new PrismaClient())
