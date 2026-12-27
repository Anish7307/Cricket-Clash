import { v4 as uuid } from 'uuid';
import { config } from '../config.js';
import { Game, Match, Player, User } from '../db.js';
import { HttpError, logError } from '../lib/errors.js';
import { withLock } from '../lib/lock.js';
import * as engine from '../game/engine.js';
import { emitTo, isOnline } from './realtime.js';
import { notify } from './notifications.js';

const ACTIVE = ['waiting', 'playing'];
const person = p => ({ id: p.id, name: p.name, country: p.country, guest: p.guest, avatar: p.avatar || '' });
const actorOf = p => ({ id: p.id, name: p.name, avatar: p.avatar || '' });

const revealTimers = new Map();

/* The card catalogue rarely changes, so match starts share one short-lived copy. */
let cached = null;
async function loadCatalogue() {
  if (!cached || Date.now() - cached.at > 60_000) {
    cached = { at: Date.now(), list: await Player.find().select('-_id -__v').lean() };
  }
  return cached.list;
}
const presenceTimers = new Map(); // userId -> timeout
const announcedAway = new Map(); // userId -> { gameId, at }

export function view(game, playerId) {
  const state = engine.viewFor(game, playerId);
  state.players = state.players.map(p => ({ ...p, online: isOnline(p.id) }));
  return state;
}

const push = game => game.players.forEach(p => emitTo(p.id, 'game:state', view(game, p.id)));

async function save(game) {
  game.version += 1;
  ['players', 'hands', 'pot', 'scores', 'selection', 'submitted', 'reveal', 'nextReady', 'rounds'].forEach(k => game.markModified(k));
  await game.save();
}

export const activeGameOf = playerId => Game.findOne({ 'players.id': playerId, status: { $in: ACTIVE } }).sort({ updatedAt: -1 });

/** Finds a game and proves the caller is in it. */
export async function memberGame(code, playerId) {
  const game = await Game.findOne({ code: String(code || '').toUpperCase() });
  if (!game) throw new HttpError(404, 'Match not found');
  if (!game.players.some(p => p.id === playerId)) throw new HttpError(403, 'You are not part of this match');
  return game;
}

/** A player can only be in one game. An unstarted room is left automatically; a live match blocks. */
async function freeUp(playerId, keepCode) {
  const current = await Game.find({ 'players.id': playerId, status: { $in: ACTIVE } });
  const live = current.find(g => g.status === 'playing');
  if (live && live.code !== keepCode) throw new HttpError(409, 'Finish or leave your current match first', { activeCode: live.code });
  for (const g of current) if (g.status === 'waiting' && g.code !== keepCode) await leave(g.code, playerId);
}

export function parseCardCount(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 2 || n > 25) throw new HttpError(400, 'Card count must be a whole number from 2 to 25');
  return n;
}

async function newGame(fields) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return await Game.create({ code: uuid().slice(0, 6).toUpperCase(), ...fields });
    } catch (error) {
      if (error.code !== 11000) throw error;
    }
  }
  throw new HttpError(503, 'Could not create a room, please try again');
}

export const createRoom = (player, { cardCount = 10, visibility = 'private' }) => withLock(`user:${player.id}`, async () => {
  const count = parseCardCount(cardCount);
  await freeUp(player.id);
  return newGame({ host: player.id, players: [person(player)], cardCount: count, visibility: visibility === 'public' ? 'public' : 'private' });
});

export const joinRoom = (player, rawCode) => withLock(`user:${player.id}`, async () => {
  const code = String(rawCode || '').toUpperCase();
  await freeUp(player.id, code);
  return withLock(`game:${code}`, async () => {
    const game = await Game.findOne({ code });
    if (!game) throw new HttpError(404, 'Room not found');
    if (game.players.some(p => p.id === player.id)) return game; // rejoin after refresh
    if (game.status !== 'waiting') throw new HttpError(409, 'This room is no longer open');
    if (game.players.length >= 2) throw new HttpError(409, 'Room is full');
    game.players = [...game.players, person(player)];
    await save(game);
    push(game);
    await notify(game.host, {
      type: 'player_joined', title: 'A player joined your room', body: `${player.name} joined room ${code}`,
      actor: actorOf(player), data: { code }, dedupeKey: `joined:${game._id}:${player.id}`
    });
    return game;
  });
});

