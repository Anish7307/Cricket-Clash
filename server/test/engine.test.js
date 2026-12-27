import test from 'node:test';
import assert from 'node:assert/strict';
import * as engine from '../src/game/engine.js';

const card = (name, battingAverage) => ({ name, country: 'India', battingAverage });
function match(a, b) {
  return {
    code: 'ABC123', status: 'playing', phase: 'select', round: 0, turn: 0, maxRounds: a.length + b.length,
    players: [{ id: 'A' }, { id: 'B' }], hands: [a, b], pot: [], scores: { A: 0, B: 0 },
    selection: null, submitted: [], reveal: null, nextReady: [], rounds: []
  };
}
const play = (game, category = 'battingAverage') => {
  const [first, second] = game.turn === 0 ? ['A', 'B'] : ['B', 'A'];
  engine.select(game, first, category, game.round);
  engine.confirm(game, second, game.round);
};
const both = game => { const r = game.round; engine.ready(game, 'A', r); engine.ready(game, 'B', r); };

test('opponent sees the category but never the hidden card', () => {
  const g = match([card('Secret A', 50)], [card('Secret B', 40)]);
  engine.select(g, 'A', 'battingAverage', 0);
  const view = engine.viewFor(g, 'B');
  assert.deepEqual(view.selection, { category: 'battingAverage', by: 'A' });
  assert.equal(view.reveal, null);
  assert.equal(view.myCard.name, 'Secret B');
  assert.ok(!JSON.stringify(view).includes('Secret A'));
});

test('winner takes both cards', () => {
  const g = match([card('a1', 50), card('a2', 10)], [card('b1', 40), card('b2', 30)]);
  play(g);
  assert.equal(g.reveal.winner, 'A');
  assert.deepEqual(g.hands[0].map(c => c.name), ['a2', 'a1', 'b1']);
  assert.deepEqual(g.hands[1].map(c => c.name), ['b2']);
});

test('lower value on the selector side loses', () => {
  const g = match([card('a1', 1), card('a2', 1)], [card('b1', 99), card('b2', 1)]);
  play(g);
  assert.equal(g.reveal.winner, 'B');
  assert.equal(g.hands[1].length, 3);
});

test('draw goes to the pot and the next winner collects all four', () => {
  const g = match([card('a1', 20), card('a2', 90), card('a3', 1)], [card('b1', 20), card('b2', 10), card('b3', 1)]);
  play(g);
  assert.equal(g.reveal.draw, true);
  assert.equal(g.pot.length, 2);
  both(g);
  assert.equal(g.turn, 1);
  play(g);
  assert.equal(g.reveal.collected, 4);
  assert.equal(g.hands[0].length, 5);
  assert.equal(g.pot.length, 0);
});

test('duplicate, out-of-turn, stale and early actions are rejected', () => {
  const g = match([card('a1', 2), card('a2', 2)], [card('b1', 1), card('b2', 1)]);
  assert.throws(() => engine.select(g, 'B', 'battingAverage', 0), /not your turn/);
  assert.throws(() => engine.select(g, 'A', '__proto__', 0), /Invalid category/);
  assert.throws(() => engine.select(g, 'C', 'battingAverage', 0), /not part/);
  assert.throws(() => engine.confirm(g, 'B', 0));
  assert.throws(() => engine.ready(g, 'A', 0));
  engine.select(g, 'A', 'battingAverage', 0);
  assert.throws(() => engine.select(g, 'A', 'battingAverage', 0));
  assert.throws(() => engine.confirm(g, 'A', 0), /already submitted/);
  engine.confirm(g, 'B', 0);
  assert.throws(() => engine.confirm(g, 'B', 0));
  assert.throws(() => engine.select(g, 'B', 'battingAverage', 1), /already over/);
  engine.ready(g, 'A', 0);
  engine.ready(g, 'A', 0);
  assert.equal(g.round, 0, 'one player cannot advance alone');
});

test('match ends when a player runs out of cards', () => {
  const g = match([card('a1', 9)], [card('b1', 1)]);
  play(g);
  assert.equal(g.status, 'completed');
  assert.equal(g.winner, 'A');
});

test('dealing gives equal hands with no repeated card', () => {
  const catalogue = Array.from({ length: 20 }, (_, i) => card(`c${i}`, i));
  const g = { players: [{ id: 'A', country: 'India' }, { id: 'B', country: 'India' }], cardCount: 25 };
  engine.deal(catalogue, g);
  assert.equal(g.hands[0].length, 10);
  assert.equal(g.hands[1].length, 10);
  assert.equal(new Set(g.hands.flat().map(c => c.name)).size, 20);
});
