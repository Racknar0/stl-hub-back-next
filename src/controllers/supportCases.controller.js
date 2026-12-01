import {
  SupportCaseError,
  addSupportCaseMessage,
  createSupportCase,
  getSupportCase,
  listSupportCases,
  updateSupportCaseStatus,
} from '../services/supportCases.service.js';

const categories = {
  download: 'DOWNLOAD',
  broken_link: 'BROKEN_LINK',
  account: 'ACCOUNT',
  payment: 'PAYMENT',
  other: 'OTHER',
};
const statuses = new Set(['OPEN', 'IN_PROGRESS', 'RESOLVED']);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function positiveId(value) {
  if (typeof value === 'string' && !/^\d{1,10}$/.test(value)) return null;
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const id = Number(value);
  return Number.isInteger(id) && id > 0 && id <= 2147483647 ? id : null;
}

function validateMessage(data) {
  const { message, requestId } = data ?? {};
  const body = typeof message === 'string' ? message.trim() : '';
  if (!body || body.length > 2000 || typeof requestId !== 'string' || !uuid.test(requestId)) {
    throw new SupportCaseError('INVALID_MESSAGE', 422);
  }
  return { body, requestId: requestId.toLowerCase() };
}

function requestedCaseId(req) {
  const id = positiveId(req.params.id);
  if (id === null) throw new SupportCaseError('INVALID_CASE_ID', 422);
  return id;
}

function requestedCursor(req) {
  if (req.query.before === undefined) return undefined;
  const before = positiveId(req.query.before);
  if (before === null) throw new SupportCaseError('INVALID_CURSOR', 422);
  return before;
}

function optionalAssetSlug(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !value.trim() || value.length > 191) return null;
  return value.trim();
}

function requesterId(req) {
  const userId = positiveId(req.user?.id);
  if (userId === null) throw new SupportCaseError('UNAUTHORIZED', 401);
  return userId;
}

function handle(action) {
  return async (req, res) => {
    try {
      await action(req, res);
    } catch (error) {
      if (error instanceof SupportCaseError) {
        return res.status(error.status).json({ error: error.code, code: error.code });
      }
      console.error('Support case request failed:', error.code || error.name);
      return res.status(500).json({ error: 'SUPPORT_CASE_ERROR', code: 'SUPPORT_CASE_ERROR' });
    }
  };
}

export const createCase = handle(async (req, res) => {
  const userId = requesterId(req);
  const message = validateMessage(req.body);
  const { category, assetId, assetSlug } = req.body;
  if (typeof category !== 'string' || !Object.hasOwn(categories, category)) {
    throw new SupportCaseError('INVALID_CATEGORY', 422);
  }
  const suppliedAssetId = assetId === undefined || assetId === null ? undefined : positiveId(assetId);
  const suppliedAssetSlug = optionalAssetSlug(assetSlug);
  if (suppliedAssetId === null || suppliedAssetSlug === null) {
    throw new SupportCaseError('INVALID_ASSET', 422);
  }
  const supportCase = await createSupportCase({
    userId,
    category: categories[category],
    assetId: suppliedAssetId,
    assetSlug: suppliedAssetSlug,
    ...message,
  });
  res.status(201).json({ case: supportCase });
});

export const listUserCases = handle(async (req, res) => {
  res.json(await listSupportCases({ userId: requesterId(req), before: requestedCursor(req) }));
});

export const readUserCase = handle(async (req, res) => {
  const supportCase = await getSupportCase({
    id: requestedCaseId(req), userId: requesterId(req), before: requestedCursor(req),
  });
  res.json({ case: supportCase });
});

export const addUserMessage = handle(async (req, res) => {
  const supportCase = await addSupportCaseMessage({
    id: requestedCaseId(req), userId: requesterId(req), author: 'USER', ...validateMessage(req.body),
  });
  res.json({ case: supportCase });
});

export const listAdminCases = handle(async (req, res) => {
  const { status } = req.query;
  if (status !== undefined && !statuses.has(status)) throw new SupportCaseError('INVALID_STATUS', 422);
  res.json(await listSupportCases({ before: requestedCursor(req), status }));
});

export const readAdminCase = handle(async (req, res) => {
  const supportCase = await getSupportCase({ id: requestedCaseId(req), before: requestedCursor(req) });
  res.json({ case: supportCase });
});

export const addAdminMessage = handle(async (req, res) => {
  const supportCase = await addSupportCaseMessage({
    id: requestedCaseId(req), author: 'ADMIN', ...validateMessage(req.body),
  });
  res.json({ case: supportCase });
});

export const setAdminCaseStatus = handle(async (req, res) => {
  const { status } = req.body ?? {};
  if (!statuses.has(status)) throw new SupportCaseError('INVALID_STATUS', 422);
  res.json({ case: await updateSupportCaseStatus({ id: requestedCaseId(req), status }) });
});
