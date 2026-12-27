import 'dotenv/config';

const required = (name, hint) => {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} in server/.env (${hint})`);
  return value;
};

const number = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

export const config = {
  port: number('PORT', 4000),
  secret: required('JWT_SECRET', 'a long random string'),
  mongoUri: required('MONGODB_URI', 'for example mongodb://127.0.0.1:27017/cricket-trump-arena'),
  origins: (process.env.CLIENT_ORIGIN || 'http://localhost:5173').split(',').map(s => s.trim().replace(/\/$/, '')).filter(Boolean),
  adminEmail: process.env.ADMIN_EMAIL || '',
  adminPassword: process.env.ADMIN_PASSWORD || '',
  disconnectGraceMs: number('DISCONNECT_GRACE_MS', 3000),
  disconnectForfeitMs: number('DISCONNECT_FORFEIT_MS', 90000),
  autoRevealMs: number('AUTO_REVEAL_MS', 1500),
  revealMs: number('REVEAL_MS', 6000),
  queueTimeoutMs: number('QUEUE_TIMEOUT_MS', 120000),
  authLimitPerMinute: number('AUTH_LIMIT_PER_MINUTE', 30)
};
