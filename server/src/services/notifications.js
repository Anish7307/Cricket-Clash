import { Notification } from '../db.js';
import { emitTo } from './realtime.js';

export const serialize = n => ({
  id: String(n._id), type: n.type, title: n.title, body: n.body, actor: n.actor, data: n.data || {},
  read: !!n.readAt, createdAt: n.createdAt
});

export const unreadCount = userId => Notification.countDocuments({ userId, readAt: null });

/**
 * Stores and pushes a notification. `dedupeKey` is unique per user, so the same event
 * is never shown twice. Guests have no history, so they only get the live pop-up.
 */
export async function notify(userId, { type, title, body, actor = null, data = {}, dedupeKey }) {
  if (userId.startsWith('GUEST-')) {
    emitTo(userId, 'notification:new', { notification: { id: dedupeKey, type, title, body, actor, data, read: true, createdAt: new Date() }, unread: 0 });
    return;
  }
  const result = await Notification.updateOne(
    { userId, dedupeKey },
    { $setOnInsert: { userId, dedupeKey, type, title, body, actor, data, createdAt: new Date(), readAt: null } },
    { upsert: true }
  );
  if (!result.upsertedCount) return;
  const doc = await Notification.findOne({ userId, dedupeKey });
  emitTo(userId, 'notification:new', { notification: serialize(doc), unread: await unreadCount(userId) });
}

export async function markRead(userId, filter) {
  await Notification.updateMany({ ...filter, userId, readAt: null }, { readAt: new Date() });
  const unread = await unreadCount(userId);
  emitTo(userId, 'notification:sync', { unread });
  return unread;
}
