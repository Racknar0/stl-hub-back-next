import test from 'node:test';
import assert from 'node:assert/strict';
import { completeInventory, escalateAuditFailures, noteAuditFailure, reportBackup } from '../src/services/megaAuditIncidents.js';

const main = { id: 783, alias: 'main783' };
const start = new Date('2026-12-31T02:00:00Z');
const hours = n => new Date(start.getTime() + n * 3600000);

function matches(row, where) {
  return Object.entries(where).every(([key, value]) => {
    if (key === 'OR') return value.some(f => matches(row, f));
    if (typeof value !== 'object') return row[key] === value;
    return Object.entries(value).every(([op, arg]) => {
      if (op === 'not') return row[key] !== arg;
      if (op === 'in') return arg.includes(row[key]);
      if (op === 'lte') return row[key] <= arg;
      return row[key][op === 'contains' ? 'includes' : op](arg);
    });
  });
}

function fixture() {
  const rows = [];
  let serial = 0;
  const accounts = [];
  const db = {
    $transaction: operation => operation(db),
    megaAccount: { updateMany: change => accounts.push(change) },
    notification: {
      findMany: ({ where }) => rows.filter(row => matches(row, where)),
      create: ({ data }) => rows.push({ ...data, id: ++serial, createdAt: start }),
      update: ({ where, data }) => Object.assign(rows.find(row => matches(row, where)), data),
      updateMany: ({ where, data }) => rows.filter(row => matches(row, where)).forEach(row => Object.assign(row, data)),
      deleteMany: ({ where }) => rows.splice(0, rows.length, ...rows.filter(row => !matches(row, where))),
    },
  };
  return { db, rows, accounts };
}

test('un reintento no reabre lo leído. Escala a las 24 h, cierra al recuperar y admite otra incidencia', async () => {
  const { db, rows, accounts } = fixture();
  const error = Error('MEGA_LS_UNCERTAIN');
  await noteAuditFailure(db, main, error, hours(2), start);
  assert.equal(accounts[0].data.status, undefined);
  assert.equal(rows[0].typeStatus, 'WARNING');
  rows[0].status = 'READ';
  await noteAuditFailure(db, main, error, hours(6), hours(2));
  assert.equal(rows.length, 1);
  assert.match(rows[0].body, /Intentos 2/);
  assert.equal(rows[0].status, 'READ');
  await escalateAuditFailures(db, hours(23));
  assert.equal(rows[0].typeStatus, 'WARNING');
  await escalateAuditFailures(db, hours(24));
  assert.equal(rows[0].typeStatus, 'ERROR');
  assert.equal(rows[0].status, 'UNREAD');
  rows[0].status = 'READ';
  await escalateAuditFailures(db, hours(25));
  assert.equal(rows[0].status, 'READ');
  await completeInventory(db, main, false);
  assert.equal(rows[0].typeStatus, 'SUCCESS');
  await noteAuditFailure(db, main, Error('Not logged in.'), hours(28), hours(26));
  assert.equal(accounts.at(-1).data.status, 'EXPIRED');
  assert.equal(rows.length, 2);
});

test('agrupa el historial exacto de la cuenta sin ocultar otros fallos ni el aviso de seguridad', async () => {
  const { db, rows } = fixture();
  for (const id of [783, 783, 783, 7830, 843]) {
    db.notification.create({ data: { status: 'UNREAD', type: 'STORAGE', typeStatus: 'ERROR',
      title: 'Error en revisión/restauración automática de backups',
      body: 'Ocurrió un error al procesar/restaurar grupo (MAIN id=' + id + ' alias=demo): MEGA_LS_UNCERTAIN' } });
  }
  await completeInventory(db, main, true);
  await completeInventory(db, main, true);
  assert.equal(rows.length, 4);
  assert.equal(rows[0].status, 'READ');
  assert.equal(rows[0].typeStatus, 'SUCCESS');
  assert.match(rows[0].body, /Intentos 3/);
  assert.deepEqual(rows.slice(1).map(r => r.typeStatus), ['ERROR', 'ERROR', 'WARNING']);
  await completeInventory(db, main, false);
  assert.equal(rows.at(-1).typeStatus, 'SUCCESS');
});

test('actualiza el aviso de copias por pareja y solo cierra al verificar todos los modelos', async () => {
  const { db, rows } = fixture();
  db.notification.create({ data: { type: 'STORAGE', status: 'UNREAD', typeStatus: 'ERROR',
    title: 'Copias de MEGA pendientes de revisión', body: 'MAIN 487, respaldo 488, modelos sin copia encontrada 1, 2' } });
  await reportBackup(db, 487, 488, [1, 2]);
  rows[0].status = 'READ';
  await reportBackup(db, 487, 488, [2, 1]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'READ');
  await reportBackup(db, 487, 488, [1, 2, 3]);
  assert.equal(rows[0].status, 'UNREAD');
  await reportBackup(db, 487, 489, [1]);
  await reportBackup(db, 487, 488, []);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].typeStatus, 'SUCCESS');
  assert.equal(rows[1].typeStatus, 'ERROR');
});
