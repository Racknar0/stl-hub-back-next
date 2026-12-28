import { promises as fs } from 'node:fs';
import multer from 'multer';
import { importOriginal } from '../services/reelOriginals.service.js';
import { applyMonth } from '../services/reelPlans.service.js';
import { replaceCover } from '../services/reelCovers.service.js';
import { invalid, isOriginal } from '../utils/reelOriginals.js';

const replyError = (res, error) => {
  if (error.code === 'P2034' || error.code === 'P2025') return res.status(409).json({ error:'El calendario cambió. Actualiza y vuelve a intentarlo.' });
  res.status(error.status || 500).json({ error: error.status ? error.message : 'No se pudo guardar el original' });
};

export function uploadOriginal(upload, prisma, assetLink) {
  // MP4 a disco, imagen en memoria con límite propio. Nunca servir la imagen sin normalizar.
  const storage = upload.storage;
  const handler = multer({
    storage: {
      _handleFile(req, file, cb) {
        if (file.fieldname === 'videos') return storage._handleFile(req, file, cb);
        const parts = [];
        let size = 0;
        file.stream.on('data', chunk => {
          size += chunk.length;
          if (size <= 5242880) parts.push(chunk);
        });
        file.stream.on('end', () => size > 5242880 ? cb(invalid('Máximo 5 MB por miniatura')) : cb(null, { size, buffer:Buffer.concat(parts) }));
      },
      _removeFile(req, file, cb) {
        if (file.fieldname === 'videos') return storage._removeFile(req,file,cb);
        cb(null);
      },
    },
    fileFilter(req,file,cb) {
      if (file.fieldname === 'videos' && (file.mimetype !== 'video/mp4' || !/\.mp4$/i.test(file.originalname))) return cb(invalid('Se requiere un MP4'));
      cb(null,true);
    },
    limits:{ files:2, fileSize:300*1024*1024, fields:3 },
  }).fields([{name:'videos',maxCount:1},{name:'thumbnail',maxCount:1}]);
  return (req, res) => handler(req, res, async err => {
    if (err) return res.status(400).json({ error: err.message });
    const file = req.files?.videos?.[0];
    try {
      if (!file?.size) throw invalid('Se requiere un MP4');
      let manifest, meta;
      try {
        manifest = JSON.parse(req.body.manifest);
        meta = JSON.parse(req.body.meta || '[]')[0];
      } catch {
        throw invalid('Manifiesto JSON inválido');
      }
      res.json(await importOriginal({ prisma, file, manifest, meta, thumbnail:req.files.thumbnail?.[0], assetLink }));
    } catch (error) {
      if (file) await fs.rm(file.path, { force: true }).catch(() => {});
      replyError(res,error);
    }
  });
}

export const reserveMonth = prisma => async (req,res) => {
  try { res.json(await applyMonth(prisma,req.body?.items)); }
  catch (error) { replyError(res,error); }
};

const image = multer({ limits:{ fileSize:5242880, files:1 } }).single('thumbnail');
export const editCover = prisma => (req,res) => image(req,res,async err => {
  if (err) return res.status(400).json({ error:err.message });
  try {
    if (!req.file && req.body?.remove !== 'true') throw invalid('Selecciona una miniatura');
    res.json({ post:await replaceCover(prisma,Number(req.params.id),req.file?.buffer) });
  } catch (error) { replyError(res,error); }
});

export const retryCover = prisma => async (req,res) => {
  try {
    const row = await prisma.reelPost.findUnique({where:{id:Number(req.params.id)}});
    if (!isOriginal(row) || row.status !== 'PUBLISHED' || row.trendInfo?.coverJob?.state !== 'failed') throw invalid('No hay miniatura fallida',409);
    await prisma.reelPost.update({ where:{id:row.id,updatedAt:row.updatedAt},
      data:{trendInfo:{...row.trendInfo,coverJob:{state:'pending',attempts:0,next:0}}} });
    res.json({ pending:true });
  } catch (error) { replyError(res,error); }
};
