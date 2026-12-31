import { auditFailure } from '../utils/megaIntegrity.js';

const DAY = 24 * 60 * 60 * 1000;
const legacyFailure = 'Error en revisión/restauración automática de backups';
const legacyCopies = 'Copias de MEGA pendientes de revisión';
const groupTitle = id => 'MEGA · Revisión de cuenta ' + id;
const time = date => date.toLocaleString('es-CO', { timeZone: 'America/Bogota', hour12: false });
const attempts = row => Number(row.body?.match(/Intentos (\d+)/)?.[1]) || 1;

// El cron y la revisión manual comparten withMegaHost. READ solo indica que se
// leyó el aviso. SUCCESS cierra la incidencia y permite otra si vuelve a ocurrir.
async function sync(db, title, issue, legacy, now = new Date()) {
  return db.$transaction(async tx => {
    const notifications = tx.notification;
    const filters = [{ title }];
    if (legacy) filters.push({ ...legacy, status: 'UNREAD' });
    const rows = await notifications.findMany({
      where: { type: 'STORAGE', typeStatus: { not: 'SUCCESS' }, OR: filters },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const first = rows[0];
    if (!issue && !first) return;
    const count = rows.reduce((total, row) => total + attempts(row), 0) + Number(!!issue);
    const overdue = first && now - first.createdAt >= DAY;
    const typeStatus = !issue ? 'SUCCESS' : issue.critical || (overdue && issue.retry) ? 'ERROR' : 'WARNING';
    const unread = !first || rows.some(row => row.status === 'UNREAD') ||
      (first.typeStatus !== 'ERROR' && typeStatus === 'ERROR') ||
      (issue?.critical && !first.body?.startsWith(issue.detail));
    const body = issue
      ? issue.detail + ' · Intentos ' + count + ' · Última revisión ' + time(now) +
        (issue.next ? ' · Reintento desde ' + time(issue.next) : '')
      : 'Resuelto el ' + time(now) + ' · Intentos ' + count + ' · ' + first.body?.split(' · Intentos ')[0];
    const data = { title, body, type: 'STORAGE', typeStatus, status: issue && unread ? 'UNREAD' : 'READ' };
    if (!first) return notifications.create({ data });
    await notifications.update({ where: { id: first.id }, data });
    // Compactar exclusivamente las repeticiones de esta misma incidencia.
    if (rows.length > 1) await notifications.deleteMany({
      where: { id: { in: rows.slice(1).map(row => row.id) }, type: 'STORAGE', typeStatus: { not: 'SUCCESS' } },
    });
  });
}

function previousFailure(id) {
  return { title: legacyFailure, body: {
    contains: '(MAIN id=' + id + ' alias=', endsWith: '): MEGA_LS_UNCERTAIN',
  } };
}

export async function noteAuditFailure(db, account, error, next, now) {
  const { code, status } = auditFailure(error);
  const alias = account.alias?.split('@')[0] || account.id;
  const reason = status === 'EXPIRED' ? 'Sesión vencida' : status ? 'Verificar cuenta' :
    code === 'CONNECTION_PENDING' ? 'Conexión pendiente' : 'Inventario pendiente de verificación';
  const data = { statusMessage: reason + ' · ' + code };
  if (status) data.status = status;
  await db.megaAccount.updateMany({
    where: { id: account.id, suspended: false, ...(!status && { status: 'CONNECTED' }) }, data,
  });
  await sync(db, groupTitle(account.id), {
    detail: alias + ' · ' + data.statusMessage, critical: !!status, retry: true, next,
  }, previousFailure(account.id), now);
}

export async function completeInventory(db, account, securityNotice) {
  await sync(db, groupTitle(account.id), null, previousFailure(account.id));
  const title = 'MEGA · Seguridad de cuenta ' + account.id;
  const alias = account.alias?.split('@')[0] || account.id;
  await sync(db, title, securityNotice ? {
    detail: alias + ' · MEGA solicita actualizar la seguridad de la cuenta. El inventario se pudo leer.',
  } : null);
}

export function reportBackup(db, mainId, backupId, missing) {
  const prefix = 'MAIN ' + mainId + ', respaldo ' + backupId + ', modelos sin copia encontrada ';
  return sync(db, 'MEGA · Copias de ' + mainId + ' en ' + backupId,
    missing.length ? { critical: true, detail: prefix + [...missing].sort((a, b) => a - b).join(', ') } : null,
    { title: legacyCopies, body: { startsWith: prefix } });
}

export function reportRestore(db, mainId, pending) {
  return sync(db, 'MEGA · Restauración de cuenta ' + mainId, pending.length ? {
    critical: true, detail: 'Modelos pendientes de restauración ' + [...pending].sort((a, b) => a - b).join(', '),
  } : null);
}

// La pausa progresiva puede saltar de 14 a 30 horas. Elevar una sola vez aunque
// el grupo aún no haya llegado a su turno de reintento.
export async function escalateAuditFailures(db, now = new Date()) {
  await db.notification.updateMany({
    where: { type: 'STORAGE', typeStatus: 'WARNING', title: { startsWith: groupTitle('') },
      createdAt: { lte: new Date(now.getTime() - DAY) } },
    data: { typeStatus: 'ERROR', status: 'UNREAD' },
  });
}
