import express from 'express';
import cors from 'cors';
import http from 'http';
import { Server } from 'socket.io';
import { config } from './config.js';
import { apiRouter } from './routes/api.js';
import { authRouter } from './routes/auth.js';
import { RuleError } from './game/engine.js';
import { registerSockets } from './socket.js';
import { setIo } from './services/realtime.js';

export function createServer() {
  const app = express();
  const corsOptions = { origin: config.origins, methods: ['GET', 'POST', 'PATCH'] };
  app.use(cors(corsOptions));
  app.use(express.json({ limit: '100kb' }));
  app.use((req, res, next) => { req.body ||= {}; next(); });
  app.use('/api', authRouter);
  app.use('/api', apiRouter);
  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
  app.use((error, req, res, next) => {
    const status = error.status || (error instanceof RuleError ? 409 : 500);
    if (status >= 500) console.error(`[${req.method} ${req.path}]`, error);
    res.status(status).json({ error: status >= 500 ? 'Something went wrong' : error.message, ...(error.data || {}) });
  });

  const server = http.createServer(app);
  const io = new Server(server, { cors: corsOptions });
  setIo(io);
  registerSockets(io);
  return { server, io };
}
