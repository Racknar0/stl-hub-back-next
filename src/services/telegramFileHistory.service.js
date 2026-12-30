import fs from 'node:fs';
import { createHash } from 'node:crypto';

export function channelAlias(name) {
    return String(name).trim().replace(/^@/, '').toLowerCase();
}

// Mismo formato de nombre que utilizaba el descargador antes del historial.
export function telegramFileName(value, fallback = 'archivo') {
    return String(value ?? '').trim().replace(/[<>:"/\\|?*\u0000-\u001F]/g, '_')
        .replace(/\s+/g, ' ').trim().replace(/[. ]+$/g, '') || fallback;
}

// GramJS cierra su WriteStream sin esperar el último bloque. Esperar cada escritura
// evita validar una foto de cero bytes o calcular la huella antes del cierre.
export async function downloadToPart(client, msg, tempPath, progressCallback) {
    let file;
    const outputFile = {
        async write(chunk) {
            file ??= await fs.promises.open(tempPath, 'wx');
            await file.writeFile(chunk);
        },
    };
    try {
        await client.downloadMedia(msg, { outputFile, progressCallback });
    } finally {
        await file?.close();
    }
}

export function mediaIdentity(channelName, msg) {
    const peer = msg.peerId;
    const channelKey = peer?.channelId ? 'channel:' + peer.channelId
        : peer?.chatId ? 'chat:' + peer.chatId
        : peer?.userId ? 'user:' + peer.userId : 'name:' + channelAlias(channelName);
    const doc = msg.media?.document;
    const photo = msg.media?.photo;
    const mediaKey = doc?.id ? 'doc:' + doc.id : photo?.id ? 'photo:' + photo.id : null;
    return { channelName: channelAlias(channelName), channelKey, messageId: Number(msg.id), mediaKey };
}

export function isSameMedia(row, identity, msg) {
    if (!identity.mediaKey || row.messageId !== identity.messageId || row.sizeBytes <= 0n) return false;
    const size = msg.media?.document?.size;
    if (size && BigInt(size.toString()) !== BigInt(row.sizeBytes)) return false;
    if (row.mediaKey !== 'legacy') return row.channelKey === identity.channelKey && row.mediaKey === identity.mediaKey;
    // Un manifiesto anterior carece del ID del adjunto. No reutilizarlo para una edición posterior.
    if (row.channelKey !== 'name:' + identity.channelName || row.channelName !== identity.channelName) return false;
    if (Number(msg.editDate || msg.date || 0) * 1000 > +row.observedAt) return false;
    if (!size) return !!msg.media?.photo && row.originalName === 'foto_' + msg.id + '.jpg';
    const original = msg.media.document.attributes?.find(a => a.fileName)?.fileName || 'archivo_' + msg.id + '.dat';
    return row.originalName === telegramFileName(original);
}

// Lectura por páginas tanto para el cálculo de espacio como para las descargas y sus reanudaciones.
export async function knownFiles(db, channel, messages, jobId = null) {
    const found = new Map();
    for (let start = 0; start < messages.length; start += 500) {
        const page = messages.slice(start, start + 500).filter(m => m.media?.document || m.media?.photo);
        if (!page.length) continue;
        const keys = page.map(m => mediaIdentity(channel, m));
        const rows = await db.telegramFileHistory.findMany({
            where: {
                channelKey: { in: [...new Set([...keys.map(k => k.channelKey), 'name:' + channelAlias(channel)])] },
                messageId: { in: keys.map(k => k.messageId) },
            },
            orderBy: { id: 'desc' },
        });
        const byMessage = new Map();
        for (const row of rows) {
            if (!byMessage.has(row.messageId)) byMessage.set(row.messageId, []);
            byMessage.get(row.messageId).push(row);
        }
        for (const [j, msg] of page.entries()) {
            const options = byMessage.get(msg.id) || [];
            const matches = options.filter(r => isSameMedia(r, keys[j], msg));
            const match = (jobId && (matches.find(r => r.jobId === jobId) || matches.find(r => r.lastSkipJob === jobId))) || matches[0];
            if (match) found.set(msg.id, match);
        }
    }
    return found;
}

export async function markSkipped(db, rows, jobId) {
    // Cada combinación trabajo/archivo representa como máximo un ahorro, aunque se reinicie.
    const ids = rows.filter(r => r.jobId !== jobId && r.lastSkipJob !== jobId).map(r => r.id);
    for (let i = 0; i < ids.length; i += 500) {
        await db.telegramFileHistory.updateMany({
            where: { id: { in: ids.slice(i, i + 500) }, OR: [{ lastSkipJob: null }, { lastSkipJob: { not: jobId } }] },
            data: { skips: { increment: 1 }, lastSkipJob: jobId },
        });
    }
}

// Al migrar puede haber archivos completos en la bandeja aún sin manifiesto.
export async function adoptExisting(db, identity, msg, file, fileName, originalName) {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    const expected = Number(msg.media.document?.size || 0);
    if (!stat?.isFile() || !stat.size || (expected && expected !== stat.size) ||
        Number(msg.editDate || msg.date || 0) * 1000 > stat.mtimeMs) return false;
    if (await db.telegramFileHistory.findFirst({ where: { fileName }, select: { id: true } })) return false;
    await db.telegramFileHistory.create({ data: {
        ...identity, fileName, originalName, status: 'DOWNLOADED', sizeBytes: BigInt(stat.size),
        observedAt: stat.mtime, downloadedAt: null,
    } });
    return true;
}

export async function hashFile(file, size, cancelled = () => false) {
    const hash = createHash('sha256');
    let count = 0;
    for await (const chunk of fs.createReadStream(file, { highWaterMark: 1024 * 1024 })) {
        if (cancelled()) throw new Error('Descarga interrumpida');
        count += chunk.length;
        hash.update(chunk);
    }
    if (!count || count !== size) throw new Error('Tamaño incompleto al verificar la descarga');
    return hash.digest('hex');
}

export async function registerDownload(db, data) {
    const { channelKey, messageId, mediaKey, instance } = data;
    const same = await db.telegramFileHistory.findFirst({
        where: { sha256: data.sha256, sizeBytes: data.sizeBytes }, orderBy: { id: 'asc' }, select: { id: true },
    });
    // Un contenido idéntico puede ser la portada de dos versiones o una parte compartida.
    return db.telegramFileHistory.upsert({
        where: { channelKey_messageId_mediaKey_instance: { channelKey, messageId, mediaKey, instance } },
        create: { ...data, status: 'DOWNLOADED', duplicateOf: same?.id || null },
        update: {},
    });
}

export async function trackFiles(db, fileNames, from, status, folder = null) {
    if (!fileNames.length) return;
    const names = new Set(fileNames);
    const matches = await db.telegramFileHistory.findMany({
        where: { fileName: { in: [...names] }, status: { in: from }, assetId: null },
        select: { id: true, fileName: true }, orderBy: { id: 'desc' },
    });
    const ids = matches.filter(row => names.delete(row.fileName)).map(row => row.id);
    if (ids.length) await db.telegramFileHistory.updateMany({
        where: { id: { in: ids }, status: { in: from }, assetId: null },
        data: { status, folder, batchItemId: null },
    });
}

export async function linkBatch(db, folder, batchItemId) {
    const rows = await db.telegramFileHistory.findMany({
        where: { folder, status: 'ORGANIZED', batchItemId: null, assetId: null }, select: { id: true, folder: true },
    });
    const ids = rows.filter(row => row.folder === folder).map(row => row.id);
    if (ids.length) await db.telegramFileHistory.updateMany({
        where: { id: { in: ids }, status: 'ORGANIZED', batchItemId: null, assetId: null },
        data: { batchItemId, status: 'DRAFT' },
    });
}

export async function batchTransition(db, ids, status, assetId = null) {
    if (!ids.length) return;
    await db.telegramFileHistory.updateMany({
        where: { batchItemId: { in: ids }, assetId: null },
        data: { status, assetId },
    });
}

// Una operación de disco o una decisión del revisor ya confirmada no se debe repetir por un fallo de telemetría.
export async function afterMove(task) {
    try { await task; }
    catch (error) { console.error('[Telegram History] Error al actualizar procedencia', error.code || error.name); }
}

export function aggregateHistory(rows) {
    const assets = new Set(), drafts = new Set(), discarded = new Set();
    let skippedBytes = 0n, skips = 0, trash = 0, held = 0, duplicates = 0, historical = 0;
    for (const row of rows) {
        skips += row.skips;
        skippedBytes += BigInt(row.sizeBytes) * BigInt(row.skips);
        if (row.assetId) assets.add(row.assetId);
        if (row.status === 'DRAFT' && row.batchItemId) drafts.add(row.batchItemId);
        if (row.status === 'DISCARDED' && row.batchItemId) discarded.add(row.batchItemId);
        if (row.status === 'TRASH') trash++;
        if (row.status === 'HELD') held++;
        if (row.duplicateOf) duplicates++;
        if (!row.downloadedAt) historical++;
    }
    return { files: rows.length, historical, drafts: drafts.size, published: assets.size,
        discarded: discarded.size, trash, held, skips, skippedBytes: String(skippedBytes), duplicates };
}

export async function historyReport(db, channel, messageId, assetId) {
    const where = channel ? { channelName: channelAlias(channel) } : {};
    if (messageId || assetId) {
        if (messageId) where.messageId = messageId;
        if (assetId) where.assetId = assetId;
        const files = await db.telegramFileHistory.findMany({
            where, orderBy: { id: 'desc' }, take: 100,
            select: { id: true, channelName: true, messageId: true, originalName: true, sizeBytes: true,
                sha256: true, duplicateOf: true, status: true, batchItemId: true, assetId: true, folder: true,
                downloadedAt: true, observedAt: true, skips: true },
        });
        return { files: files.map(row => ({ ...row, sizeBytes: String(row.sizeBytes) })) };
    }
    const rows = await db.telegramFileHistory.findMany({ where,
        select: { sizeBytes: true, skips: true, batchItemId: true, assetId: true, status: true, duplicateOf: true, downloadedAt: true },
    });
    return { stats: aggregateHistory(rows) };
}
