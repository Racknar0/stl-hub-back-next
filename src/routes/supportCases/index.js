import { Router } from 'express';
import { requireAdmin, requireAuth } from '../../middlewares/auth.js';
import {
  addAdminMessage,
  addUserMessage,
  createCase,
  listAdminCases,
  listUserCases,
  readAdminCase,
  readUserCase,
  setAdminCaseStatus,
} from '../../controllers/supportCases.controller.js';

function preventCaching(_req, res, next) {
  res.set('Cache-Control', 'no-store');
  next();
}

export const userSupportCasesRouter = Router();
userSupportCasesRouter.use(preventCaching, requireAuth);
userSupportCasesRouter.get('/', listUserCases);
userSupportCasesRouter.post('/', createCase);
userSupportCasesRouter.get('/:id', readUserCase);
userSupportCasesRouter.post('/:id/messages', addUserMessage);

export const adminSupportCasesRouter = Router();
adminSupportCasesRouter.use(preventCaching, requireAuth, requireAdmin);
adminSupportCasesRouter.get('/', listAdminCases);
adminSupportCasesRouter.get('/:id', readAdminCase);
adminSupportCasesRouter.post('/:id/messages', addAdminMessage);
adminSupportCasesRouter.patch('/:id', setAdminCaseStatus);
