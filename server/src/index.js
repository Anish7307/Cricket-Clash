import { config } from './config.js';
import { connectDb } from './db.js';
import { createServer } from './app.js';
import { recover } from './services/games.js';

try {
  await connectDb();
  console.log('MongoDB connected');
} catch (error) {
  console.error('MongoDB connection failed:', error.message);
  process.exit(1);
}

const { server } = createServer();
await recover();
server.listen(config.port, () => console.log(`Cricket Trump Arena API running on http://localhost:${config.port}`));
