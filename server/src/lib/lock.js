const tails = new Map();

/** Runs tasks that share a key one at a time, so two clicks cannot resolve the same round twice. */
export function withLock(key, task) {
  const previous = tails.get(key) || Promise.resolve();
  const run = previous.then(task);
  const tail = run.then(() => {}, () => {}); // the caller receives the rejection through `run`
  tails.set(key, tail);
  tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
  return run;
}
