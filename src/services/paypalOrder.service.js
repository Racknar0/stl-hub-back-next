import { addAttemptEvent, missingAttemptContext } from '../utils/paymentAttempts.js';

const LOCKED = ['APPROVED', 'REFUNDED', 'DISPUTED', 'CHARGED_BACK'];
const RETRYABLE = ['REJECTED', 'CANCELLED', 'NOT_APPROVED'];
const CLOSED = 'closed_without_capture';
const DECLINED = new Set([
    'INSTRUMENT_DECLINED', 'PAYER_CANNOT_PAY', 'TRANSACTION_REFUSED', 'CARD_EXPIRED',
    'PAYEE_BLOCKED_TRANSACTION', 'MAX_NUMBER_OF_PAYMENT_ATTEMPTS_EXCEEDED',
]);
const matchesId = value => typeof value === 'string' && /^[A-Z0-9]{8,32}$/.test(value);
const positiveId = value => ['string', 'number'].includes(typeof value)
    && /^[1-9]\d{0,9}$/.test(String(value)) && Number(value) <= 2147483647;

export function readPayPalInput(req) {
    const { orderID, attemptId, captureRequested } = req.body || {};
    if (!matchesId(orderID) || !positiveId(req.user?.id)
        || (attemptId != null && !positiveId(attemptId))
        || (captureRequested != null && typeof captureRequested !== 'boolean')) return null;
    return { orderID, userId: Number(req.user.id), attemptId: Number(attemptId) || null,
        admin: Number(req.user.roleId) === 2, captureRequested: captureRequested === true };
}

// Evitar guardar o exponer los datos personales enviados por el proveedor.
export function payPalIssue(error) {
    try {
        const issue = JSON.parse(error.message)?.details?.[0]?.issue;
        if (typeof issue === 'string' && /^[A-Z_]{1,100}$/.test(issue)) return issue;
    } catch { /* Error de red o respuesta incompleta. */ }
    return 'PROVIDER_ERROR';
}

function result(ctx, status, extra) {
    return {
        orderID: ctx.orderID, attemptId: ctx.attempt?.id || null, planId: ctx.planId,
        amount: ctx.amount, currency: ctx.currency, status, success: status === 'COMPLETED',
        canRetry: RETRYABLE.includes(status), ...extra,
    };
}

function success(ctx, alreadyProcessed) {
    return result(ctx, 'COMPLETED', {
        alreadyProcessed, activated: true, capture: { id: ctx.orderID, status: 'COMPLETED' },
    });
}

function sameAmount(money, ctx) {
    return typeof money?.value === 'string' && money.currency_code === ctx.currency && /^\d+(\.\d{1,2})?$/.test(money.value)
        && Number(money.value) === ctx.amount && ctx.amount > 0;
}

function existingPayment(db, orderID) {
    return db.payment.findFirst({
        where: { provider: 'PAYPAL', externalOrderId: orderID },
        select: { id: true, userId: true, planType: true, amount: true, currency: true, status: true },
    });
}

// La visita posterior en la que se consulta la orden puede venir de otra campaña.
export function originalPayPalAttribution(attempt) {
    const { marketingCampaignId, utmSource, utmMedium, utmCampaign } = attempt || {};
    return {
        marketingCampaignId: marketingCampaignId ?? null,
        trackingForDb: { utmSource: utmSource ?? null, utmMedium: utmMedium ?? null, utmCampaign: utmCampaign ?? null },
    };
}

async function previousResult(db, ctx, payment) {
    if (payment.userId !== ctx.userId) return null;
    if (payment.status !== 'COMPLETED' || (ctx.attempt && (ctx.planId !== payment.planType
        || ctx.amount !== payment.amount || ctx.currency !== payment.currency
        || (ctx.attempt.paymentId && (ctx.attempt.paymentId !== payment.id || ctx.attempt.status !== 'APPROVED'))))) {
        return result(ctx, 'REVIEW');
    }
    const access = await db.subscription.findFirst({
        where: { userId: ctx.userId, status: 'ACTIVE', currentPeriodEnd: { gt: new Date() } },
        select: { id: true },
    });
    if (!access) return result(ctx, 'REVIEW');
    return success({ ...ctx, amount: payment.amount, currency: payment.currency, planId: payment.planType }, true);
}

