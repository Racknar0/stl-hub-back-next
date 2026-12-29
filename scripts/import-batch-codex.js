import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { gunzipSync } from 'node:zlib';
import { changeReviews, importReviews, cleanupReviews } from '../src/services/batchCodex.service.js';

// Informe privado desde stdin. JSON o JSON comprimido con gzip en base64.
let input = '';
for await (const chunk of process.stdin) input += chunk;
const { report, rows } = JSON.parse(input.trim().startsWith('{') ? input : gunzipSync(Buffer.from(input, 'base64')).toString());
const p = new PrismaClient();
try {
  const items = await p.batchImportItem.findMany({ select: { id:true, status:true, images:true } });
  const assets = await p.asset.findMany({ where: { id: { in: [...new Set(rows.map(r => r.candidateId).filter(Number.isSafeInteger))] } },
    select: { id:true, title:true, fileSizeB:true, archiveSizeB:true } });
  const index = list => new Map(list.map(x => [x.id,x]));
  const n = changeReviews(data => {
    cleanupReviews(data, new Set(items.map(i => i.id)));
    return importReviews(data, rows, index(items), index(assets), report);
  });
  console.log('Borradores incorporados:', n);
} finally { await p.$disconnect(); }
