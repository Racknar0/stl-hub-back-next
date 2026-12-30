import test from 'node:test';
import assert from 'node:assert/strict';
import { payPalHandler } from '../src/controllers/paypal.controller.js';
import { originalPayPalAttribution } from '../src/services/paypalOrder.service.js';

test('PayPal conserva la campaña del intento al consultar sin tomar clics de la visita nueva', () => {
    const original = { marketingCampaignId: 42, utmSource: 'facebook', utmMedium: 'social', utmCampaign: 'modelos' };
    assert.deepEqual(originalPayPalAttribution({ ...original, userId: 7, clickGclid: 'ajeno' }), {
        marketingCampaignId: 42,
        trackingForDb: { utmSource: 'facebook', utmMedium: 'social', utmCampaign: 'modelos' },
    });
    assert.equal(originalPayPalAttribution(null).marketingCampaignId, null);
});

const orderID = 'TESTORDER12345678';
const money = { currency_code: 'USD', value: '18.00' };
const order = (status, capture, custom_id = 'user-7_plan-3m') => ({
    id: orderID, status, intent: 'CAPTURE', purchase_units: [{
        custom_id, amount: money, payments: { captures: capture ? [{
            id: 'TESTCAPTURE876543', amount: money, status: capture, create_time: '2026-12-30T15:00:00Z',
        }] : [] },
    }],
});

function fixture() {
    const state = {
        order: order('APPROVED'), response: order('COMPLETED', 'COMPLETED'),
        captures: 0, reads: 0, alerts: 0, notifications: 0, events: [],
        attempt: { id: 8, userId: 7, provider: 'PAYPAL', status: 'CHECKOUT_CREATED',
            planId: '3m', amount: 18, currency: 'USD', externalCheckoutId: orderID,
            updatedAt: new Date(), paymentId: null, externalPaymentId: null, statusDetail: null },
    };
    function matches(where, row) {
        return Object.entries(where).every(([field, value]) => {
            if (field === 'OR') return value.some(filter => matches(filter, row));
            if (field === 'events') return !state.events.some(e => value.none.type.in.includes(e.type));
            if (value?.in) return value.in.includes(row[field]);
            if (value?.notIn) return !value.notIn.includes(row[field]);
            if (value?.not) return value.not !== row[field];
            return row[field] === value;
        });
    }
    const db = {
        paymentAttempt: {
            findFirst: ({ where }) => matches(where, state.attempt) ? { ...state.attempt } : null,
            updateMany({ where, data }) {
                if (!matches(where, state.attempt)) return { count: 0 };
                Object.assign(state.attempt, data);
                return { count: 1 };
            },
            update: ({ data }) => Object.assign(state.attempt, data),
        },
        paymentAttemptEvent: {
            findFirst: ({ where }) => state.events.find(e => matches(where, e)),
            create: ({ data }) => state.events.push(data),
        },
        payment: {
            findFirst: () => state.payment,
            create: ({ data }) => (state.payment = { id: 26, ...data }),
        },
        subscription: {
            findFirst: () => state.access,
            create: ({ data }) => (state.access = { id: 4, ...data }),
            update: ({ data }) => Object.assign(state.access, data),
        },
        async $transaction(run, options) {
            state.isolation = options.isolationLevel;
            if (state.conflict) {
                state.conflict = false;
                throw Object.assign(new Error('retry'), { code: 'P2034' });
            }
            return run(db);
        },
    };
    const deps = {
        db,
        getPlans: () => ({ '3m': { price: '19.00', durationDays: 90, currency: 'USD' } }),
        getOrder: () => { state.reads++; return state.order; },
        captureOrder() { state.captures++; if (state.failure) throw state.failure; return state.response; },
        preparePayment() { if (state.failedActivation) throw new Error('activation failed'); return {}; },
        afterPayment: () => state.notifications++,
        onActivationError: () => state.alerts++,
    };
    state.send = (capture = false, body = {}, userId = 7) => {
        const req = { user: { id: userId }, body: { orderID, attemptId: 8, ...body } };
        return payPalHandler(deps, capture)(req, {
            code: 200, set() {}, status(code) { this.code = code; return this; },
            json(data) { return { ...data, code: this.code }; },
        });
    };
    return state;
}

test('PayPal valida usuario autenticado, orden, intento y custom_id antes de capturar', async () => {
    const s = fixture();
    for (const invalid of [{ orderID: '../error' }, { attemptId: -1 }, { attemptId: [] }, { captureRequested: 'yes' }]) {
        assert.equal((await s.send(false, invalid)).code, 400);
    }
    assert.equal((await s.send(false, { attemptId: 9 })).code, 404);
    assert.equal((await s.send(true, { userId: 7 }, 99)).code, 404);
    assert.equal(s.reads, 0);
    for (const customId of ['user-7_plan-1m', 'user-8_plan-3m', 'bad']) {
        s.order = order('APPROVED', null, customId);
        assert.equal((await s.send(true)).code, 404);
    }
    assert.equal(s.captures, 0);
});

