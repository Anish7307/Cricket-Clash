import { config } from '../config.js';
import { HttpError, logError } from '../lib/errors.js';
import { withLock } from '../lib/lock.js';
import { activeGameOf, createMatch, leave } from './games.js';
import { emitTo, isOnline } from './realtime.js';

// The queue is intentionally in memory: it only describes who is searching right now.
const queue = new Map(); // userId -> { player, socketId, timer }

function remove(userId) {
  const entry = queue.get(userId);
  if (!entry) return false;
  clearTimeout(entry.timer);
  queue.delete(userId);
  return true;
}

export const joinQueue = (player, socketId) => withLock('matchmaking', async () => {
  if (player.guest) throw new HttpError(403, 'Sign in to use Auto Match');
  const active = await activeGameOf(player.id);
  if (active?.status === 'playing') throw new HttpError(409, 'You are already in a match', { activeCode: active.code });
  if (active) await leave(active.code, player.id);

  remove(player.id); // never queue the same account twice
  let opponent = null;
  for (const entry of [...queue.values()]) {
    if (entry.player.id === player.id || !isOnline(entry.player.id)) continue;
    // Someone who joined a manual room while searching is no longer available.
    const busy = await activeGameOf(entry.player.id);
    if (busy && (busy.status === 'playing' || busy.players.length > 1)) { remove(entry.player.id); continue; }
    if (busy) await leave(busy.code, entry.player.id);
    opponent = entry;
    break;
  }
  if (opponent) {
    remove(opponent.player.id);
    const game = await createMatch(opponent.player, player);
    return { status: 'matched', code: game.code };
  }
  const timer = setTimeout(() => {
    if (remove(player.id)) emitTo(player.id, 'queue:timeout', {});
  }, config.queueTimeoutMs);
  queue.set(player.id, { player, socketId, timer });
  return { status: 'searching' };
}).catch(error => { logError('matchmaking')(error.status ? error.message : error); throw error; });

export const leaveQueue = userId => withLock('matchmaking', async () => { remove(userId); });

export const dropSocket = (userId, socketId) => withLock('matchmaking', async () => {
  if (queue.get(userId)?.socketId === socketId) remove(userId);
});

export const inQueue = userId => queue.has(userId);