export async function startMatch(player, code) {
  const catalogue = await loadCatalogue();
  return withLock(`game:${String(code).toUpperCase()}`, async () => {
    const game = await memberGame(code, player.id);
    if (game.host !== player.id) throw new HttpError(403, 'Only the host can start');
    if (game.status !== 'waiting') throw new HttpError(409, 'Match already started');
    if (game.players.length !== 2) throw new HttpError(400, 'Two players are required');
    engine.deal(catalogue, game);
    await save(game);
    push(game);
    return game;
  });
}

/** Used by Auto Match: the player who waited longest chooses first. */
export async function createMatch(first, second, cardCount = 10) {
  const catalogue = await loadCatalogue();
  const game = await newGame({ host: first.id, players: [person(first), person(second)], cardCount, source: 'auto', status: 'playing' });
  engine.deal(catalogue, game);
  await save(game);
  for (const [me, other] of [[first, second], [second, first]]) {
    emitTo(me.id, 'queue:matched', { code: game.code });
    emitTo(me.id, 'game:state', view(game, me.id));
    await notify(me.id, {
      type: 'match_found', title: 'Match found', body: `You are playing ${other.name}`,
      actor: actorOf(other), data: { code: game.code }, dedupeKey: `found:${game._id}`
    });
  }
  return game;
}

/** Saves the finished match once and updates both players' records. */
async function record(game) {
  if (game.status !== 'completed' || game.recorded) return;
  await Match.updateOne(
    { gameId: String(game._id) },
    { $setOnInsert: {
      gameId: String(game._id), roomCode: game.code, players: game.players, winner: game.winner,
      score: game.players.map((p, i) => ({ id: p.id, score: game.scores[p.id] || 0, cards: game.hands[i].length })),
      rounds: game.rounds, endReason: game.endReason, createdAt: new Date()
    } },
    { upsert: true }
  );
  game.recorded = true;
  await game.save();
  for (const p of game.players) {
    if (!p.guest) {
      const u = await User.findOne({ playerId: p.id });
      if (u) {
        u.played++;
        if (!game.winner) {
          u.draws++;
          u.streak = 0;
          u.claimedMilestones = [];
        } else if (game.winner === p.id) {
          u.wins++;
          u.points += 10;
          u.streak++;
          u.bestStreak = Math.max(u.bestStreak, u.streak);
          for (const m of [3, 5, 10, 20, 40, 50]) {
            if (u.streak === m && !u.claimedMilestones.includes(m)) { u.points += 5; u.claimedMilestones.push(m); }
          }
        } else {
          u.losses++;
          u.streak = 0;
          u.claimedMilestones = [];
        }
        await u.save();
      }
    }
    const other = game.players.find(x => x.id !== p.id);
    const outcome = !game.winner ? 'drew with' : game.winner === p.id ? 'beat' : 'lost to';
    await notify(p.id, {
      type: 'match_result', title: 'Match result', body: `You ${outcome} ${other.name}`,
      actor: actorOf(other), data: { code: game.code }, dedupeKey: `result:${game._id}`
    });
  }
}

/** Starts the result countdown once a round has been resolved. */
function startCountdown(game) {
  if (game.status === 'playing' && game.phase === 'reveal') game.revealEndsAt = new Date(Date.now() + config.revealMs);
}

/** One timer per game: flips the cards after a category is chosen, then moves on after the result. */
function scheduleReveal(game) {
  clearTimeout(revealTimers.get(game.code));
  revealTimers.delete(game.code);
  if (game.status !== 'playing' || !['respond', 'reveal'].includes(game.phase)) return;
  const { code, round, phase } = game;
  const delay = phase === 'respond' ? config.autoRevealMs : Math.max(0, new Date(game.revealEndsAt) - Date.now());
  revealTimers.set(code, setTimeout(() => {
    withLock(`game:${code}`, async () => {
      const current = await Game.findOne({ code });
      if (!current || current.round !== round || current.phase !== phase || current.status !== 'playing') return;
      if (phase === 'respond') {
        const waiting = current.players.find(p => !current.submitted.includes(p.id));
        engine.confirm(current, waiting.id, round);
        startCountdown(current);
      } else engine.advance(current);
      await save(current);
      push(current);
      scheduleReveal(current);
      await record(current);
    }).catch(logError('reveal timer'));
  }, delay));
}

