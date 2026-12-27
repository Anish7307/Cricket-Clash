/** Holds the Socket.IO server and tracks which users are connected. */
let io = null;
const sockets = new Map(); // userId -> Set of socket ids (several tabs are allowed)

export const setIo = server => { io = server; };
export const emitTo = (userId, event, payload) => io?.to(`user:${userId}`).emit(event, payload);
export const broadcast = (event, payload) => io?.emit(event, payload);
export const isOnline = userId => sockets.has(userId);

export function addSocket(userId, socketId) {
  const first = !sockets.has(userId);
  if (first) sockets.set(userId, new Set());
  sockets.get(userId).add(socketId);
  return first;
}

export function removeSocket(userId, socketId) {
  const set = sockets.get(userId);
  if (!set) return false;
  set.delete(socketId);
  if (set.size) return false;
  sockets.delete(userId);
  return true;
}

export const socketsOf = userId => [...(sockets.get(userId) || [])].map(id => io?.sockets.sockets.get(id)).filter(Boolean);
