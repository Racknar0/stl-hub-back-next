import { channelAlias } from './telegramFileHistory.service.js';

const statuses = new Map([
    ['Organizer', 'DOWNLOADED'], ['Apartados', 'HELD'], ['Papelera', 'TRASH'],
    ['Descartado', 'DISCARDED'], ['Dudoso', 'DRAFT'], ['Listo', 'DRAFT'], ['Aprobado', 'DRAFT'],
]);

export function collectHistory(manifests, channel) {
    const rows = new Map();
    for (const manifest of [...manifests].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
        const docs = new Map(manifest.docs.map(d => [d.id, d]));
        if (!Number.isFinite(Date.parse(manifest.at))) throw Error('Fecha del informe inválida');
        for (const file of manifest.files) {
            if (!['Modelo o parte', 'Imagen'].includes(file.type) || !statuses.has(file.dest)) continue;
            const id = file.tg;
            const prefix = channel + '_' + id + '_';
            if (!Number.isSafeInteger(id) || id <= 0 || !file.name.startsWith(prefix) ||
                !Number.isSafeInteger(file.bytes) || file.bytes <= 0 || /[\\/\0]/.test(file.name)) throw Error('Origen inválido ' + id);
            const doc = docs.get(file.id);
            if (file.id && (!doc || doc.folder !== file.folder)) throw Error('Carpeta sin verificar ' + id);
            const previous = rows.get(id);
            if (previous && (previous.fileName !== file.name || previous.sizeBytes !== file.bytes)) throw Error('Adjunto ambiguo ' + id);
            // Una segunda descarga enviada a papelera no sustituye la procedencia de la primera.
            if (previous?.batchItemId && !doc) continue;
            const location = file.path || (doc && file.target ? 'telegram_downloads_organized/' + doc.folder + '/' + file.target : null);
            rows.set(id, {
                channelName: channelAlias(channel), channelKey: 'name:' + channelAlias(channel), messageId: id,
                mediaKey: 'legacy', originalName: file.name.slice(prefix.length), fileName: file.name,
                sizeBytes: file.bytes, status: doc?.assetId ? 'PUBLISHED' : statuses.get(file.dest),
                observedAt: manifest.at, batchItemId: doc?.id || null, assetId: doc?.assetId || null, folder: doc?.folder || null,
                location,
            });
        }
    }
    return [...rows.values()];
}

export async function importHistory(db, reviews, rows, apply) {
    if (!Array.isArray(rows) || !rows.length) throw Error('Informe vacío');
    const pending = rows.filter(r => r.batchItemId && !r.assetId);
    const items = await db.batchImportItem.findMany({
        where: { id: { in: [...new Set(pending.map(r => r.batchItemId))] } },
        select: { id: true, createdAssetId: true, batch: { select: { folderName: true } } },
    });
    const batches = new Map(items.map(i => [i.id, i]));
    for (const row of pending) {
        const item = batches.get(row.batchItemId);
        if (!item || item.batch.folderName !== row.folder) throw Error('Comprobar borrador ' + row.batchItemId);
        row.assetId = item.createdAssetId;
        row.status = item.createdAssetId ? 'PUBLISHED' : reviews.items[row.batchItemId]?.state === 'discard' ? 'DISCARDED' : 'DRAFT';
    }
    const assets = new Set(rows.map(r => r.assetId).filter(Boolean));
    if (await db.asset.count({ where: { id: { in: [...assets] } } }) !== assets.size) throw Error('Falta una publicación del informe');
    const counts = {};
    const data = rows.map(({ location, ...r }) => {
        if (r.mediaKey !== 'legacy' || r.channelKey !== 'name:' + r.channelName || !r.channelName ||
            channelAlias(r.fileName) !== r.channelName + '_' + r.messageId + '_' + r.originalName.toLowerCase() ||
            !Number.isSafeInteger(r.sizeBytes) || r.sizeBytes <= 0 || r.messageId <= 0) throw Error('Registro histórico no válido');
        counts[r.status] = (counts[r.status] || 0) + 1;
        return { ...r, sizeBytes: BigInt(r.sizeBytes), observedAt: new Date(r.observedAt) };
    });
    const inserted = apply ? await db.$transaction(async tx => {
        let n = 0;
        for (let j = 0; j < data.length; j += 400) {
            n += (await tx.telegramFileHistory.createMany({ data: data.slice(j, j + 400), skipDuplicates: true })).count;
        }
        return n;
    }, { timeout: 30000 }) : 0;
    return { apply, messages: data.length, inserted, counts, assets: assets.size, items: batches.size };
}
