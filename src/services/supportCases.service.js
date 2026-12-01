import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();
const casePageSize = 25;
const messagePageSize = 100;
const assetFields = { id: true, title: true, slug: true, status: true };
const caseFields = {
  id: true,
  category: true,
  subject: true,
  status: true,
  createdAt: true,
  updatedAt: true,
  assetId: true,
  asset: { select: assetFields },
};
const messageFields = { id: true, author: true, body: true, createdAt: true };

export class SupportCaseError extends Error {
  constructor(code, status) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

const caseScope = (userId) => userId === undefined ? {} : { userId };

function serializeCase(row) {
  const { asset, ...supportCase } = row;
  return {
    ...supportCase,
    category: row.category.toLowerCase(),
    asset: asset?.status === 'PUBLISHED' ? { id: asset.id, title: asset.title, slug: asset.slug } : null,
  };
}

async function readCase(db, id, userId, before) {
  const row = await db.supportCase.findFirst({
    where: { id, ...caseScope(userId) },
    select: {
      ...caseFields,
      messages: {
        where: before === undefined ? undefined : { id: { lt: before } },
        orderBy: { id: 'desc' },
        take: messagePageSize + 1,
        select: messageFields,
      },
    },
  });
  if (!row) throw new SupportCaseError('CASE_NOT_FOUND', 404);

  const messages = row.messages.slice(0, messagePageSize);
  return {
    ...serializeCase(row),
    nextMessagesCursor: row.messages.length > messagePageSize ? messages.at(-1).id : null,
    messages: messages.reverse(),
  };
}

export async function listSupportCases({ userId, before, status }) {
  const rows = await prisma.supportCase.findMany({
    where: { ...caseScope(userId), status, id: before === undefined ? undefined : { lt: before } },
    orderBy: { id: 'desc' },
    take: casePageSize + 1,
    select: caseFields,
  });
  const page = rows.slice(0, casePageSize);
  return {
    items: page.map(serializeCase),
    nextCursor: rows.length > casePageSize ? page.at(-1).id : null,
  };
}

export function getSupportCase({ id, userId, before }) {
  return readCase(prisma, id, userId, before);
}

export async function createSupportCase({ userId, category, body, assetId, assetSlug, requestId }) {
  const requestKey = { userId_requestId: { userId, requestId } };
  try {
    return await prisma.$transaction(async (tx) => {
      const previous = await tx.supportCase.findUnique({ where: requestKey, select: { id: true } });
      if (previous) return readCase(tx, previous.id, userId);

      let asset = null;
      if (assetId !== undefined || assetSlug !== undefined) {
        asset = await tx.asset.findFirst({
          where: { id: assetId, slug: assetSlug, status: 'PUBLISHED' },
          select: { id: true, title: true },
        });
        if (!asset) throw new SupportCaseError('INVALID_ASSET', 422);
      }

      let brokenReportId = null;
      if (category === 'BROKEN_LINK' && asset) {
        const report = await tx.brokenReport.create({
          data: { assetId: asset.id, userId, note: body.slice(0, 1000) },
          select: { id: true },
        });
        brokenReportId = report.id;
      }

      const supportCase = await tx.supportCase.create({
        data: {
          userId,
          assetId: asset?.id,
          brokenReportId,
          requestId,
          category,
          subject: body.replace(/\s+/g, ' ').slice(0, 120),
          messages: { create: { author: 'USER', body, requestId } },
        },
        select: { id: true },
      });
      if (brokenReportId) {
        await tx.notification.create({
          data: {
            title: 'Reporte de link caído',
            body: `Se reportó "${asset.title}" (assetId=${asset.id}) desde el caso #${supportCase.id}.`,
            status: 'UNREAD',
            type: 'REPORT',
            typeStatus: 'PENDING',
          },
        });
      }
      return readCase(tx, supportCase.id, userId);
    });
  } catch (error) {
    if (error.code !== 'P2002') throw error;
    const previous = await prisma.supportCase.findUnique({ where: requestKey, select: { id: true } });
    if (!previous) throw error;
    return readCase(prisma, previous.id, userId);
  }
}

export async function addSupportCaseMessage({ id, userId, author, body, requestId }) {
  const where = { id, ...caseScope(userId) };
  const requestKey = { caseId_author_requestId: { caseId: id, author, requestId } };
  try {
    return await prisma.$transaction(async (tx) => {
      const existingCase = await tx.supportCase.findFirst({
        where,
        select: { userId: true, updatedAt: true, user: { select: { language: true } } },
      });
      if (!existingCase) throw new SupportCaseError('CASE_NOT_FOUND', 404);

      const previous = await tx.supportCaseMessage.findUnique({ where: requestKey, select: { id: true } });
      if (previous) return readCase(tx, id, userId);

      const { count } = await tx.supportCase.updateMany({
        where: { ...where, status: { not: 'RESOLVED' } },
        data: { updatedAt: new Date(Math.max(Date.now(), existingCase.updatedAt.getTime() + 1)) },
      });
      if (count === 0) throw new SupportCaseError('CASE_RESOLVED', 409);

      await tx.supportCaseMessage.create({ data: { caseId: id, author, body, requestId } });
      if (author === 'ADMIN') {
        const isEnglish = existingCase.user.language === 'en';
        await tx.userNotification.create({
          data: {
            userId: existingCase.userId,
            supportCaseId: id,
            title: isEnglish ? 'New support reply' : 'Nueva respuesta de soporte',
            body: isEnglish ? `Support replied to case #${id}.` : `Soporte respondió al caso #${id}.`,
          },
        });
      }
      return readCase(tx, id, userId);
    });
  } catch (error) {
    if (error.code !== 'P2002') throw error;
    const supportCase = await readCase(prisma, id, userId);
    const previous = await prisma.supportCaseMessage.findUnique({ where: requestKey, select: { id: true } });
    if (!previous) throw error;
    return supportCase;
  }
}

export async function updateSupportCaseStatus({ id, status }) {
  return prisma.$transaction(async (tx) => {
    const supportCase = await tx.supportCase.findUnique({ where: { id }, select: { status: true } });
    if (!supportCase) throw new SupportCaseError('CASE_NOT_FOUND', 404);
    if (supportCase.status !== status) await tx.supportCase.update({ where: { id }, data: { status } });
    return readCase(tx, id);
  });
}
