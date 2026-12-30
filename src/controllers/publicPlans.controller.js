const planDefs = [
  { id: '1m', days: 30, tag: null, highlight: false },
  { id: '3m', days: 90, tag: null, highlight: false },
  { id: '6m', days: 180, tag: 'recommended', highlight: true },
  { id: '12m', days: 365, tag: 'bestValue', highlight: false },
];

// getPlans() admite precios de respaldo para las pasarelas. La lista pública
// necesita los cuatro valores configurados antes de poder guardarse en caché.
function publicPlans(value) {
  const prices = JSON.parse(value);
  if (!prices || typeof prices !== 'object' || Array.isArray(prices)) throw new Error('Invalid PLAN_PRICES');

  const baseMonthly = Number(prices['1m']);
  return planDefs.map(({ id, days, tag, highlight }) => {
    const raw = prices[id];
    if (!['number', 'string'].includes(typeof raw) || !/^\d+(?:\.\d{1,2})?$/.test(raw)) {
      throw new Error('Invalid plan price');
    }
    const total = Number(raw);
    const months = days / 30;
    const monthly = Number((total / months).toFixed(2));
    if (!Number.isSafeInteger(Math.round(total * 100)) || monthly <= 0) throw new Error('Invalid plan amount');
    const saved = Number((baseMonthly * months - total).toFixed(2));
    return {
      id,
      name: String(days),
      monthly,
      total,
      save: saved > 0 ? { amount: `$${Math.round(saved)}` } : null,
      tag,
      highlight,
    };
  });
}

export function createPublicPlansHandler(database, cache) {
  return async (_req, res) => {
    try {
      const data = await cache.getOrSet('publicPlans', async () => {
        const setting = await database.systemSetting.findUnique({
          where: { key: 'PLAN_PRICES' },
          select: { value: true },
        });
        const plans = publicPlans(setting?.value);
        const totalAssets = await database.asset.count();
        return { success: true, plans, totalAssets };
      });
      return res.json(data);
    } catch (error) {
      console.warn('[PLANS] Lista pública no disponible', error?.code || error?.name);
      res.set('Cache-Control', 'no-store');
      return res.status(503).json({ success: false, error: 'plans_unavailable' });
    }
  };
}
