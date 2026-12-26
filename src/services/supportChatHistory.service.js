import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();
const replyFields = { answer: true, locale: true, responseTopic: true, resultData: true };
const conversationPageSize = 25;
const turnPageSize = 50;

function toReply(turn) {
  return { text: turn.answer, locale: turn.locale, topic: turn.responseTopic, ...turn.resultData };
}

export async function findSupportChatReply(sessionId, requestId) {
  const turn = await prisma.supportChatTurn.findUnique({
    where: { sessionId_requestId: { sessionId, requestId } },
    select: replyFields,
  });
  return turn ? toReply(turn) : null;
}

export async function listRecentSupportChatTurns(sessionId) {
  const turns = await prisma.supportChatTurn.findMany({
    where: { sessionId },
    orderBy: { id: 'desc' },
    take: 10,
    select: { question: true, ...replyFields },
  });
  return turns.reverse();
}

export async function saveSupportChatTurn({ sessionId, requestId, question, reply, shortcut }) {
  const key = { sessionId_requestId: { sessionId, requestId } };
  const { text, locale, topic, ...resultData } = reply;
  let turn;
  try {
    turn = await prisma.supportChatTurn.create({
      data: { sessionId, requestId, question, answer: text, locale, responseTopic: topic, shortcut, resultData },
      select: replyFields,
    });
  } catch (error) {
    if (error.code !== 'P2002') throw error;
    turn = await prisma.supportChatTurn.findUniqueOrThrow({ where: key, select: replyFields });
  }
  return toReply(turn);
}

// Por defecto solo salen las conversaciones con al menos una pregunta escrita: los clics sueltos en
// atajos ("Ver planes Premium"…) llenaban la lista y se resumen aparte en shortcutStats.
export async function listSupportChatConversations(before, { includeShortcuts = false } = {}) {
  const groups = await prisma.supportChatTurn.groupBy({
    by: ['sessionId'],
    where: includeShortcuts ? undefined : { shortcut: false },
    _count: { _all: true },
    _max: { id: true },
    having: before ? { id: { _max: { lt: before } } } : undefined,
    orderBy: { _max: { id: 'desc' } },
    take: conversationPageSize + 1,
  });
  const page = groups.slice(0, conversationPageSize);
  // El total de mensajes cuenta también los atajos de esas conversaciones
  const totals = includeShortcuts || !page.length ? null : await prisma.supportChatTurn.groupBy({
    by: ['sessionId'],
    where: { sessionId: { in: page.map((group) => group.sessionId) } },
    _count: { _all: true },
  });
  const totalBySession = new Map((totals || []).map((group) => [group.sessionId, group._count._all]));
  const previews = await prisma.supportChatTurn.findMany({
    where: { id: { in: page.map((group) => group._max.id) } },
    select: { id: true, question: true, locale: true, createdAt: true },
  });
  const byId = new Map(previews.map((turn) => [turn.id, turn]));
  return {
    items: page.map((group) => ({
      sessionId: group.sessionId,
      turnCount: totalBySession.get(group.sessionId) ?? group._count._all,
      ...byId.get(group._max.id),
    })),
    nextCursor: groups.length > conversationPageSize ? page.at(-1)._max.id : null,
  };
}

export async function listSupportChatTurns(sessionId, before) {
  const turns = await prisma.supportChatTurn.findMany({
    where: { sessionId, id: before ? { lt: before } : undefined },
    orderBy: { id: 'desc' },
    take: turnPageSize + 1,
    select: { id: true, question: true, ...replyFields, shortcut: true, createdAt: true },
  });
  const page = turns.slice(0, turnPageSize);
  return {
    nextCursor: turns.length > turnPageSize ? page.at(-1).id : null,
    items: page.reverse(),
  };
}

// Clics en atajos agrupados por tema: total y últimos 7 días
export async function getSupportChatShortcutStats() {
  const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const [total, recent] = await Promise.all([
    prisma.supportChatTurn.groupBy({ by: ['responseTopic'], where: { shortcut: true }, _count: { _all: true } }),
    prisma.supportChatTurn.groupBy({ by: ['responseTopic'], where: { shortcut: true, createdAt: { gte: since } }, _count: { _all: true } }),
  ]);
  const recentByTopic = new Map(recent.map((row) => [row.responseTopic, row._count._all]));
  return total
    .map((row) => ({ topic: row.responseTopic || 'other', total: row._count._all, last7Days: recentByTopic.get(row.responseTopic) || 0 }))
    .sort((a, b) => b.total - a.total);
}
