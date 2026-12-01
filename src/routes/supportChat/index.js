import express from 'express';
import { listConversations, listTurns, reply } from '../../controllers/supportChat.controller.js';
import { requireAdmin, requireAuth } from '../../middlewares/auth.js';

const router = express.Router();

const minuteMs = 60_000;
let windowEnds = 0;
let requestsInWindow = 0;
const requestsByIp = new Map();

function limitChatRequests(req, res, next) {
  const now = Date.now();
  if (now >= windowEnds) {
    windowEnds = now + minuteMs;
    requestsInWindow = 0;
    requestsByIp.clear();
  }
  const ip = req.ip;
  const requests = requestsByIp.get(ip) ?? 0;
  if (requests >= 30 || requestsInWindow >= 600) {
    res.set('Retry-After', String(Math.ceil((windowEnds - now) / 1000)));
    return res.status(429).json({ error: 'Too many chat requests.' });
  }
  requestsInWindow += 1;
  requestsByIp.set(ip, requests + 1);
  return next();
}

router.post('/reply', limitChatRequests, reply);

export const adminSupportChatRouter = express.Router();
adminSupportChatRouter.use(requireAuth, requireAdmin, (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
adminSupportChatRouter.get('/conversations', listConversations);
adminSupportChatRouter.get('/conversations/:sessionId', listTurns);

export default router;
