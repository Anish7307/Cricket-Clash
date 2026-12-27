/* Integration test: needs a disposable MongoDB. It drops that database before running.
   TEST_MONGODB_URI=mongodb://127.0.0.1:27017/cta-test npm test */
import test from 'node:test';
import assert from 'node:assert/strict';
import { io as connect } from 'socket.io-client';

const uri = process.env.TEST_MONGODB_URI;

test('full two-player flow over HTTP and Socket.IO', { skip: !uri && 'set TEST_MONGODB_URI to run' }, async t => {
  Object.assign(process.env, {
    MONGODB_URI: uri, JWT_SECRET: 'test-secret', DISCONNECT_GRACE_MS: '150', DISCONNECT_FORFEIT_MS: '1500',
    REVEAL_MS: '20000', AUTO_REVEAL_MS: '2000', AUTH_LIMIT_PER_MINUTE: '1000'
  });
  const mongoose = (await import('mongoose')).default;
  const { connectDb, Match, Game, User, Notification } = await import('../src/db.js');
  const { createServer } = await import('../src/app.js');
  await connectDb();
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  await connectDb();
  const { server, io } = createServer();
  await new Promise(resolve => server.listen(0, resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const clients = [];
  t.after(async () => {
    clients.forEach(c => c.disconnect());
    await new Promise(r => setTimeout(r, 2200));
    io.close();
    await mongoose.disconnect();
  });

  const call = async (path, { token, body, method } = {}) => {
    const res = await fetch(`${base}/api${path}`, {
      method: method || (body ? 'POST' : 'GET'),
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
      body: body && JSON.stringify(body)
    });
    return { status: res.status, body: await res.json() };
  };
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const register = async name => (await call('/auth/register', { body: { name, email: `${name}@t.io`, password: 'password123', country: 'India' } })).body;

  async function client(token) {
    const socket = connect(base, { auth: { token }, transports: ['websocket'], forceNew: true, reconnection: false });
    clients.push(socket);
    socket.log = [];
    socket.onAny((event, payload) => socket.log.push([event, payload]));
    await new Promise((res, rej) => { socket.on('connect', res); socket.on('connect_error', rej); });
    socket.ask = (event, payload = {}) => socket.timeout(3000).emitWithAck(event, payload);
    socket.waitFor = async (event, match = () => true) => {
      for (let i = 0; i < 200; i++) {
        const hit = socket.log.find(([e, p]) => e === event && match(p));
        if (hit) return hit[1];
        await sleep(20);
      }
      throw new Error(`timed out waiting for ${event}`);
    };
    return socket;
  }

  const A = await register('alice'), B = await register('bobby'), C = await register('carol');
  const a = await client(A.token), b = await client(B.token), c = await client(C.token);
  const aId = A.user.playerId, bId = B.user.playerId;

  await t.test('private message is delivered, notified once, and read', async () => {
    const body = { text: 'Ready for a match?', clientId: 'm1' };
    await Promise.all([call(`/chat/${bId}`, { token: A.token, body }), call(`/chat/${bId}`, { token: A.token, body })]);
    const n = await b.waitFor('notification:new');
    assert.equal(n.notification.actor.name, 'alice');
    assert.equal(n.notification.data.peerId, aId);
    assert.equal((await call('/notifications', { token: B.token })).body.unread, 1);
    assert.equal((await call('/conversations', { token: B.token })).body[0].unread, 1);
    await b.ask('chat:viewing', { peerId: aId });
    await a.waitFor('chat:read', p => p.by === bId);
    assert.equal((await call('/notifications', { token: B.token })).body.unread, 0);
    await call(`/chat/${bId}`, { token: A.token, body: { text: 'seen live', clientId: 'm2' } });
    assert.equal((await call('/notifications', { token: B.token })).body.unread, 0, 'no notification while viewing');
    assert.equal((await call(`/chat/${bId}`, { token: C.token })).body.messages.length, 0, 'third user sees nothing of A↔B');
    await b.ask('chat:viewing', { peerId: null });
  });

  let code;
  await t.test('auto match pairs two different users only', async () => {
    assert.equal((await a.ask('queue:join')).data.status, 'searching');
    assert.equal((await a.ask('queue:join')).data.status, 'searching', 'same user is never matched with itself');
    const joined = await b.ask('queue:join');
    assert.equal(joined.data.status, 'matched');
    code = joined.data.code;
    assert.equal((await a.waitFor('queue:matched')).code, code);
    assert.equal(await Game.countDocuments({ status: 'playing' }), 1);
    assert.equal((await a.ask('queue:join')).ok, false, 'cannot queue during a match');
  });

  await t.test('category is visible to the opponent, hidden card is not', async () => {
    const before = (await a.ask('game:sync', { code })).data;
    assert.equal(before.turn, aId);
    const early = await b.ask('game:select', { code, category: 'runs', round: 0 });
    assert.match(early.error, /not your turn/);
    b.log.length = 0;
    const [one, two] = await Promise.all([
      a.ask('game:select', { code, category: 'battingAverage', round: 0 }),
      a.ask('game:select', { code, category: 'battingAverage', round: 0 })
    ]);
    assert.deepEqual([one.ok, two.ok].sort(), [false, true], 'double click counts once');
    const seen = await b.waitFor('game:state', s => s.selection);
    assert.equal(seen.selection.category, 'battingAverage');
    assert.equal(seen.reveal, null);
    const names = JSON.stringify(seen);
    assert.ok(!names.includes(before.myCard.name), "A's card name is absent from B's data");
  });

  await t.test('unauthorized users are refused', async () => {
    assert.equal((await c.ask('game:sync', { code })).ok, false);
    assert.equal((await c.ask('game:confirm', { code, round: 0 })).ok, false);
    assert.equal((await c.ask('chat:room', { code, text: 'intruder' })).ok, false);
    assert.equal((await call(`/games/${code}`, { token: C.token })).status, 403);
    assert.equal((await call(`/rooms/${code}/messages`, { token: C.token })).status, 403);
    assert.equal((await call(`/rooms/${code}/join`, { token: C.token, body: {} })).status, 409);
    assert.equal((await call('/notifications', {})).status, 401);
    await assert.rejects(client('garbage'));
    assert.equal((await call('/auth/login', { body: { email: { $ne: null }, password: 'x' } })).status, 401);
  });

  await t.test('reveal happens after both submit, winner collects cards', async () => {
    const res = await b.ask('game:confirm', { code, round: 0 });
    assert.ok(res.ok, res.error);
    const { reveal, players } = res.data;
    const [va, vb] = reveal.cards.map(card => card.battingAverage);
    assert.equal(reveal.winner, va === vb ? null : va > vb ? aId : bId);
    const counts = Object.fromEntries(players.map(p => [p.id, p.cards]));
    if (reveal.winner) assert.equal(counts[reveal.winner], 6);
    const sa = await a.waitFor('game:state', s => s.reveal);
    assert.deepEqual(sa.reveal.cards, reveal.cards);
    assert.equal((await a.ask('game:select', { code, category: 'runs', round: 1 })).ok, false, 'no next round yet');
    await a.ask('game:next', { code, round: 0 });
    const next = await b.ask('game:next', { code, round: 0 });
    assert.equal(next.data.round, 1);
    assert.equal(next.data.turn, bId);
  });

  await t.test('match chat persists and de-duplicates', async () => {
    await a.ask('chat:room', { code, text: 'good luck', clientId: 'r1' });
    await a.ask('chat:room', { code, text: 'good luck', clientId: 'r1' });
    await b.waitFor('chat:room');
    const history = (await call(`/rooms/${code}/messages`, { token: B.token })).body;
    assert.equal(history.length, 1);
    assert.equal(history[0].name, 'alice');
  });

  await t.test('disconnect and reconnect are announced, state survives', async () => {
    a.log.length = 0;
    b.disconnect();
    await a.waitFor('notification:new', p => p.notification.type === 'opponent_disconnected');
    const b2 = await client(B.token);
    await a.waitFor('notification:new', p => p.notification.type === 'opponent_reconnected');
    const state = (await b2.ask('game:sync', { code })).data;
    assert.equal(state.round, 1);
    assert.equal(state.status, 'playing');
    let guard = 0, s = state;
    while (s.status === 'playing' && guard++ < 40) {
      if (s.phase === 'reveal') {
        await a.ask('game:next', { code, round: s.round });
        s = (await b2.ask('game:next', { code, round: s.round })).data;
        continue;
      }
      const [first, second] = s.turn === aId ? [a, b2] : [b2, a];
      await first.ask('game:select', { code, category: 'strikeRate', round: s.round });
      s = (await second.ask('game:confirm', { code, round: s.round })).data;
      assert.equal(s.players[0].cards + s.players[1].cards + s.pot, 10, 'no card is lost');
    }
    assert.equal(s.status, 'completed');
  });

  await t.test('result is saved once with points and notifications', async () => {
    await sleep(200);
    assert.equal(await Match.countDocuments(), 1);
    const match = await Match.findOne();
    const users = await User.find({ playerId: { $in: [aId, bId] } });
    assert.ok(users.every(u => u.played === 1));
    if (match.winner) assert.equal(users.find(u => u.playerId === match.winner).points, 10);
    assert.equal(await Notification.countDocuments({ type: 'match_result' }), 2);
    assert.equal((await call('/history', { token: A.token })).body.length, 1);
    assert.equal((await call('/history', { token: C.token })).body.length, 0);
  });

  await t.test('manual rooms, invitations, queue cancel and abandoned-match forfeit', async () => {
    const a3 = await client(A.token), b3 = await client(B.token);
    await a3.ask('queue:join');
    await a3.ask('queue:leave');
    assert.equal((await b3.ask('queue:join')).data.status, 'searching', 'cancelled player is not matched');
    b3.disconnect();
    await sleep(100);
    assert.equal((await a3.ask('queue:join')).data.status, 'searching', 'disconnected player is removed');
    await a3.ask('queue:leave');
    const b4 = await client(B.token);
    const room = (await call(`/invites/${bId}`, { token: A.token, method: 'POST' })).body;
    await b4.waitFor('notification:new', p => p.notification.type === 'match_invite');
    assert.equal((await call(`/rooms/${room.code}/join`, { token: B.token, body: {} })).status, 200);
    await a3.waitFor('notification:new', p => p.notification.type === 'player_joined');
    assert.equal((await call(`/rooms/${room.code}/start`, { token: B.token, body: {} })).status, 403);
    assert.equal((await call(`/rooms/${room.code}/start`, { token: A.token, body: {} })).status, 200);
    b4.disconnect(); b.disconnect();
    clients.filter(x => x !== a3 && x !== a && x !== c).forEach(x => x.disconnect());
    const ended = await a3.waitFor('game:state', s => s.code === room.code && s.status === 'completed');
    assert.equal(ended.winner, aId);
    assert.equal(ended.endReason, 'disconnect');
  });

  await t.test('cards flip by themselves after a category is picked, then the next round starts', async () => {
    const host = await client(A.token), rival = await client(B.token);
    const room = (await call('/rooms', { token: A.token, body: { cardCount: 10 } })).body;
    await call(`/rooms/${room.code}/join`, { token: B.token, body: {} });
    await call(`/rooms/${room.code}/start`, { token: A.token, body: {} });
    await host.ask('game:select', { code: room.code, category: 'runs', round: 0 });
    const shown = await rival.waitFor('game:state', s => s.code === room.code && s.phase === 'reveal');
    assert.equal(shown.reveal.cards.length, 2);
    await host.ask('game:next', { code: room.code, round: 0 });
    await rival.ask('game:next', { code: room.code, round: 0 });
    await call(`/rooms/${room.code}/leave`, { token: A.token, method: 'POST' });
  });

  await t.test('guests cannot use account features; search input is escaped', async () => {
    const guest = (await call('/auth/guest', { body: { name: 'Visitor' } })).body;
    assert.equal((await call('/users', { token: guest.token })).status, 403);
    const g = await client(guest.token);
    assert.equal((await g.ask('queue:join')).ok, false);
    const list = (await call('/users?q=(', { token: A.token })).body;
    assert.equal(list.total, 0);
    assert.equal((await call('/users', { token: A.token })).body.total, 3);
  });
});
