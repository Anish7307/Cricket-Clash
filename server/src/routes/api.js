import { Router } from 'express';
import mongoose from 'mongoose';
import { v4 as uuid } from 'uuid';
import { Game, Match, Notification, Player, User } from '../db.js';
import { countries } from '../data/seed.js';
import { account, anyPlayer } from '../lib/auth.js';
import { HttpError, wrap } from '../lib/errors.js';
import { escapeRegex, str } from '../lib/util.js';
import * as games from '../services/games.js';
import * as chat from '../services/chat.js';
import { notify, serialize, unreadCount, markRead } from '../services/notifications.js';
import { isOnline } from '../services/realtime.js';
import { publicUser } from './auth.js';

export const apiRouter = Router();
const r = apiRouter;

r.get('/health', wrap(async (req, res) => {
  const ok = mongoose.connection.readyState === 1;
  res.status(ok ? 200 : 503).json({ ok, database: ok ? 'mongodb' : 'disconnected', players: ok ? await Player.countDocuments() : 0 });
}));
r.get('/countries', (req, res) => res.json(countries));

/* card catalogue */
r.get('/players', wrap(async (req, res) => {
  const filter = req.query.country ? { country: str(req.query.country, 40) } : {};
  res.json(await Player.find(filter).select('-_id -__v'));
}));

/* registered users */
const card = u => ({
  playerId: u.playerId, name: u.name, country: u.country, avatar: u.avatar || '', points: u.points || 0,
  wins: u.wins || 0, played: u.played || 0, bestStreak: u.bestStreak || 0, online: isOnline(u.playerId)
});
r.get('/users', account, wrap(async (req, res) => {
  const q = str(req.query.q, 40);
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const size = 30;
  const rx = new RegExp(escapeRegex(q), 'i');
  const filter = q ? { $or: [{ name: rx }, { playerId: rx }] } : {};
  const [list, total] = await Promise.all([
    User.find(filter).sort({ name: 1 }).skip((page - 1) * size).limit(size),
    User.countDocuments(filter)
  ]);
  res.json({ users: list.map(card), total, page, pages: Math.max(1, Math.ceil(total / size)) });
}));
r.get('/users/:id', account, wrap(async (req, res) => {
  const u = await User.findOne({ playerId: req.params.id });
  if (!u) throw new HttpError(404, 'Player not found');
  res.json(card(u));
}));

/* rooms */
const summary = g => ({
  code: g.code, host: g.host, cardCount: g.cardCount, visibility: g.visibility, status: g.status,
  players: g.players.map(p => ({ id: p.id, name: p.name, country: p.country, guest: p.guest, avatar: p.avatar }))
});
r.get('/rooms', wrap(async (req, res) => {
  const list = await Game.find({ visibility: 'public', status: 'waiting' }).sort({ createdAt: -1 }).limit(100);
  res.json(list.filter(g => g.players.length < 2 && isOnline(g.host)).map(summary));
}));
r.get('/games/active', anyPlayer, wrap(async (req, res) => {
  const game = await games.activeGameOf(req.player.id);
  res.json({ game: game ? games.view(game, req.player.id) : null });
}));
r.get('/games/:code', anyPlayer, wrap(async (req, res) => {
  res.json(games.view(await games.memberGame(req.params.code, req.player.id), req.player.id));
}));
r.post('/rooms', anyPlayer, wrap(async (req, res) => {
  res.json(games.view(await games.createRoom(req.player, req.body), req.player.id));
}));
r.post('/rooms/:code/join', anyPlayer, wrap(async (req, res) => {
  res.json(games.view(await games.joinRoom(req.player, req.params.code), req.player.id));
}));
r.post('/rooms/:code/start', anyPlayer, wrap(async (req, res) => {
  res.json(games.view(await games.startMatch(req.player, req.params.code), req.player.id));
}));
r.post('/rooms/:code/leave', anyPlayer, wrap(async (req, res) => {
  await games.leave(req.params.code, req.player.id);
  res.json({ ok: true });
}));
r.get('/rooms/:code/messages', anyPlayer, wrap(async (req, res) => {
  res.json(await chat.matchMessages(req.player.id, req.params.code));
}));

