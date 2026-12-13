import { Router } from 'express';
import { requireAdmin, requireAuth } from '../../middlewares/auth.js';
import {
  addRoom, getHistory, getSettings, getStatus, join, leave, listHistory, listRooms, poll, saveOpen, saveSettings, sendMessage, translate,
} from '../../controllers/liveTranslate.controller.js';

function privateResponse(_req, res, next) {
  res.set('Cache-Control', 'no-store');
  next();
}

const router = Router();
router.use(privateResponse);
const publicRoom = Router({ mergeParams: true });
publicRoom.get('/status', getStatus);
publicRoom.post('/join', join);
publicRoom.get('/room', poll);
publicRoom.delete('/room', leave);
publicRoom.post('/captions', translate);
publicRoom.post('/messages', sendMessage);
router.use(publicRoom);
router.use('/:slug', publicRoom);

export const adminLiveTranslateRouter = Router();
adminLiveTranslateRouter.use(privateResponse, requireAuth, requireAdmin);
adminLiveTranslateRouter.get('/rooms', listRooms);
adminLiveTranslateRouter.post('/rooms', addRoom);
const adminRoom = Router({ mergeParams: true });
adminRoom.get('/settings', getSettings);
adminRoom.put('/settings', saveSettings);
adminRoom.put('/status', saveOpen);
adminRoom.get('/history', listHistory);
adminRoom.get('/history/:session', getHistory);
adminLiveTranslateRouter.use(adminRoom);
adminLiveTranslateRouter.use('/rooms/:slug', adminRoom);

export default router;