// Payment.externalOrderId no es único. La lectura y las escrituras se serializan.
// Un conflicto solo reintenta el trabajo local, nunca la captura de PayPal.
async function activateOnce(db, ctx, capture, paymentData) {
    for (let retry = 0; ; retry++) {
        try {
            return await db.$transaction(async tx => {
                const existing = await existingPayment(tx, ctx.orderID);
                if (existing) return { response: await previousResult(tx, ctx, existing) };
                const payment = await tx.payment.create({ data: {
                    ...paymentData, userId: ctx.userId, provider: 'PAYPAL', status: 'COMPLETED',
                    externalOrderId: ctx.orderID, externalCaptureId: capture.id, planType: ctx.planId,
                    amount: ctx.amount, currency: ctx.currency,
                } });
                const subscription = await tx.subscription.findFirst({
                    where: { userId: ctx.userId }, orderBy: { currentPeriodEnd: 'desc' },
                });
                const end = new Date(Math.max(Date.now(), Number(subscription?.currentPeriodEnd || 0)));
                end.setUTCDate(end.getUTCDate() + ctx.plan.durationDays);
                const data = { status: 'ACTIVE', currentPeriodEnd: end };
                if (subscription) await tx.subscription.update({ where: { id: subscription.id }, data });
                else await tx.subscription.create({ data: { userId: ctx.userId, ...data } });
                if (ctx.attempt) {
                    await tx.paymentAttempt.update({
                        where: { id: ctx.attempt.id, userId: ctx.userId, externalCheckoutId: ctx.orderID,
                            status: { notIn: ['REFUNDED', 'DISPUTED', 'CHARGED_BACK'] } },
                        data: {
                            ...(ctx.reconciling ? {} : missingAttemptContext(ctx.attempt, ctx.req)), paymentId: payment.id,
                            externalPaymentId: capture.id, status: 'APPROVED', paidAt: ctx.paidAt,
                            paymentMethod: ctx.method, statusDetail: null, lastError: null,
                        },
                    });
                }
                return { response: success(ctx, false), payment };
            }, { isolationLevel: 'Serializable' });
        } catch (err) {
            if (err.code !== 'P2034' || retry >= 2) throw err;
        }
    }
}

async function mark(db, ctx, status, detail, captureId) {
    if (!ctx.attempt) return true;
    const changed = await db.paymentAttempt.updateMany({
        where: { id: ctx.attempt.id, userId: ctx.userId, externalCheckoutId: ctx.orderID,
            status: { notIn: LOCKED }, paymentId: null },
        data: { status, statusDetail: detail, externalPaymentId: captureId || undefined },
    });
    return changed.count === 1;
}

// Impedir que una captura tardía use una orden descartada tras consultar al proveedor.
async function closeUnapproved(db, ctx) {
    const { attempt } = ctx;
    if (!attempt || ctx.captureRequested || attempt.externalPaymentId || attempt.paymentId
        || ['PENDING', ...LOCKED].includes(attempt.status)) return result(ctx, 'PENDING');
    if (attempt.statusDetail === CLOSED) return result(ctx, 'CANCELLED');
    const { count } = await db.paymentAttempt.updateMany({
        where: {
            id: attempt.id, userId: ctx.userId, externalCheckoutId: ctx.orderID,
            status: attempt.status, updatedAt: attempt.updatedAt, paymentId: null, externalPaymentId: null,
            events: { none: { type: { in: ['paypal_approved', 'capture_requested', 'capture_failed',
                'provider_status', 'post_capture_failed'] } } },
        },
        data: { status: 'CANCELLED', statusDetail: CLOSED },
    });
    if (!count) return result(ctx, 'PENDING');
    return result(ctx, attempt.status === 'CANCELLED' ? 'CANCELLED' : 'NOT_APPROVED');
}

