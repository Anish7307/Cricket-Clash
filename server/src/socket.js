import { identify } from './lib/auth.js';
import { HttpError, logError } from './lib/errors.js';
import { RuleError } from './game/engine.js';
import { addSocket, removeSocket, broadcast } from './services/realtime.js';
import * as games from './services/games.js';
import * as queue from './services/matchmaking.js';
import * as chat from './services/chat.js';

export function registerSockets(io) {
  io.use(async (socket, next) => {
    try {
      socket.data.token = socket.handshake.auth?.token;
      socket.data.player = await identify(socket.data.token);
      next();
    } catch (error) {
      if (!error.status) logError('socket auth')(error);
      next(new Error('Unauthorized'));
    }
  });

  io.on('connection', socket => {
    const { id } = socket.data.player;
    socket.join(`user:${id}`);
    const cameOnline = addSocket(id, socket.id);
    if (cameOnline) {
      if (!socket.data.player.guest) broadcast('presence:update', { playerId: id, online: true });
      games.onOnline(id).catch(logError('reconnect'));
    }

    /** Every event re-checks the token, and failures go back to the caller instead of vanishing. */
    let windowStart = Date.now(), count = 0; // flood guard: 60 events per 10 seconds per connection
    const on = (event, handler) => socket.on(event, async (payload, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      if (Date.now() - windowStart > 10_000) { windowStart = Date.now(); count = 0; }
      if (++count > 60) return reply({ ok: false, error: 'Too many actions. Wait a few seconds.' });
      try {
        const player = await identify(socket.data.token);
        if (player.guest) player.country = socket.data.player.country;
        reply({ ok: true, data: await handler(payload || {}, player) });
      } catch (error) {
        const expected = error instanceof HttpError || error instanceof RuleError;
        if (!expected) logError(event)(error);
        reply({ ok: false, error: expected ? error.message : 'Something went wrong', ...(error.data || {}) });
      }
    });

    on('game:sync', async ({ code }, p) => games.view(await games.memberGame(code, p.id), p.id));
    on('game:select', ({ code, category, round }, p) => games.act(p.id, code, 'select', { category, round }));
    on('game:confirm', ({ code, round }, p) => games.act(p.id, code, 'confirm', { round }));
    on('game:next', ({ code, round }, p) => games.act(p.id, code, 'next', { round }));
    on('queue:join', (_, p) => queue.joinQueue(p, socket.id));
    on('queue:leave', (_, p) => queue.leaveQueue(p.id));
    on('chat:room', (payload, p) => chat.sendMatchMessage(p, payload));
    on('chat:viewing', async ({ peerId }, p) => {
      socket.data.viewing = typeof peerId === 'string' ? peerId : null;
      if (socket.data.viewing && !p.guest) await chat.markThreadRead(p.id, socket.data.viewing);
    });

    socket.on('disconnect', () => {
      queue.dropSocket(id, socket.id).catch(logError('queue'));
      if (removeSocket(id, socket.id)) {
        if (!socket.data.player.guest) broadcast('presence:update', { playerId: id, online: false });
        games.onOffline(id);
      }
    });
  });
}
