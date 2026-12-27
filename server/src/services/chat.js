import { Message, RoomMessage, User } from '../db.js';
import { HttpError } from '../lib/errors.js';
import { str } from '../lib/util.js';
import { emitTo, socketsOf, isOnline } from './realtime.js';
import { notify, markRead } from './notifications.js';
import { memberGame } from './games.js';

export const serializeDm = m => ({
  id: String(m._id), from: m.from, to: m.to, text: m.text, clientId: m.clientId, createdAt: m.createdAt, readAt: m.readAt
});

async function peerOf(me, peerId) {
  if (peerId === me) throw new HttpError(400, 'You cannot message yourself');
  const peer = await User.findOne({ playerId: String(peerId) });
  if (!peer) throw new HttpError(404, 'Player not found');
  return peer;
}

const publicPeer = u => ({ playerId: u.playerId, name: u.name, country: u.country, avatar: u.avatar || '', online: isOnline(u.playerId) });

const isViewing = (userId, peerId) => socketsOf(userId).some(s => s.data.viewing === peerId);

export async function conversations(me) {
  const rows = await Message.aggregate([
    { $match: { $or: [{ from: me }, { to: me }] } },
    { $sort: { createdAt: -1 } },
    { $group: {
      _id: { $cond: [{ $eq: ['$from', me] }, '$to', '$from'] },
      last: { $first: '$$ROOT' },
      unread: { $sum: { $cond: [{ $and: [{ $eq: ['$to', me] }, { $eq: ['$readAt', null] }] }, 1, 0] } }
    } },
    { $sort: { 'last.createdAt': -1 } },
    { $limit: 100 }
  ]);
  const users = await User.find({ playerId: { $in: rows.map(r => r._id) } });
  const byId = new Map(users.map(u => [u.playerId, u]));
  return rows.filter(r => byId.has(r._id)).map(r => ({ peer: publicPeer(byId.get(r._id)), last: serializeDm(r.last), unread: r.unread }));
}

export async function thread(me, peerId) {
  const peer = await peerOf(me, peerId);
  const list = await Message.find({ $or: [{ from: me, to: peerId }, { from: peerId, to: me }] }).sort({ createdAt: -1 }).limit(200);
  return { peer: publicPeer(peer), messages: list.reverse().map(serializeDm) };
}

export async function sendDm(sender, peerId, body) {
  const text = str(body?.text, 2000);
  if (!text || text.length > 1000) throw new HttpError(400, 'Message must be 1–1000 characters');
  await peerOf(sender.id, peerId);
  const clientId = str(body?.clientId, 64) || undefined;
  const seen = isViewing(peerId, sender.id);
  let doc;
  try {
    doc = await Message.create({ from: sender.id, to: peerId, text, clientId, readAt: seen ? new Date() : null });
  } catch (error) {
    if (error.code !== 11000) throw error;
    return serializeDm(await Message.findOne({ from: sender.id, clientId })); // a retried or double send
  }
  const message = serializeDm(doc);
  emitTo(peerId, 'chat:dm', message);
  emitTo(sender.id, 'chat:dm', message);
  if (!seen) {
    await notify(peerId, {
      type: 'message', title: `New message from ${sender.name}`, body: text.length > 80 ? `${text.slice(0, 77)}…` : text,
      actor: { id: sender.id, name: sender.name, avatar: sender.avatar }, data: { peerId: sender.id }, dedupeKey: `msg:${doc._id}`
    });
  }
  return message;
}

export async function markThreadRead(me, peerId) {
  const at = new Date();
  const result = await Message.updateMany({ from: peerId, to: me, readAt: null }, { readAt: at });
  if (result.modifiedCount) {
    emitTo(peerId, 'chat:read', { by: me, at });
    emitTo(me, 'chat:unread-changed', {});
  }
  await markRead(me, { type: 'message', 'data.peerId': peerId });
}

/* ---------- match chat: participants only ---------- */

const serializeRoom = m => ({ id: String(m._id), code: m.code, playerId: m.playerId, name: m.name, text: m.text, clientId: m.clientId, createdAt: m.createdAt });

export async function matchMessages(playerId, code) {
  const game = await memberGame(code, playerId);
  const list = await RoomMessage.find({ gameId: String(game._id) }).sort({ createdAt: -1 }).limit(200);
  return list.reverse().map(serializeRoom);
}

export async function sendMatchMessage(player, body) {
  const game = await memberGame(body?.code, player.id);
  if (game.status === 'abandoned') throw new HttpError(409, 'This room is closed');
  const text = str(body?.text, 1000);
  if (!text || text.length > 500) throw new HttpError(400, 'Message must be 1–500 characters');
  const clientId = str(body?.clientId, 64) || undefined;
  const gameId = String(game._id);
  let doc;
  try {
    doc = await RoomMessage.create({ gameId, code: game.code, playerId: player.id, name: player.name, text, clientId });
  } catch (error) {
    if (error.code !== 11000) throw error;
    return serializeRoom(await RoomMessage.findOne({ gameId, playerId: player.id, clientId }));
  }
  const message = serializeRoom(doc);
  game.players.forEach(p => emitTo(p.id, 'chat:room', message));
  return message;
}
