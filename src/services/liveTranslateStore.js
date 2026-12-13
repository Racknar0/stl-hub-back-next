import { randomBytes, randomUUID } from 'node:crypto';
import { appendFile, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const defaultSlug = 'talk-with-kraspa';
const defaultTitle = 'Talk with Kraspa';
const data = fileURLToPath(new URL('../../data/', import.meta.url));
const roomDirectory = path.join(data, 'live-translate', 'rooms');
const historyDirectory = path.join(data, 'live-translate', 'history');
const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const sessionPattern = /^\d{13}-[0-9a-f-]{36}$/;

export class RoomError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
  }
}

function roomFile(slug) {
  if (typeof slug !== 'string' || slug.length > 63 || !slugPattern.test(slug)) throw new RoomError(404, 'ROOM_NOT_FOUND');
  return slug === defaultSlug ? path.join(data, 'live-translate.json') : path.join(roomDirectory, `${slug}.json`);
}

export async function readRoom(slug) {
  let settings;
  try {
    settings = JSON.parse(await readFile(roomFile(slug), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (slug !== defaultSlug) throw new RoomError(404, 'ROOM_NOT_FOUND');
    settings = {};
  }
  return {
    ...settings,
    slug,
    title: settings.title || defaultTitle,
    open: Boolean(settings.hash && settings.open !== false),
  };
}

export function publicRoom({ slug, title, open, hash }) {
  return { slug, title, open, configured: Boolean(hash) };
}

export async function listRooms() {
  const names = await readdir(roomDirectory).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const slugs = names.filter((name) => name.endsWith('.json')).map((name) => name.slice(0, -5));
  const rooms = await Promise.all([defaultSlug, ...slugs].map(readRoom));
  return rooms.map(publicRoom);
}

export async function createRoom(title, passwordHash) {
  const name = typeof title === 'string' ? title.trim() : '';
  if (name.length < 2 || name.length > 70) throw new RoomError(422, 'INVALID_TITLE');
  const prefix = name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9\s-]/g, '').replace(/[\s-]+/g, '-')
    .slice(0, 44).replace(/^-|-$/g, '') || 'room';
  const slug = `${prefix}-${randomBytes(6).toString('hex')}`;
  const room = { title: name, slug, open: true, ...passwordHash };
  await writeRoom(room);
  return publicRoom(room);
}

export async function writeRoom(room) {
  const file = roomFile(room.slug);
  const temporary = file.replace(/\.json$/, `.${randomUUID()}.tmp`);
  await mkdir(path.dirname(file), { recursive: true });
  try {
    await writeFile(temporary, JSON.stringify(room), { mode: 0o600, flush: true });
    await rename(temporary, file);
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

export async function saveCaption(slug, session, caption) {
  const directory = path.join(historyDirectory, slug);
  await mkdir(directory, { recursive: true });
  await appendFile(path.join(directory, `${session}.jsonl`), `${JSON.stringify(caption)}\n`, { mode: 0o600, flush: true });
}

export async function listHistory(slug, before) {
  await readRoom(slug);
  if (before !== undefined && (typeof before !== 'string' || !sessionPattern.test(before))) throw new RoomError(422, 'INVALID_CURSOR');
  const names = await readdir(path.join(historyDirectory, slug)).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const sessions = names.filter((name) => name.endsWith('.jsonl')).map((name) => name.slice(0, -6))
    .filter((id) => sessionPattern.test(id) && (!before || id < before)).sort().reverse().slice(0, 26);
  return {
    sessions: sessions.slice(0, 25).map((id) => ({ id, startedAt: Number(id.slice(0, 13)) })),
    next: sessions.length > 25 ? sessions[24] : null,
  };
}

export async function readHistory(slug, session) {
  await readRoom(slug);
  if (typeof session !== 'string' || !sessionPattern.test(session)) throw new RoomError(404, 'HISTORY_NOT_FOUND');
  try {
    const content = await readFile(path.join(historyDirectory, slug, `${session}.jsonl`), 'utf8');
    // Solo las líneas completas cuentan como subtítulos guardados.
    const lines = content.split('\n');
    lines.pop();
    return { captions: lines.filter(Boolean).map((line) => JSON.parse(line)) };
  } catch (error) {
    if (error.code === 'ENOENT') throw new RoomError(404, 'HISTORY_NOT_FOUND');
    throw error;
  }
}
