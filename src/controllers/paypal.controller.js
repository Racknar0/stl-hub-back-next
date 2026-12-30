import paypal from '@paypal/checkout-server-sdk';
import { getPlans } from '../config/plans.js';
import { PrismaClient } from '@prisma/client';
import {
    PAYMENT_USER_TRACKING_SELECT,
    resolvePaymentAttribution,
} from '../utils/paymentAttribution.js';
import {
    appendCopSnapshotToRawResponse,
    buildCopSnapshot,
} from '../utils/paymentCurrency.js';
import { dispatchSaleNotification } from '../utils/saleNotifications.js';
import { sendTikTokEvent } from '../utils/tiktokCapi.js';
import { sendMetaEvent } from '../utils/metaCapi.js';
import {
    addAttemptEvent,
    createPaymentAttempt,
    findOwnedAttempt,
    missingAttemptContext,
} from '../utils/paymentAttempts.js';
import { originalPayPalAttribution, payPalIssue, processPayPalOrder, readPayPalInput } from '../services/paypalOrder.service.js';

const prisma = new PrismaClient();

// Funcion cliente PayPal
function client() {
    const environment =
        process.env.PAYPAL_ENV === 'live'
            ? new paypal.core.LiveEnvironment(
                  process.env.PAYPAL_CLIENT_ID,
                  process.env.PAYPAL_CLIENT_SECRET
              )
            : new paypal.core.SandboxEnvironment(
                  process.env.PAYPAL_CLIENT_ID,
                  process.env.PAYPAL_CLIENT_SECRET
              );
    return new paypal.core.PayPalHttpClient(environment);
}

// Los datos del comprador proceden de la sesión. Los reintentos usan otra
// orden y no pueden sobrescribir la referencia del intento anterior.
async function createPayPalOrder(req, res) {
    const userId = Number(req.user?.id);
    const planId = req.body?.planId;
    if (!Number.isInteger(userId) || userId <= 0 || typeof planId !== 'string'
        || !/^(1m|3m|6m|12m)$/.test(planId)) {
        return res.status(400).json({ error: 'Datos de compra no válidos.' });
    }
    let attempt;
    try {
        const selectedPlan = (await getPlans())[planId];
        if (!selectedPlan) return res.status(404).json({ error: 'Plan no encontrado.' });

        attempt = await findOwnedAttempt(prisma, { attemptId: req.body?.attemptId, userId, provider: 'PAYPAL' });
        if (!attempt || attempt.userId !== userId || attempt.planId !== planId || attempt.externalCheckoutId
            || !['STARTED', 'REDIRECTED'].includes(attempt.status)) {
            const user = await prisma.user.findUnique({ where: { id: userId }, select: PAYMENT_USER_TRACKING_SELECT });
            if (!user) return res.status(404).json({ error: 'Usuario no encontrado.' });
            const attribution = await resolvePaymentAttribution({ prismaLike: prisma, req, user });
            attempt = await createPaymentAttempt(prisma, { req, userId, provider: 'PAYPAL', planId, attribution });
        }
        // Las cuentas administrativas están excluidas del seguimiento de compras.
        if (!attempt && Number(req.user.roleId) !== 2) {
            return res.status(503).json({ error: 'No se pudo preparar el pago.' });
        }
        const request = new paypal.orders.OrdersCreateRequest();
        request.prefer('return=representation');
        if (attempt) request.headers['PayPal-Request-Id'] = 'stl-order-' + attempt.id;
        request.requestBody({
            intent: 'CAPTURE',
            purchase_units: [{
                amount: { currency_code: selectedPlan.currency, value: selectedPlan.price },
                description: selectedPlan.name_es,
                custom_id: 'user-' + userId + '_plan-' + planId,
            }],
        });

        const { result } = await client().execute(request);
        if (attempt) {
            const bound = await prisma.paymentAttempt.updateMany({
                where: { id: attempt.id, userId, externalCheckoutId: null, paymentId: null,
                    status: { in: ['STARTED', 'REDIRECTED'] } },
                data: {
                    status: 'CHECKOUT_CREATED', ...missingAttemptContext(attempt, req),
                    externalCheckoutId: result.id, amount: Number(selectedPlan.price),
                    currency: selectedPlan.currency, checkoutCreatedAt: new Date(),
                },
            });
            if (!bound.count) return res.status(409).json({ error: 'Este intento ya se utilizó.' });
            await addAttemptEvent(prisma, attempt.id, {
                type: 'checkout_created', source: 'server', status: 'CHECKOUT_CREATED', detail: result.id,
            });
        }
        return res.json({ id: result.id, attemptId: attempt?.id || null });
    } catch (error) {
        const issue = payPalIssue(error);
        await addAttemptEvent(prisma, attempt?.id, {
            type: 'checkout_create_failed', source: 'server', status: 'ERROR', detail: issue,
        });
        if (attempt?.id) {
            // Un fallo tardío al crear la orden no puede degradar una captura ya iniciada.
            await prisma.paymentAttempt.updateMany({
                where: { id: attempt.id, userId, externalCheckoutId: null, status: { in: ['STARTED', 'REDIRECTED'] } },
                data: { status: 'ERROR', lastError: issue },
            }).catch(() => {});
        }
        return res.status(503).json({ error: 'No se pudo crear la orden de pago en PayPal.' });
    }
}