/** select / confirm / next, serialised per game. */
export const act = (playerId, code, action, payload = {}) => withLock(`game:${String(code).toUpperCase()}`, async () => {
  const game = await memberGame(code, playerId);
  const round = Number(payload.round);
  if (action === 'select') engine.select(game, playerId, payload.category, round);
  else if (action === 'confirm') {
    engine.confirm(game, playerId, round);
    startCountdown(game);
  } else if (action === 'next') engine.ready(game, playerId, round);
  await save(game);
  push(game);
  scheduleReveal(game);
  await record(game);
  return view(game, playerId);
});

export const leave = (code, playerId, reason = 'forfeit') => withLock(`game:${String(code).toUpperCase()}`, async () => {
  const game = await memberGame(code, playerId);
  if (game.status === 'playing') {
    engine.forfeit(game, playerId, reason);
    await save(game);
    push(game);
    scheduleReveal(game);
    await record(game);
  } else if (game.status === 'waiting') {
    if (game.host === playerId) game.status = 'abandoned';
    else game.players = game.players.filter(p => p.id !== playerId);
    await save(game);
    game.players.filter(p => p.id !== playerId).forEach(p => emitTo(p.id, 'game:state', view(game, p.id)));
  }
});

/* ---------- disconnect and reconnect ---------- */

export function onOffline(userId) {
  clearTimeout(presenceTimers.get(userId));
  // A short grace period means a page refresh does not alarm the opponent.
  presenceTimers.set(userId, setTimeout(() => announceAway(userId).catch(logError('disconnect')), config.disconnectGraceMs));
}

async function announceAway(userId) {
  if (isOnline(userId)) return;
  const game = await activeGameOf(userId);
  if (!game) return;
  const me = game.players.find(p => p.id === userId);
  const at = Date.now();
  announcedAway.set(userId, { gameId: String(game._id), at });
  for (const other of game.players.filter(p => p.id !== userId)) {
    emitTo(other.id, 'game:state', view(game, other.id));
    await notify(other.id, {
      type: 'opponent_disconnected', title: 'Opponent disconnected',
      body: game.status === 'playing'
        ? `${me.name} has ${Math.round(config.disconnectForfeitMs / 1000)}s to return before you win`
        : `${me.name} left the lobby`,
      actor: actorOf(me), data: { code: game.code }, dedupeKey: `away:${game._id}:${userId}:${at}`
    });
  }
  presenceTimers.set(userId, setTimeout(() => {
    if (!isOnline(userId)) leave(game.code, userId, 'disconnect').catch(logError('forfeit'));
  }, config.disconnectForfeitMs));
}

export async function onOnline(userId) {
  clearTimeout(presenceTimers.get(userId));
  presenceTimers.delete(userId);
  const away = announcedAway.get(userId);
  announcedAway.delete(userId);
  const game = await activeGameOf(userId);
  if (!game) return;
  const me = game.players.find(p => p.id === userId);
  for (const other of game.players.filter(p => p.id !== userId)) {
    emitTo(other.id, 'game:state', view(game, other.id));
    if (away?.gameId === String(game._id)) {
      await notify(other.id, {
        type: 'opponent_reconnected', title: 'Opponent reconnected', body: `${me.name} is back`,
        actor: actorOf(me), data: { code: game.code }, dedupeKey: `back:${game._id}:${userId}:${away.at}`
      });
    }
  }
}

/** After a server restart: restore timers and give players a chance to reconnect. */
export async function recover() {
  for (const game of await Game.find({ status: 'playing' })) {
    await record(game);
    scheduleReveal(game);
    game.players.forEach(p => onOffline(p.id));
  }
  for (const game of await Game.find({ status: 'completed', recorded: false })) await record(game);
}
