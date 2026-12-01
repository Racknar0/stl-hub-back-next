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

export async function listSupportChatConversations(before) {
  const groups = await prisma.supportChatTurn.groupBy({
    by: ['sessionId'],
    _count: { _all: true },
    _max: { id: true },
    having: before ? { id: { _max: { lt: before } } } : undefined,
    orderBy: { _max: { id: 'desc' } },
    take: conversationPageSize + 1,
  });
  const page = groups.slice(0, conversationPageSize);
  const previews = await prisma.supportChatTurn.findMany({
    where: { id: { in: page.map((group) => group._max.id) } },
    select: { id: true, question: true, locale: true, createdAt: true },
  });
  const byId = new Map(previews.map((turn) => [turn.id, turn]));
  return {
    items: page.map((group) => ({
      sessionId: group.sessionId,
      turnCount: group._count._all,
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
