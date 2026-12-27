import { PrismaClient } from '@prisma/client';
import { buildCopSnapshot } from '../utils/paymentCurrency.js';

const MONTH_RE = /^20\d{2}-(0[1-9]|1[0-2])$/;
const MAX_COP = 1_000_000_000;

const previousMonth = (month) => {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7);
};

/** El gasto cuenta en ese mes (los fijos, durante toda su vigencia). */
const activeIn = (expense, month) => (expense.recurring
  ? expense.startMonth <= month && (!expense.endMonth || expense.endMonth >= month)
  : expense.startMonth === month);

/**
 * Gastos del panel de ventas. `month` es el mes que se está viendo (AAAA-MM): en un gasto fijo,
 * editar o quitar aplica desde ese mes y deja intactos los anteriores.
 */
export function createExpenseHandlers({ db, toCop = buildCopSnapshot }) {
  const fail = (res, status, message) => res.status(status).json({ message });

  const parse = async (body) => {
    const name = String(body?.name || '').trim().slice(0, 80);
    const amount = Math.round(Number(body?.amount) * 100) / 100;
    const currency = String(body?.currency || 'COP').toUpperCase();
    if (!name) return { error: 'Escribe el nombre del gasto' };
    if (!Number.isFinite(amount) || amount <= 0) return { error: 'El valor debe ser mayor que cero' };
    if (!['COP', 'USD'].includes(currency)) return { error: 'La moneda debe ser COP o USD' };
    if (!MONTH_RE.test(String(body?.month || ''))) return { error: 'Mes no válido' };
    const { amountCop } = await toCop({ amount, currency });
    const cop = Math.round(Number(amountCop));
    if (!(cop > 0 && cop <= MAX_COP)) return { error: 'El valor no es válido' };
    return { month: body.month, data: { name, amountOriginal: amount, currency, amountCop: cop } };
  };

  const find = (req) => {
    const id = Number(req.params.id);
    return Number.isInteger(id) && id > 0 ? db.monthlyExpense.findUnique({ where: { id } }) : null;
  };

  const handler = (label, fn) => async (req, res) => {
    try {
      return await fn(req, res);
    } catch (e) {
      console.error(`[EXPENSES] ${label}:`, e);
      return fail(res, 500, 'No se pudo completar la operación');
    }
  };

  return {
    /** GET /api/metrics/expenses */
    list: handler('list', async (_req, res) => {
      const expenses = await db.monthlyExpense.findMany({ orderBy: [{ startMonth: 'asc' }, { id: 'asc' }] });
      return res.json({ expenses: expenses.map((e) => ({ ...e, amountOriginal: Number(e.amountOriginal) })) });
    }),

    /** POST /api/metrics/expenses { name, amount, currency, month, recurring } */
    create: handler('create', async (req, res) => {
      const { error, month, data } = await parse(req.body);
      if (error) return fail(res, 400, error);
      const created = await db.monthlyExpense.create({
        data: { ...data, recurring: req.body.recurring === true, startMonth: month },
      });
      return res.status(201).json({ id: created.id });
    }),

    /** PUT /api/metrics/expenses/:id { name, amount, currency, month } */
    update: handler('update', async (req, res) => {
      const { error, month, data } = await parse(req.body);
      if (error) return fail(res, 400, error);
      const current = await find(req);
      if (!current) return fail(res, 404, 'Ese gasto ya no existe');
      if (!activeIn(current, month)) return fail(res, 409, 'Ese gasto no cuenta en el mes elegido');

      if (!current.recurring || current.startMonth === month) {
        await db.monthlyExpense.update({ where: { id: current.id }, data });
        return res.json({ id: current.id });
      }
      const [, next] = await db.$transaction([
        db.monthlyExpense.update({ where: { id: current.id }, data: { endMonth: previousMonth(month) } }),
        db.monthlyExpense.create({ data: { ...data, recurring: true, startMonth: month, endMonth: current.endMonth } }),
      ]);
      return res.json({ id: next.id });
    }),

    /** DELETE /api/metrics/expenses/:id?month=AAAA-MM */
    remove: handler('remove', async (req, res) => {
      const month = String(req.query?.month || '');
      if (!MONTH_RE.test(month)) return fail(res, 400, 'Mes no válido');
      const current = await find(req);
      if (!current) return fail(res, 404, 'Ese gasto ya no existe');
      if (!activeIn(current, month)) return fail(res, 409, 'Ese gasto no cuenta en el mes elegido');

      if (current.recurring && current.startMonth < month) {
        await db.monthlyExpense.update({ where: { id: current.id }, data: { endMonth: previousMonth(month) } });
      } else {
        await db.monthlyExpense.delete({ where: { id: current.id } });
      }
      return res.json({ ok: true });
    }),
  };
}

export const expenses = createExpenseHandlers({ db: new PrismaClient() });
