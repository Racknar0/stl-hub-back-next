import { Router } from 'express'
import { createPayPalOrder, capturePayPalOrder, getPayPalStatus } from '../../../controllers/paypal.controller.js';
import { requireAuth } from '../../../middlewares/auth.js';


const router = Router()
router.use(requireAuth)

// Ruta para crear una orden de PayPal
router.post('/order', createPayPalOrder)

// Ruta para capturar una orden de PayPal
router.post('/capture', capturePayPalOrder)
router.post('/status', getPayPalStatus)


export default router
