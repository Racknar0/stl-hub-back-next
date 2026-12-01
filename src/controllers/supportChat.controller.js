import { getSupportReply } from '../services/supportChat.service.js';
import {
  listSupportChatConversations,
  listSupportChatTurns,
  saveSupportChatTurn,
} from '../services/supportChatHistory.service.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const shortcuts = new Set(['models', 'download', 'premium', 'freebies']);
const isUuid = (value) => typeof value === 'string' && uuid.test(value);

export async function reply(req, res) {
  const { message, locale, topic, sessionId, requestId } = req.body ?? {};
  if (typeof message !== 'string' || !message.trim() || message.length > 500) {
    return res.status(422).json({ error: 'Enter a message of 1 to 500 characters.' });
  }

  if (sessionId === undefined && requestId === undefined) {
    return res.json(getSupportReply(message, locale, topic));
  }
  if (!isUuid(sessionId) || !isUuid(requestId)) {
    return res.status(422).json({ error: 'Invalid chat session or request.' });
  }

  const question = message.trim();
  try {
    const answer = await saveSupportChatTurn({
      sessionId,
      requestId,
      question,
      reply: getSupportReply(question, locale, topic),
      shortcut: shortcuts.has(topic),
    });
    return res.json(answer);
  } catch (error) {
    console.error('Could not save support chat turn:', error.code || error.name);
    return res.status(503).json({ error: 'Chat temporarily unavailable.' });
  }
}

function parseCursor(value) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^\d{1,10}$/.test(value)) return null;
  const number = Number(value);
  return number > 0 && number <= 2147483647 ? number : null;
}

export async function listConversations(req, res) {
  const before = parseCursor(req.query.before);
  if (before === null) return res.status(422).json({ error: 'Invalid cursor.' });

  try {
    return res.json(await listSupportChatConversations(before));
  } catch (error) {
    console.error('Could not list support chats:', error.code || error.name);
    return res.status(500).json({ error: 'Could not load conversations.' });
  }
}

export async function listTurns(req, res) {
  const before = parseCursor(req.query.before);
  const { sessionId } = req.params;
  if (!isUuid(sessionId) || before === null) {
    return res.status(422).json({ error: 'Invalid chat session or cursor.' });
  }

  try {
    return res.json(await listSupportChatTurns(sessionId, before));
  } catch (error) {
    console.error('Could not list support chat turns:', error.code || error.name);
    return res.status(500).json({ error: 'Could not load conversation.' });
  }
}
