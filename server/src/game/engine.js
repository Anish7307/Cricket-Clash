/** Pure game rules: no database, sockets or timers, so every rule can be unit tested. */
export const CATEGORIES = {
  battingAverage: 'Batting Average', strikeRate: 'Strike Rate', runs: 'International Runs',
  wickets: 'Wickets', highestScore: 'Highest Score', centuries: 'Centuries'
};

export class RuleError extends Error {}

export function shuffle(list, random = Math.random) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export function deal(catalogue, game, random = Math.random) {
  const countries = game.players.map(p => p.country);
  const local = catalogue.filter(c => countries.includes(c.country));
  const pool = local.length >= game.cardCount ? local : catalogue;
  const perPlayer = Math.floor(Math.min(game.cardCount, pool.length) / 2);
  if (perPlayer < 1) throw new RuleError('Not enough player cards to start a match');
  const deck = shuffle(pool, random).slice(0, perPlayer * 2);
  Object.assign(game, {
    status: 'playing', phase: 'select', round: 0, turn: 0, maxRounds: perPlayer * 2,
    hands: [deck.slice(0, perPlayer), deck.slice(perPlayer)], pot: [],
    scores: Object.fromEntries(game.players.map(p => [p.id, 0])),
    selection: null, submitted: [], reveal: null, revealEndsAt: null, nextReady: [], rounds: [],
    winner: null, endReason: null
  });
}

function seat(game, playerId) {
  const i = game.players.findIndex(p => p.id === playerId);
  if (i < 0) throw new RuleError('You are not part of this match');
  return i;
}

function expect(game, phase, round) {
  if (game.status !== 'playing') throw new RuleError('This match is not active');
  if (round !== game.round) throw new RuleError('That round is already over');
  if (game.phase !== phase) throw new RuleError(phase === 'select' ? 'A category was already chosen' : 'That action is not available right now');
}

export function select(game, playerId, category, round) {
  const i = seat(game, playerId);
  expect(game, 'select', round);
  if (i !== game.turn) throw new RuleError('It is not your turn');
  if (!Object.hasOwn(CATEGORIES, category)) throw new RuleError('Invalid category');
  game.selection = { category, by: playerId };
  game.submitted = [playerId];
  game.phase = 'respond';
}

/** The second player locks in their card. Both cards are revealed only after this. */
export function confirm(game, playerId, round) {
  seat(game, playerId);
  expect(game, 'respond', round);
  if (game.submitted.includes(playerId)) throw new RuleError('You already submitted');
  game.submitted = [...game.submitted, playerId];
  resolve(game);
}

function resolve(game) {
  const { category, by } = game.selection;
  const cards = [game.hands[0][0], game.hands[1][0]];
  const values = cards.map(c => Number(c[category]) || 0);
  const w = values[0] === values[1] ? -1 : values[0] > values[1] ? 0 : 1;
  const hands = [game.hands[0].slice(1), game.hands[1].slice(1)];
  let pot = [...game.pot, ...cards];
  let collected = 0;
  if (w >= 0) {
    collected = pot.length;
    hands[w] = [...hands[w], ...pot]; // winner takes both cards (and any carried over from draws)
    pot = [];
    game.scores = { ...game.scores, [game.players[w].id]: game.scores[game.players[w].id] + 1 };
  }
  game.hands = hands;
  game.pot = pot;
  game.reveal = {
    round: game.round, category, selectedBy: by, cards, values,
    winner: w < 0 ? null : game.players[w].id, draw: w < 0, collected
  };
  game.rounds = [...game.rounds, game.reveal];
  game.phase = 'reveal';
  game.nextReady = [];

  if (hands.some(h => h.length === 0) || game.round + 1 >= game.maxRounds) finish(game);
}

/** Most cards wins; rounds won breaks a tie. */
function finish(game) {
  const [a, b] = game.players.map(p => p.id);
  const byCards = game.hands[0].length - game.hands[1].length;
  const diff = byCards || game.scores[a] - game.scores[b];
  game.status = 'completed';
  game.winner = diff === 0 ? null : diff > 0 ? a : b;
  game.endReason = 'finished';
}

export function ready(game, playerId, round) {
  seat(game, playerId);
  expect(game, 'reveal', round);
  if (!game.nextReady.includes(playerId)) game.nextReady = [...game.nextReady, playerId];
  if (game.nextReady.length === 2) advance(game);
}

export function advance(game) {
  if (game.status !== 'playing' || game.phase !== 'reveal') return;
  Object.assign(game, {
    round: game.round + 1, turn: 1 - game.turn, phase: 'select',
    selection: null, submitted: [], reveal: null, revealEndsAt: null, nextReady: []
  });
}

export function forfeit(game, loserId, reason) {
  const i = seat(game, loserId);
  if (game.status !== 'playing') throw new RuleError('This match is not active');
  game.status = 'completed';
  game.winner = game.players[1 - i].id;
  game.endReason = reason;
}

/**
 * What one player is allowed to see. The opponent's cards are never included until
 * the round has been resolved and `reveal` exists.
 */
export function viewFor(game, playerId) {
  const i = seat(game, playerId);
  const dealt = game.status === 'playing' || game.status === 'completed';
  const playing = game.status === 'playing';
  return {
    id: String(game._id ?? ''), code: game.code, host: game.host, status: game.status, phase: game.phase,
    source: game.source, visibility: game.visibility, cardCount: game.cardCount, version: game.version,
    round: game.round, maxRounds: game.maxRounds, you: playerId,
    turn: dealt ? game.players[game.turn]?.id : null,
    players: game.players.map((p, j) => ({
      id: p.id, name: p.name, country: p.country, guest: !!p.guest, avatar: p.avatar || '',
      score: game.scores?.[p.id] || 0,
      cards: dealt ? game.hands[j].length : 0
    })),
    pot: game.pot?.length || 0,
    myCard: playing && game.phase !== 'reveal' ? game.hands[i][0] || null : null,
    selection: game.selection, submitted: game.submitted,
    reveal: game.reveal, revealEndsAt: game.revealEndsAt, nextReady: game.nextReady,
    history: game.rounds.map(r => ({ round: r.round, category: r.category, winner: r.winner, names: r.cards.map(c => c.name), values: r.values })),
    winner: game.winner, endReason: game.endReason
  };
}
