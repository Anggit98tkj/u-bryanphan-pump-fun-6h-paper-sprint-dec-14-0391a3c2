// Entrypoint for the seasoned curve follower. The vendored shim speaks the
// replay protocol on stdin and stdout; the strategy decides the orders for
// each batch. Paper money only, fully deterministic: no clock, no
// environment, no randomness.

import { runBot } from './vendor/makefun-bot.ts';
import { SeasonedCurve } from './strategy.ts';

const strategy = new SeasonedCurve();

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
