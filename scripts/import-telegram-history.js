import fs from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import { PrismaClient } from '@prisma/client';
import { readReviews } from '../src/services/batchCodex.service.js';
import { collectHistory, importHistory } from '../src/services/telegramHistoryImport.js';
import { indexHistoricalFiles } from '../src/services/telegramHistoryIndex.js';

const [, , mode, channel, ...files] = process.argv;
if (mode === '--pack' && channel && files.length) {
    const rows = collectHistory(files.map(file => JSON.parse(fs.readFileSync(file, 'utf8'))), channel);
    process.stdout.write(gzipSync(JSON.stringify(rows)).toString('base64'));
} else if (['--preview', '--apply', '--index'].includes(mode)) {
    const db = new PrismaClient();
    try {
        const rows = JSON.parse(gunzipSync(Buffer.from(fs.readFileSync(0, 'utf8').trim(), 'base64'), { maxOutputLength: 32 << 20 }));
        const result = mode === '--index' ? await indexHistoricalFiles(db, rows)
            : await importHistory(db, readReviews(), rows, mode === '--apply');
        console.log(JSON.stringify(result));
    } finally {
        await db.$disconnect();
    }
} else throw Error('Usa --pack canal Resultado.json ... | node scripts/import-telegram-history.js --preview o --apply');
