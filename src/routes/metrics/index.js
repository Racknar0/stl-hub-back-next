import express from 'express'
import { getUploadsMetrics, getConnectionsToday, getVpsMemoryMetrics } from '../../controllers/metrics.controller.js'
import { getUsersCount } from '../../controllers/metrics.controller.js'
import { getDownloadMetrics, getDownloadsTimeseries } from '../../controllers/metrics.controller.js'
import { getRegistrationMetrics, getRegistrationTimeseries } from '../../controllers/metrics.controller.js'
import { getTopDownloads } from '../../controllers/metrics.controller.js'
import { getTaxonomyCounts } from '../../controllers/metrics.controller.js'
import { getRecentDownloads } from '../../controllers/metrics.controller.js'
import { recordSearchEvent, recordSearchClick, getSearchInsights, getRecentSearches, getTopSearchQueries, getSiteVisitsMetrics, getSiteVisitsTimeseries, getTopPages, recordPlanClick, getPlanClickTimeseries } from '../../controllers/metrics.controller.js'
import { recordCampaignVisit, recordCommerceEvents } from '../../controllers/metrics.controller.js'
import { getSalesMetrics, getTrafficSources } from '../../controllers/metrics.controller.js'
import { requireAuth, requireAdmin } from '../../middlewares/auth.js'
import { getFreebieRollTimeseries } from '../../controllers/freebieMetrics.controller.js'
import { getShortLinkClicksTimeseries } from '../../controllers/shortLinkMetrics.controller.js'
import { expenses } from '../../controllers/expenses.controller.js'
import { commerceReport } from '../../controllers/commerceReports.controller.js'

const router = express.Router()

// Tracking de buscador (público)
router.post('/search', recordSearchEvent)
router.post('/search/:id/click', recordSearchClick)
router.get('/top-search-queries', getTopSearchQueries)
router.post('/campaign-visit', recordCampaignVisit)
router.post('/commerce', recordCommerceEvents)
router.post('/plan-click', recordPlanClick)

// El resto de endpoints de métricas son administrativos
router.use(requireAuth, requireAdmin)
router.get('/commerce', commerceReport)

router.get('/uploads', getUploadsMetrics)
router.get('/vps-memory', getVpsMemoryMetrics)
router.get('/connections-today', getConnectionsToday)
router.get('/users', getUsersCount)
router.get('/downloads', getDownloadMetrics)
router.get('/downloads/timeseries', getDownloadsTimeseries)
router.get('/registrations', getRegistrationMetrics)
router.get('/registrations/timeseries', getRegistrationTimeseries)
router.get('/top-downloads', getTopDownloads)
router.get('/recent-downloads', getRecentDownloads)
router.get('/taxonomy-counts', getTaxonomyCounts)
router.get('/sales', getSalesMetrics)
// Gastos que se comparan con las ventas de cada mes
router.get('/expenses', expenses.list)
router.post('/expenses', expenses.create)
router.put('/expenses/:id', expenses.update)
router.delete('/expenses/:id', expenses.remove)
router.get('/site-visits', getSiteVisitsMetrics)
router.get('/site-visits/timeseries', getSiteVisitsTimeseries)
router.get('/site-visits/top-pages', getTopPages)
router.get('/site-visits/sources', getTrafficSources)
router.get('/search-insights', getSearchInsights)
router.get('/recent-searches', getRecentSearches)
router.get('/plan-clicks/timeseries', getPlanClickTimeseries)
router.get('/freebie-rolls/timeseries', getFreebieRollTimeseries)
// Clics en los enlaces cortos (stlgratis.com/v/…) por día
router.get('/short-links/timeseries', getShortLinkClicksTimeseries)

export default router
