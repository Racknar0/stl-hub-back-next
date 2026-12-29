import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import sharp from 'sharp';
import { readReviews } from '../src/services/batchCodex.service.js';
import { codexPhotoReview } from '../src/services/batchQrReview.service.js';

// Solo datos por stdin. Sin --apply no se modifica ninguna revisión.
const apply = process.argv.includes('--apply');
const show = process.argv.includes('--preview');
let input = '';
for await (const chunk of process.stdin) input += chunk;
const entries = JSON.parse(input);
if (!Array.isArray(entries) || !entries.length) throw Error('Indica una lista de borradores');
const p = new PrismaClient();
try {
  const { items } = readReviews();
  for (const { id, token, overrides } of entries) {
    try {
      if (!Number.isSafeInteger(id) || id < 1 || items[id]?.state === 'discard') throw Error('Fuera del lote');
      const item = await p.batchImportItem.findUniqueOrThrow({ where:{id}, select:{id:true, images:true, status:true} });
      if (item.status !== 'DRAFT') throw Error('No es borrador');
      const previews = [];
      const preview = async (path, buffer) => {
        if (show) previews.push({path, jpeg:(await sharp(buffer).resize(420,420,{fit:'inside'}).jpeg().toBuffer()).toString('base64')});
      };
      const {review, token: revision} = await codexPhotoReview(item,
        { token, overrides, preview: apply ? null : preview }, async () => {
          const fresh = await p.batchImportItem.findUnique({where:{id},select:{images:true,status:true}});
          if (fresh?.status !== 'DRAFT' || JSON.stringify(fresh.images) !== JSON.stringify(item.images) ||
              readReviews().items[id]?.state === 'discard') throw Error('El lote cambió');
        });
      console.log(JSON.stringify({id,token:revision,pending:review.pending,blur:review.corrected,
        reason:review.codexPhoto.reason,cover:review.cover,previews}));
    } catch (error) {
      console.log(JSON.stringify({id,error:error.message.slice(-180)}));
      process.exitCode = 1;
    }
  }
} finally {
  await p.$disconnect();
}