/* invitations */
r.post('/invites/:playerId', account, wrap(async (req, res) => {
  const target = await User.findOne({ playerId: req.params.playerId });
  if (!target) throw new HttpError(404, 'Player not found');
  if (target.playerId === req.player.id) throw new HttpError(400, 'You cannot invite yourself');
  let game = await games.activeGameOf(req.player.id);
  if (game && (game.status !== 'waiting' || game.host !== req.player.id || game.players.length > 1)) game = null;
  game ||= await games.createRoom(req.player, {});
  await notify(target.playerId, {
    type: 'match_invite', title: 'Match invitation', body: `${req.player.name} challenged you (room ${game.code})`,
    actor: { id: req.player.id, name: req.player.name, avatar: req.player.avatar }, data: { code: game.code },
    dedupeKey: `invite:${game._id}:${req.player.id}`
  });
  res.json(games.view(game, req.player.id));
}));

/* private chat */
r.get('/conversations', account, wrap(async (req, res) => res.json(await chat.conversations(req.player.id))));
r.get('/chat/:playerId', account, wrap(async (req, res) => res.json(await chat.thread(req.player.id, req.params.playerId))));
r.post('/chat/:playerId', account, wrap(async (req, res) => res.json(await chat.sendDm(req.player, req.params.playerId, req.body))));

/* notifications: every query is scoped to the signed-in user */
r.get('/notifications', account, wrap(async (req, res) => {
  const list = await Notification.find({ userId: req.player.id }).sort({ createdAt: -1 }).limit(100);
  res.json({ notifications: list.map(serialize), unread: await unreadCount(req.player.id) });
}));
r.post('/notifications/read-all', account, wrap(async (req, res) => res.json({ unread: await markRead(req.player.id, {}) })));
r.post('/notifications/:id/read', account, wrap(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new HttpError(404, 'Notification not found');
  if (!await Notification.exists({ _id: req.params.id, userId: req.player.id })) throw new HttpError(404, 'Notification not found');
  res.json({ unread: await markRead(req.player.id, { _id: req.params.id }) });
}));

/* results */
r.get('/leaderboard', wrap(async (req, res) => {
  const filter = req.query.country ? { country: str(req.query.country, 40) } : {};
  const list = await User.find(filter).sort({ points: -1, wins: -1, name: 1 }).limit(100);
  res.json(list.map((u, i) => ({ ...publicUser(u), isAdmin: undefined, rank: i + 1, winRate: u.played ? Math.round(u.wins / u.played * 100) : 0 })));
}));
r.get('/history', account, wrap(async (req, res) => {
  res.json(await Match.find({ 'players.id': req.player.id }).sort({ createdAt: -1 }).limit(50));
}));

/* admin */
const admin = [account, (req, res, next) => (req.user.isAdmin ? next() : next(new HttpError(403, 'Admins only')))];
r.get('/admin/players', admin, wrap(async (req, res) => res.json(await Player.find())));
r.post('/admin/players', admin, wrap(async (req, res) => {
  const fields = ['name', 'country', 'role', 'format', 'source', 'updatedAt', 'photo'];
  const numbers = ['battingAverage', 'strikeRate', 'runs', 'wickets', 'highestScore', 'centuries'];
  const doc = { id: str(req.body.id, 60) || uuid(), verified: !!req.body.verified };
  for (const f of fields) if (req.body[f] !== undefined) doc[f] = str(req.body[f], 500);
  for (const f of numbers) doc[f] = Number(req.body[f]) || 0;
  if (!doc.name || !doc.country) throw new HttpError(400, 'Name and country required');
  res.json(await Player.findOneAndUpdate({ id: doc.id }, doc, { upsert: true, returnDocument: 'after' }));
}));
