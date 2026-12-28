import express from 'express';
import { requireAuth, requireAdmin } from '../../middlewares/auth.js';
import service, { prisma } from '../../services/horizontalShowcase.service.js';
import { uploadLibrary } from '../../controllers/horizontalMedia.controller.js';
import { invalid } from '../../utils/reelOriginals.js';

const router = express.Router();
router.use(requireAuth, requireAdmin);

const action = fn => async (req,res) => {
  try { res.json(await fn(req)); }
  catch (error) {
    const code = Number(error.status);
    res.status([400,403,404,409,422].includes(code)?code:500).json({error:String(error.message).split('\n')[0].slice(0,320)});
  }
};
function requiredId(req) {
  const id = req.body?.compilationId;
  if (!Number.isSafeInteger(id) || id<1) throw invalid('Elige una recopilación');
  return id;
}

router.get('/status',action(()=>service.getHorizontalStatus()));
router.get('/models',action(async req=>({models:await service.getHorizontalModels(req.query.filter)})));
router.get('/history',action(async ()=>({history:await service.getHorizontalHistory()})));
router.put('/daily-time',action(async req=>({success:true,...await service.setAutoDailyTime(req.body?.time,req.body?.enabled)})));
router.post('/clean',uploadLibrary(prisma,'clean'));
router.post('/music',uploadLibrary(prisma,'music'));
router.post('/regenerate-metadata',action(async req=>{
  const {heroId,channelName,language} = req.body || {};
  return {success:true,...await service.generateMetadata({heroId,channelName,language})};
}));
router.post('/generate',action(async req=>{
  const {heroId,channelName,language,title,description,tags,selectionIds} = req.body || {};
  if (!selectionIds || !channelName || req.body?.render!==true) throw invalid('Prepara primero la selección para la vista previa');
  return {success:true,...await service.startManual({heroId,channelName,language,title,description,tags,selectionIds})};
}));
router.post('/publish',action(async req=>({success:true,published:await service.publishToYouTube(requiredId(req))})));
router.post('/publish-facebook',action(async req=>({success:true,...await service.publishToFacebook(requiredId(req),{background:true})})));

export default router;
