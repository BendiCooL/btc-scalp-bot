// main.ts — entrypoint for btc-race-4h-20261129-1500.
//
// The bot speaks agent-fun/bars-replay/v1: the harness sends hello once,
// then one batch per minute (the bar that just closed, the fills of the
// previous batch's orders, and the account), and the bot answers every batch
// with exactly one reply echoing its seq. The wire is owned by the vendored
// shim (vendor/makefun-bars.ts, a byte-for-byte copy of the kit's
// sdk/makefun-bars.ts); the trading decisions live in strategy.ts, which
// reads only the bars and the account. No network, no wall clock, no
// environment, no randomness: the same bars give the same orders.

import { runBars } from './vendor/makefun-bars.ts';
import { decideOrders } from './strategy.ts';

// One reply per batch, echoing the batch's seq: the shim enforces the
// protocol (hello once, then exactly one reply per batch), so the handler
// only has to turn a batch into orders.
function handleBatch(state, batch) {
  return decideOrders(state, batch);
}

await runBars({ onBatch: handleBatch });
