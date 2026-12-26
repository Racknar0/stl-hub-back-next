import { getConversationReply, supportChatShortcuts } from '../services/supportChatConversation.service.js';
import {
  findSupportChatReply,
  getSupportChatShortcutStats,
  listSupportChatConversations,
  listRecentSupportChatTurns,
  listSupportChatTurns,
  saveSupportChatTurn,
} from '../services/supportChatHistory.service.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const isUuid = (value) => typeof value === 'string' && uuid.test(value);
const pendingReplies = new Map();

async function answerSessionTurn({ sessionId, requestId, question, locale, topic }) {
  const existing = await findSupportChatReply(sessionId, requestId);
  if (existing) return existing;
  const history = await listRecentSupportChatTurns(sessionId);
  const reply = await getConversationReply(question, locale, topic, history);
  return saveSupportChatTurn({ sessionId, requestId, question, reply, shortcut: supportChatShortcuts.has(topic) });
}

export async function reply(req, res) {
  const { message, locale, topic, sessionId, requestId } = req.body ?? {};
  if (typeof message !== 'string' || !message.trim() || message.length > 500) {
    return res.status(422).json({ error: 'Enter a message of 1 to 500 characters.' });
  }

  const stateless = sessionId === undefined && requestId === undefined;
  if (!stateless && (!isUuid(sessionId) || !isUuid(requestId))) {
    return res.status(422).json({ error: 'Invalid chat session or request.' });
  }

  const question = message.trim();
  try {
    if (stateless) return res.json(await getConversationReply(question, locale, topic));
    const key = `${sessionId.toLowerCase()}:${requestId.toLowerCase()}`;
    if (!pendingReplies.has(key)) {
      const pending = answerSessionTurn({ sessionId, requestId, question, locale, topic })
        .finally(() => pendingReplies.delete(key));
      pendingReplies.set(key, pending);
    }
    return res.json(await pendingReplies.get(key));
  } catch (error) {
    console.error('Could not answer support chat turn:', error.code || error.name);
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
    const includeShortcuts = req.query.all === '1';
    const page = await listSupportChatConversations(before, { includeShortcuts });
    // Los conteos de atajos solo en la primera página
    if (!before) page.shortcutStats = await getSupportChatShortcutStats();
    return res.json(page);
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
