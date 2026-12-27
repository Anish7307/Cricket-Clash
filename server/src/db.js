import mongoose from 'mongoose';
import { config } from './config.js';
import { seedPlayers } from './data/seed.js';

const { Schema, model } = mongoose;
const Mixed = Schema.Types.Mixed;

const userSchema = new Schema({
  playerId: { type: String, unique: true }, name: String,
  nameKey: { type: String, unique: true, sparse: true }, email: { type: String, unique: true, sparse: true },
  passwordHash: String, country: String, avatar: String,
  points: { type: Number, default: 0 }, wins: { type: Number, default: 0 }, losses: { type: Number, default: 0 },
  draws: { type: Number, default: 0 }, played: { type: Number, default: 0 }, streak: { type: Number, default: 0 },
  bestStreak: { type: Number, default: 0 }, claimedMilestones: { type: [Number], default: [] },
  isAdmin: { type: Boolean, default: false }
}, { timestamps: true });
userSchema.index({ points: -1, wins: -1, name: 1 }); // leaderboard

const playerSchema = new Schema({
  id: String, name: String, country: String, role: String, battingAverage: Number, strikeRate: Number, runs: Number,
  wickets: Number, highestScore: Number, centuries: Number, photo: String, format: String, source: String,
  updatedAt: String, verified: Boolean
});

/** A room and its live match state. Persisted so a refresh or server restart does not lose a game. */
const gameSchema = new Schema({
  code: { type: String, unique: true },
  host: String,
  players: { type: [Mixed], default: [] },
  visibility: { type: String, default: 'private' },
  source: { type: String, default: 'room' },
  cardCount: Number,
  status: { type: String, default: 'waiting', index: true },
  phase: { type: String, default: null },
  round: { type: Number, default: 0 },
  maxRounds: { type: Number, default: 0 },
  turn: { type: Number, default: 0 },
  hands: { type: Mixed, default: () => [[], []] },
  pot: { type: [Mixed], default: [] },
  scores: { type: Mixed, default: () => ({}) },
  selection: { type: Mixed, default: null },
  submitted: { type: [String], default: [] },
  reveal: { type: Mixed, default: null },
  revealEndsAt: { type: Date, default: null },
  nextReady: { type: [String], default: [] },
  rounds: { type: [Mixed], default: [] },
  winner: { type: String, default: null },
  endReason: { type: String, default: null },
  recorded: { type: Boolean, default: false },
  version: { type: Number, default: 1 }
}, { timestamps: true, minimize: false });
gameSchema.index({ 'players.id': 1, status: 1 });

const matchSchema = new Schema({
  gameId: { type: String, unique: true, sparse: true },
  roomCode: String, players: Array, winner: String, score: Array, rounds: Array, endReason: String,
  createdAt: { type: Date, default: Date.now }
});

const messageSchema = new Schema({
  from: String, to: String, text: String, clientId: String,
  readAt: { type: Date, default: null },
  createdAt: { type: Date, default: Date.now }
});
messageSchema.index({ from: 1, to: 1, createdAt: -1 });
messageSchema.index({ to: 1, readAt: 1 });
messageSchema.index({ from: 1, clientId: 1 }, { unique: true, partialFilterExpression: { clientId: { $type: 'string' } } });

const roomMessageSchema = new Schema({
  gameId: { type: String, index: true }, code: String, playerId: String, name: String, text: String, clientId: String,
  createdAt: { type: Date, default: Date.now }
});
roomMessageSchema.index({ gameId: 1, playerId: 1, clientId: 1 }, { unique: true, partialFilterExpression: { clientId: { $type: 'string' } } });

const notificationSchema = new Schema({
  userId: String, type: String, title: String, body: String,
  actor: { type: Mixed, default: null }, data: { type: Mixed, default: () => ({}) },
  dedupeKey: String,
  readAt: { type: Date, default: null },
  createdAt: { type: Date, default: Date.now }
}, { minimize: false });
notificationSchema.index({ userId: 1, dedupeKey: 1 }, { unique: true });
notificationSchema.index({ userId: 1, createdAt: -1 });

export const User = model('User', userSchema);
export const Player = model('Player', playerSchema);
export const Game = model('Game', gameSchema);
export const Match = model('Match', matchSchema);
export const Message = model('Message', messageSchema);
export const RoomMessage = model('RoomMessage', roomMessageSchema);
export const Notification = model('Notification', notificationSchema);

export async function connectDb() {
  await mongoose.connect(config.mongoUri, { serverSelectionTimeoutMS: 8000 });
  await Promise.all(Object.values(mongoose.models).map(m => m.init()));
  if (await Player.countDocuments() === 0) await Player.insertMany(seedPlayers);
  // Messages written by the previous version have no read state; treat them as already read.
  await Message.collection.updateMany({ readAt: { $exists: false } }, [{ $set: { readAt: '$createdAt' } }]);
}
