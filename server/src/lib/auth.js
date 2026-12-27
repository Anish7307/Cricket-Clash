import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { User } from '../db.js';
import { HttpError, wrap } from './errors.js';
import { str } from './util.js';
import { isCountry } from '../data/seed.js';

export const signUser = u => jwt.sign({ sub: u.playerId, isAdmin: !!u.isAdmin }, config.secret, { expiresIn: '30d' });
export const signGuest = (id, name) => jwt.sign({ sub: id, name, guest: true }, config.secret, { expiresIn: '7d' });

/** Turns a token into an identity. Registered users must still exist in the database. */
export async function identify(token) {
  let payload;
  try {
    payload = jwt.verify(String(token || ''), config.secret);
  } catch {
    throw new HttpError(401, 'Please sign in again');
  }
  if (payload.guest) return { id: payload.sub, name: payload.name, guest: true, country: 'India', avatar: '' };
  const user = await User.findOne({ playerId: payload.sub });
  if (!user) throw new HttpError(401, 'Please sign in again');
  return { id: user.playerId, name: user.name, guest: false, country: user.country || 'India', avatar: user.avatar || '', user };
}

const bearer = req => (req.headers.authorization || '').replace(/^Bearer /, '');

/** Signed-in users and guests. */
export const anyPlayer = wrap(async (req, res, next) => {
  req.player = await identify(bearer(req));
  const chosen = str(req.body?.country, 40);
  if (req.player.guest && isCountry(chosen)) req.player.country = chosen;
  next();
});

/** Registered accounts only. */
export const account = wrap(async (req, res, next) => {
  const player = await identify(bearer(req));
  if (player.guest) throw new HttpError(403, 'Create an account to use this feature');
  req.player = player;
  req.user = player.user;
  next();
});
