import * as room from '../services/liveTranslate.service.js';
import { defaultSlug } from '../services/liveTranslateStore.js';

function respond(handler) {
  return async (req, res) => {
    try {
      const body = await handler(req);
      return res.json(body);
    } catch (error) {
      if (error instanceof room.RoomError) return res.status(error.status).json({ code: error.message });
      console.error('[Live Translate]', error.code ?? error.name);
      return res.status(503).json({ code: 'UNAVAILABLE' });
    }
  };
}

const slug = (req) => req.params.slug ?? defaultSlug;

export const listRooms = respond(() => room.listRooms());
export const addRoom = respond((req) => room.addRoom(req.body?.title, req.body?.password));
export const getSettings = respond((req) => room.getSettings(slug(req)));
export const saveSettings = respond((req) => room.setPassword(slug(req), req.body?.password));
export const saveOpen = respond((req) => room.setOpen(slug(req), req.body?.open));
export const getStatus = respond((req) => room.getStatus(slug(req)));
export const listHistory = respond((req) => room.listHistory(slug(req), req.query.before));
export const getHistory = respond((req) => room.readHistory(slug(req), req.params.session));
export const join = respond((req) => room.join(slug(req), req.body ?? {}, req.ip));
export const poll = respond((req) => room.poll(slug(req), req.get('Authorization'), req.query.after));
export const leave = respond((req) => room.leave(slug(req), req.get('Authorization')));
export const translate = respond((req) => room.translate(slug(req), req.get('Authorization'), req.body ?? {}));
export const sendMessage = respond((req) => room.sendMessage(slug(req), req.get('Authorization'), req.body?.text));
