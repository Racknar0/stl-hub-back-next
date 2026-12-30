import express from 'express';
import { requireAuth, requireAdmin } from '../../middlewares/auth.js';
import { PrismaClient } from '@prisma/client';
import { createPublicPlansHandler } from '../../controllers/publicPlans.controller.js';
import { plansCache } from '../../utils/memoryCache.js';

const router = express.Router();
const prisma = new PrismaClient();

// Get all system settings
router.get('/', requireAuth, requireAdmin, async (req, res) => {
  try {
    const settings = await prisma.systemSetting.findMany();
    res.json(settings);
  } catch (error) {
    console.error('Error fetching settings:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// Upsert a system setting
router.put('/:key', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { key } = req.params;
    const { value, description } = req.body;

    if (value === undefined) {
      return res.status(400).json({ error: 'Value is required' });
    }

    const setting = await prisma.systemSetting.upsert({
      where: { key },
      update: { 
        value: String(value),
        ...(description !== undefined && { description: String(description) })
      },
      create: { 
        key, 
        value: String(value),
        description: description ? String(description) : null
      },
    });

    // Precios nuevos: la lista pública de planes se recalcula al momento (si no, tardaba hasta 10 min)
    if (key === 'PLAN_PRICES') plansCache.invalidate('publicPlans');

    res.json(setting);
  } catch (error) {
    console.error('Error updating setting:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});


// País del visitante según Cloudflare (cabecera CF-IPCountry), para ordenar los métodos de pago
// (MercadoPago primero en Colombia, PayPal primero en el resto). Público y sin datos personales.
router.get('/public/geo', (req, res) => {
  const country = String(req.headers['cf-ipcountry'] || '').trim().toUpperCase();
  res.set('Cache-Control', 'no-store');
  res.json({ country: /^[A-Z]{2}$/.test(country) ? country : null });
});

router.get('/public/plans', createPublicPlansHandler(prisma, plansCache));

export default router;
