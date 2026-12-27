import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { v4 as uuid } from 'uuid';
import { config } from '../config.js';
import { User } from '../db.js';
import { isCountry } from '../data/seed.js';
import { account, signGuest, signUser } from '../lib/auth.js';
import { HttpError, wrap } from '../lib/errors.js';
import { escapeRegex, str } from '../lib/util.js';

export const publicUser = u => ({
  playerId: u.playerId, name: u.name, country: u.country, avatar: u.avatar || '', points: u.points || 0,
  wins: u.wins || 0, losses: u.losses || 0, draws: u.draws || 0, played: u.played || 0, streak: u.streak || 0,
  bestStreak: u.bestStreak || 0, isAdmin: !!u.isAdmin
});

const hits = new Map();
function limit(req, res, next) {
  const now = Date.now();
  const recent = (hits.get(req.ip) || []).filter(t => now - t < 60000);
  if (recent.length >= config.authLimitPerMinute) return next(new HttpError(429, 'Too many attempts. Try again in a minute.'));
  hits.set(req.ip, [...recent, now]);
  next();
}

function username(value) {
  const name = str(value, 60);
  if (!/^[A-Za-z0-9_]{3,20}$/.test(name)) throw new HttpError(400, 'Username must be 3–20 letters, numbers or underscores');
  return name;
}
const nameTaken = (name, exceptId) => User.exists({ name: new RegExp(`^${escapeRegex(name)}$`, 'i'), playerId: { $ne: exceptId } });

function avatarUrl(value) {
  const url = str(value, 500);
  if (url && !/^https?:\/\//i.test(url)) throw new HttpError(400, 'Profile picture must be an http(s) image URL');
  return url;
}

export const authRouter = Router();

authRouter.post('/auth/guest', limit, (req, res) => {
  const name = str(req.body.name, 20) || 'Guest Player';
  const id = `GUEST-${uuid().slice(0, 8).toUpperCase()}`;
  res.json({ id, name, token: signGuest(id, name) });
});

authRouter.post('/auth/register', limit, wrap(async (req, res) => {
  const name = username(req.body.name);
  const email = str(req.body.email, 120).toLowerCase();
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  if (!/^\S+@\S+\.\S+$/.test(email) || password.length < 8) throw new HttpError(400, 'A valid email and a password of 8+ characters are required');
  if (await User.exists({ email })) throw new HttpError(409, 'Email already registered');
  if (await nameTaken(name)) throw new HttpError(409, 'Username already taken. Choose a unique name.');
  const user = await User.create({
    playerId: `CTA-${uuid().slice(0, 8).toUpperCase()}`, name, nameKey: name.toLowerCase(), email,
    passwordHash: await bcrypt.hash(password, 10), country: isCountry(req.body.country) ? req.body.country : 'India', avatar: ''
  }).catch(error => { throw error.code === 11000 ? new HttpError(409, 'Email or username already registered') : error; });
  res.json({ token: signUser(user), user: publicUser(user) });
}));

authRouter.post('/auth/login', limit, wrap(async (req, res) => {
  const user = await User.findOne({ email: str(req.body.email, 120).toLowerCase() });
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  if (!user || !await bcrypt.compare(password, user.passwordHash)) throw new HttpError(401, 'Invalid email or password');
  res.json({ token: signUser(user), user: publicUser(user) });
}));

authRouter.get('/me', account, (req, res) => res.json(publicUser(req.user)));

authRouter.patch('/me', account, wrap(async (req, res) => {
  const user = req.user;
  if (req.body.name !== undefined) {
    const name = username(req.body.name);
    if (await nameTaken(name, user.playerId)) throw new HttpError(409, 'Username already taken');
    user.name = name;
    user.nameKey = name.toLowerCase();
  }
  if (req.body.avatar !== undefined) user.avatar = avatarUrl(req.body.avatar);
  if (isCountry(req.body.country)) user.country = req.body.country;
  await user.save();
  res.json(publicUser(user));
}));

authRouter.post('/admin/seed', limit, wrap(async (req, res) => {
  const { email, password } = req.body;
  if (!config.adminEmail || !config.adminPassword || email !== config.adminEmail || password !== config.adminPassword) throw new HttpError(403, 'Forbidden');
  if (await User.exists({ email })) throw new HttpError(409, 'Admin already exists');
  await User.create({ playerId: 'CTA-ADMIN01', name: 'Arena_Admin', nameKey: 'arena_admin', email, passwordHash: await bcrypt.hash(password, 10), country: 'India', isAdmin: true });
  res.json({ message: 'Admin created' });
}));