// El modo consulta solo reconcilia una captura real ya completada. APPROVED
// sin captura y COMPLETED a nivel de orden no prueban por sí solos un cobro.
export async function processPayPalOrder(deps, req, input, captureRequestedByRoute = false) {
    const { db, getOrder, captureOrder, getPlans, preparePayment, afterPayment } = deps;
    const { orderID, userId, attemptId, admin } = input;
    const attempt = await db.paymentAttempt.findFirst({
        where: { provider: 'PAYPAL', externalCheckoutId: orderID, userId, ...(attemptId && { id: attemptId }) },
        orderBy: { id: 'desc' },
    });
    if (!attempt && (attemptId || !admin)) return null;
    const ctx = { ...input, req, attempt, reconciling: !captureRequestedByRoute,
        planId: attempt?.planId, amount: attempt?.amount, currency: attempt?.currency };
    if (['REFUNDED', 'DISPUTED', 'CHARGED_BACK'].includes(attempt?.status)) return result(ctx, 'REVIEW');
    const existing = await existingPayment(db, orderID);
    if (existing) return previousResult(db, ctx, existing);
    if (attempt?.paymentId) return result(ctx, 'REVIEW');

    const order = await getOrder(orderID);
    const unit = order?.purchase_units?.[0];
    const match = /^user-(\d+)_plan-(1m|3m|6m|12m)$/.exec(unit?.custom_id || '');
    if (!match || match[1] !== String(userId) || order.id !== orderID || order.purchase_units.length !== 1
        || order.intent !== 'CAPTURE' || (attempt && match[2] !== attempt.planId)) return null;
    ctx.planId = match[2];
    ctx.plan = (await getPlans())[ctx.planId];
    ctx.amount ??= Number(ctx.plan?.price);
    ctx.currency ??= ctx.plan?.currency;
    if (!ctx.plan || ctx.currency !== ctx.plan.currency || !sameAmount(unit.amount, ctx)) return result(ctx, 'REVIEW');
    const event = (type, status, detail, data) => addAttemptEvent(db, attempt?.id, {
        type, source: 'server', status, detail, data, dedupe: true,
    });
    let response = order;
    if (!unit.payments?.captures?.length) {
        if (order.status === 'VOIDED') return closeUnapproved(db, ctx);
        if (['CREATED', 'SAVED'].includes(order.status) && !captureRequestedByRoute) return closeUnapproved(db, ctx);
        if (attempt?.status === 'REJECTED' && DECLINED.has(attempt.statusDetail)) return result(ctx, 'REJECTED');
        if (attempt?.statusDetail === CLOSED) return result(ctx, 'CANCELLED');
        if (order.status !== 'APPROVED' || !captureRequestedByRoute || attempt?.externalPaymentId) return result(ctx, 'PENDING');
        if (attempt) {
            const claimed = await db.paymentAttempt.updateMany({
                where: { id: attempt.id, userId, externalCheckoutId: orderID, paymentId: null, externalPaymentId: null,
                    status: { in: ['CHECKOUT_CREATED', 'REDIRECTED', 'RETURNED'] },
                    OR: [{ statusDetail: null }, { statusDetail: { not: CLOSED } }],
                },
                data: { status: 'PENDING', statusDetail: 'capture_requested' },
            });
            if (!claimed.count) return result(ctx, 'PENDING');
        }
        await event('capture_requested', 'PENDING');
        try {
            response = await captureOrder(orderID);
        } catch (error) {
            const issue = payPalIssue(error);
            const declined = DECLINED.has(issue) && Number(error.statusCode) === 422;
            await event(declined ? 'capture_declined' : 'capture_failed', declined ? 'REJECTED' : 'PENDING', issue);
            if (declined && await mark(db, ctx, 'REJECTED', issue)) return result(ctx, 'REJECTED');
            return result(ctx, 'PENDING');
        }
    }
    const captures = response?.purchase_units?.[0]?.payments?.captures;
    if (response?.id !== orderID || response.purchase_units?.length !== 1 || !Array.isArray(captures)
        || captures.length !== 1) return result(ctx, 'PENDING');
    const capture = captures[0];
    if (!matchesId(capture?.id) || (attempt?.externalPaymentId && attempt.externalPaymentId !== capture.id)
        || !sameAmount(capture.amount, ctx) || capture.final_capture === false) return result(ctx, 'REVIEW');
    ctx.method = response.payment_source?.card ? 'card' : 'paypal';
    await event('provider_status', capture.status?.toLowerCase(), capture.status_details?.reason, {
        orderStatus: response.status, captureStatus: capture.status, captureId: capture.id,
        amount: ctx.amount, currency: ctx.currency, paymentSource: ctx.method,
    });
    if (['DECLINED', 'FAILED'].includes(capture.status)) {
        return result(ctx, await mark(db, ctx, 'REJECTED', capture.status, capture.id) ? 'REJECTED' : 'PENDING');
    }
    if (['REFUNDED', 'PARTIALLY_REFUNDED', 'REVERSED'].includes(capture.status)) return result(ctx, 'REVIEW');
    if (capture.status !== 'COMPLETED' || response.status !== 'COMPLETED') {
        await mark(db, ctx, 'PENDING', capture.status_details?.reason || 'pending', capture.id);
        return result(ctx, 'PENDING');
    }
    ctx.paidAt = new Date(capture.create_time || Date.now());
    if (!Number.isFinite(+ctx.paidAt)) return result(ctx, 'REVIEW');
    let stored;
    try {
        const paymentData = await preparePayment(ctx, capture);
        stored = await activateOnce(db, ctx, capture, paymentData);
    } catch (error) {
        await event('post_capture_failed', 'ERROR', 'activation_pending');
        await deps.onActivationError(ctx, error);
        return result(ctx, 'PENDING');
    }
    if (stored.payment) {
        if (!captureRequestedByRoute) {
            await event('paypal_recovery_confirmed', 'APPROVED', undefined, { paymentId: stored.payment.id });
        }
        await afterPayment(ctx, stored.payment);
    }
    return stored.response;
}
