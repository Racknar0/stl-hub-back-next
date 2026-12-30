import fs from 'node:fs';
import path from 'node:path';
import { hashFile } from './telegramFileHistory.service.js';

// Solo archivos locales identificados en el manifiesto. No pedir los originales al almacenamiento externo.
export async function indexHistoricalFiles(db, rows, dir = path.resolve('uploads')) {
    const table = db.telegramFileHistory;
    const channelName = rows[0].channelName;
    const records = await table.findMany({ where: { channelName, mediaKey: 'legacy', instance: 0 } });
    const byId = new Map(records.map(r => [r.messageId, r]));
    const stats = { indexed: 0, missing: 0, copies: 0, errors: 0 };
    async function digest(relative, size) {
        if (!relative || !/^telegram_downloads(_organized)?\//.test(relative) ||
            relative.split(/[\\/]/).some(part => !part || part === '..' || part === '.')) return null;
        const file = path.join(dir, relative);
        const before = fs.lstatSync(file, { throwIfNoEntry: false });
        if (!before?.isFile() || before.size !== size || fs.realpathSync(file) !== file) return null;
        const hash = await hashFile(file, size);
        const after = fs.lstatSync(file, { throwIfNoEntry: false });
        return after?.ino === before.ino && after.mtimeMs === before.mtimeMs && after.size === size ? hash : null;
    }
    const candidates = rows.filter(r => r.channelName === channelName && byId.has(r.messageId));
    // Priorizar las copias que siguen en la bandeja. Nunca reclasificar como copia por tamaño.
    const inbox = new Set(fs.readdirSync(path.join(dir, 'telegram_downloads')));
    candidates.sort((a, b) => Number(inbox.has(b.fileName)) - Number(inbox.has(a.fileName)) || a.sizeBytes - b.sizeBytes);
    for (const r of candidates) {
        const row = byId.get(r.messageId);
        if (row.fileName !== r.fileName || row.sizeBytes !== BigInt(r.sizeBytes)) continue;
        try {
            const sha256 = row.sha256 || await digest(r.location, r.sizeBytes);
            if (!sha256) { stats.missing++; continue; }
            if (!row.sha256) {
                const duplicate = await table.findFirst({ where: { sha256, sizeBytes: row.sizeBytes }, orderBy: { id: 'asc' }, select: { id: true } });
                await table.updateMany({ where: { id: row.id, sha256: null }, data: { sha256, duplicateOf: duplicate?.id || null } });
                stats.indexed++;
            }
            if (row.status !== 'DOWNLOADED' && inbox.has(row.fileName) &&
                await digest('telegram_downloads/' + row.fileName, r.sizeBytes) === sha256) {
                const inserted = await table.createMany({ data: [{
                    channelName, channelKey: row.channelKey, messageId: row.messageId, mediaKey: row.mediaKey,
                    instance: -1, status: 'DOWNLOADED', fileName: row.fileName, sizeBytes: row.sizeBytes,
                    originalName: row.originalName, duplicateOf: row.id, sha256, observedAt: row.observedAt,
                }], skipDuplicates: true });
                stats.copies += inserted.count;
            }
            if (stats.indexed && stats.indexed % 100 === 0) console.log(JSON.stringify(stats));
        } catch (e) {
            stats.errors++;
            console.error('No se pudo verificar', row.id, e.code || e.name);
        }
    }
    return stats;
}