async function preparePayment(ctx, capture) {
    const { req, userId, amount, currency, paidAt } = ctx;
    const user = await prisma.user.findUnique({ where: { id: userId }, select: PAYMENT_USER_TRACKING_SELECT });
    if (!user) throw new Error('missing_user');
    ctx.user = user;
    const [attribution, snapshot] = await Promise.all([
        ctx.reconciling ? originalPayPalAttribution(ctx.attempt) : resolvePaymentAttribution({ prismaLike: prisma, req, user }),
        buildCopSnapshot({ amount, currency, paidAt }),
    ]);
    // Solo la información contable de la respuesta. Sin datos de tarjeta, dirección o pagador.
    const raw = {
        id: ctx.orderID, status: 'COMPLETED', live_mode: process.env.PAYPAL_ENV === 'live',
        purchase_units: [{ payments: { captures: [{
            id: capture.id, status: 'COMPLETED', create_time: paidAt.toISOString(),
            amount: { currency_code: currency, value: amount.toFixed(2) },
        }] } }],
    };
    return {
        marketingCampaignId: attribution.marketingCampaignId, ...attribution.trackingForDb,
        rawResponse: appendCopSnapshotToRawResponse(raw, snapshot),
    };
}

function afterPayment({ req, orderID, user, userId, plan, amount, currency }) {
    if (process.env.PAYPAL_ENV !== 'live') return;
    const event = {
        eventName: 'CompletePayment', eventId: orderID, userEmail: user.email,
        userIp: req.ip, userAgent: req.headers['user-agent'], value: amount, currency,
    };
    // El recibo y la activación ya se confirmaron. El correo no debe retrasar la respuesta.
    void Promise.allSettled([
        dispatchSaleNotification({
            prismaLike: prisma, provider: 'PAYPAL', orderId: orderID, userId, buyerEmail: user.email,
            planName: plan.name_es, planNameEn: plan.name_en, amount, currency, userLanguage: user.language,
        }),
        sendTikTokEvent(event),
        sendMetaEvent(event),
    ]).then(results => {
        if (results.some(r => r.status === 'rejected')) console.warn('[PAYPAL] Fallo al notificar una venta.');
    });
}

const dependencies = {
    db: prisma, getPlans, preparePayment, afterPayment,
    async getOrder(orderID) {
        return (await client().execute(new paypal.orders.OrdersGetRequest(orderID))).result;
    },
    async captureOrder(orderID) {
        const request = new paypal.orders.OrdersCaptureRequest(orderID);
        request.payPalRequestId('stl-capture-' + orderID);
        request.prefer('return=representation');
        request.requestBody({});
        return (await client().execute(request)).result;
    },
    async onActivationError(ctx) {
        try {
            await prisma.notification.create({
                data: {
                    title: 'PayPal · Activación pendiente',
                    body: 'PayPal confirmó el cobro. Verificar la activación de la orden ' + ctx.orderID + '.',
                    type: 'BILLING', typeStatus: 'ERROR', status: 'UNREAD',
                },
            });
        } catch { console.error('[PAYPAL] No se pudo guardar la alerta de activación.'); }
    },
};

export function payPalHandler(deps, capture) {
    return async (req, res) => {
        res.set('Cache-Control', 'private, no-store');
        const input = readPayPalInput(req);
        if (!input) return res.status(400).json({ error: 'invalid_order', canRetry: false });
        try {
            const state = await processPayPalOrder(deps, req, input, capture);
            if (!state) return res.status(404).json({ error: 'order_not_found', canRetry: false });
            if (state.success && process.env.PAYPAL_ENV !== 'live') state.sandbox = true;
            return res.json(state);
        } catch {
            return res.status(503).json({ status: 'PENDING', success: false, canRetry: false });
        }
    };
}

const capturePayPalOrder = payPalHandler(dependencies, true);
const getPayPalStatus = payPalHandler(dependencies, false);

export { createPayPalOrder, capturePayPalOrder, getPayPalStatus };