test('PayPal consultar nunca captura, incluso con autorización, respuesta ambigua o captura pendiente', async () => {
    for (const sample of [order('APPROVED'), order('COMPLETED'), order('COMPLETED', 'PENDING'), order('PAYER_ACTION_REQUIRED')]) {
        const s = fixture();
        s.order = sample;
        const result = await s.send();
        assert.equal(result.status, 'PENDING');
        assert.equal(result.canRetry, false);
        assert.equal(s.captures, 0);
        assert.equal(s.payment, undefined);
    }
});

test('PayPal un intento creado sin captura se puede descartar y no se cobra si llega una aprobación tardía', async () => {
    const s = fixture();
    s.order = order('CREATED');
    assert.equal((await s.send(false, { captureRequested: true })).canRetry, false);
    const result = await s.send();
    assert.equal(result.status, 'NOT_APPROVED');
    assert.equal(result.canRetry, true);
    assert.equal(result.orderID, orderID);
    assert.equal(result.attemptId, 8);
    assert.equal(result.planId, '3m');
    s.order = order('APPROVED');
    assert.equal((await s.send(true)).status, 'CANCELLED');
    assert.equal(s.captures, 0);
    const cancelled = fixture();
    cancelled.attempt.status = 'CANCELLED';
    assert.equal((await cancelled.send(true)).success, false);
    assert.equal(cancelled.captures, 0);
    cancelled.order = order('VOIDED');
    assert.equal((await cancelled.send()).status, 'CANCELLED');
    for (const type of ['paypal_approved', 'capture_requested', 'capture_failed']) {
        const other = fixture();
        other.order = order('CREATED');
        other.events.push({ type });
        assert.equal((await other.send()).canRetry, false);
    }
});

test('PayPal reserva la captura una vez y serializa la activación sin repetirla ni duplicar avisos', async () => {
    const s = fixture();
    s.conflict = true;
    const both = await Promise.all([s.send(true), s.send(true)]);
    assert.equal(both.filter(r => r.success).length, 1);
    const end = s.access.currentPeriodEnd;
    for (const capture of [false, true]) {
        const result = await s.send(capture);
        assert.equal(result.alreadyProcessed, true);
        assert.equal(result.activated, true);
        assert.deepEqual(result.capture, { id: orderID, status: 'COMPLETED' });
    }
    assert.equal(s.isolation, 'Serializable');
    assert.equal(s.access.currentPeriodEnd, end);
    assert.equal(s.payment.amount, 18);
    assert.equal(s.captures, 1);
    assert.equal(s.notifications, 1);
    assert.equal(s.events.some(e => e.type === 'paypal_recovery_confirmed'), false);
    s.access = null;
    assert.equal((await s.send()).status, 'REVIEW');
});

test('PayPal una aprobación tardía de la captura se concilia una vez y solo entonces concede Premium', async () => {
    const s = fixture();
    s.response = order('COMPLETED', 'PENDING');
    assert.equal((await s.send(true)).status, 'PENDING');
    assert.equal(s.payment, undefined);
    s.order = order('COMPLETED', 'COMPLETED');
    s.failedActivation = true;
    assert.equal((await s.send()).status, 'PENDING');
    assert.equal(s.alerts, 1);
    s.failedActivation = false;
    assert.equal((await s.send()).success, true);
    assert.equal((await s.send()).alreadyProcessed, true);
    assert.equal(s.captures, 1);
    assert.equal(s.notifications, 1);
    assert.equal(s.attempt.paymentId, 26);
    assert.equal(s.attempt.paidAt.toISOString(), '2026-12-30T15:00:00.000Z');
    assert.deepEqual(s.events.filter(e => e.type === 'paypal_recovery_confirmed').map(e => e.data), [{ paymentId: 26 }]);
});

test('PayPal solo permite reintentar con rechazo definitivo y no repite capturas ambiguas', async () => {
    for (const [issue, retry] of [['INSTRUMENT_DECLINED', true], ['PAYER_ACTION_REQUIRED', false],
        ['ORDER_ALREADY_CAPTURED', false], ['NETWORK_TIMEOUT', false]]) {
        const s = fixture();
        s.failure = Object.assign(new Error(JSON.stringify({ details: [{ issue }] })), { statusCode: 422 });
        const result = await s.send(true);
        assert.equal(result.canRetry, retry);
        assert.equal(result.status, retry ? 'REJECTED' : 'PENDING');
        assert.equal((await s.send(true)).canRetry, retry);
        assert.equal(s.captures, 1);
        assert.equal(s.payment, undefined);
    }
});

test('PayPal no activa por un importe, moneda o estado no válidos', async () => {
    for (const extra of [{ amount: { ...money, value: '0.01' } }, { amount: { ...money, currency_code: 'EUR' } },
        { final_capture: false }, { status: 'REFUNDED' }, { status: 'REVERSED' }]) {
        const s = fixture();
        Object.assign(s.response.purchase_units[0].payments.captures[0], extra);
        const result = await s.send(true);
        assert.equal(result.status, 'REVIEW');
        assert.equal(result.canRetry, false);
        assert.equal(s.payment, undefined);
    }
});
