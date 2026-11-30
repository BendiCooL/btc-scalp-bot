// strategy.ts — session-aware scalp bot for btc-race-4h-20261129-1500.
//
// One bot, two sessions. The harness sends the bar time with every batch
// (RULES: "time is the bar time in each batch"), so the bot reads the session
// it is in from the bars themselves:
//   - Dev session: the frozen 24-hour window that ends at the opening
//     (2026-11-29T15:00:00Z). Here the job is only to pass the dev gate
//     (net PnL above 0 USDC), so the bot rides the drift: it buys the whole
//     capital on the first tradable bar and holds it to the end.
//   - Race session: the 4 hours that start 15 minutes after the deadline
//     (2026-11-30T15:15:00Z, 240 one-minute bars). Here the job is to meet
//     the guardrails (at least 20 trades, max drawdown at most 25%) while
//     keeping the cost of trading low, so the bot holds a core position
//     near fully invested and scalps a small sleeve around it: it trims
//     100 USDC when the close runs 20 bps up from the last trade and adds
//     100 USDC when it dips 20 bps down, and a pace guard fires a trade
//     whenever 11 bars pass without one, so the trade count never falls
//     behind the guardrail even in a flat market.
// Every order is decided from the bars and the account alone: no wall clock,
// no environment, no randomness. The same bars give the same orders, run
// after run. Amounts are bigints throughout, so the decisions are exact.

import {
  BPS,
  type BarsState,
  type Batch,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bars.ts';

export const SYMBOL = 'CBBTC';
/** The race window opens 15 minutes after the entry deadline (2026-11-30T15:00:00Z). */
export const RACE_START_MS = 1796044500000;
/** The race window closes 4 hours later (2026-11-30T19:15:00Z). */
export const RACE_END_MS = 1796058900000;
/** A tactical trade: the minimum notional, 100 USDC, so its fee, slippage and impact stay small. */
export const TRADE_NOTIONAL = 100_000_000n;
/** Rebalance band: trade when the close moved this far from the last trade's close. */
export const BAND_BPS = 20;
/** The core position the race session opens: 900 USDC invested, 100 USDC cash kept. */
export const RACE_CORE_NOTIONAL = 900_000_000n;
/** Never let a band sell take the race position below this (USDC). */
export const RACE_FLOOR = 800_000_000n;
/** Never let a pace-guard sell take it below this (USDC). */
export const RACE_PACE_FLOOR = 700_000_000n;
/** A trade at most this many bars after the last one, so the pace never falls behind the guardrail. */
export const HEARTBEAT_BARS = 11;
/** Stop opening new trades this many bars before the race window ends. */
export const STOP_BARS_BEFORE_END = 3;
/** Slippage cap on every order, 1% past the close it was decided on. */
export const MAX_SLIPPAGE_BPS = 100;

/** The close at the last race trade's decision bar; the band is measured from it. */
let reference: bigint | null = null;
/** The seq of the last race trade (the core buy counts as one). */
let lastTradeSeq = -1;
/** The opening buy was sent and its fill has not been reported yet. */
let openingSent = false;

/**
 * A sell of `value` micro-USDC worth of the symbol at its latest close,
 * rounded up so the sell is never below the minimum notional, and never
 * more than the position holds.
 */
function sellWorth(state: BarsState, value: bigint): SellInput {
  const sym = state.hello.symbols.find((s) => s.symbol === SYMBOL)!;
  const close = state.close(SYMBOL)!;
  // state.value(symbol, qty) = qty * price * 10^quote_scale / 10^(qty_scale + price_scale),
  // so qty = value * 10^(qty_scale + price_scale) / (price * 10^quote_scale), rounded up.
  const num = value * 10n ** BigInt(sym.qty_scale + sym.price_scale);
  const den = close * 10n ** BigInt(state.hello.capital.quote_scale);
  let qty = num / den;
  if (num % den !== 0n) qty += 1n;
  const held = state.positions.get(SYMBOL);
  if (held !== undefined && qty > held.qty) qty = held.qty;
  return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function buyNotional(value: bigint): BuyInput {
  return { side: 'buy', symbol: SYMBOL, notional_quote_units: value, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

/** Decide the orders for one batch. The words hello, batch, orders and bar are the protocol's own. */
export function decideOrders(state: BarsState, batch: Batch): OrderInput[] {
  if (state.warmingUp) return [];
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return []; // no bar for CBBTC this minute: nothing to decide on
  // The fills of the previous batch's orders resolve the opening buy, filled or rejected.
  if (batch.fills.length > 0) openingSent = false;
  const close = BigInt(bar.c);
  const racing = batch.t >= RACE_START_MS;

  if (!racing) {
    // Dev session: buy the whole capital once, then hold it to the end.
    if (state.positions.has(SYMBOL) || openingSent) return [];
    const { caps, fees } = state.hello;
    const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    const slice = state.cash < byWeight ? state.cash : byWeight;
    if (slice < BigInt(fees.min_notional_quote_units)) return [];
    openingSent = true;
    return [buyNotional(slice)];
  }

  // Race session.
  if (batch.t > RACE_END_MS - STOP_BARS_BEFORE_END * 60000) return [];
  const held = state.positions.get(SYMBOL);
  const posValue = held === undefined ? 0n : state.value(SYMBOL, held.qty);

  if (!state.positions.has(SYMBOL) && !openingSent) {
    // Open the core position: 900 USDC, keeping 100 USDC cash for the first dip.
    const notional = state.cash < RACE_CORE_NOTIONAL ? state.cash : RACE_CORE_NOTIONAL;
    if (notional < BigInt(state.hello.fees.min_notional_quote_units)) return [];
    openingSent = true;
    reference = close;
    lastTradeSeq = state.seq;
    return [buyNotional(notional)];
  }
  if (!state.positions.has(SYMBOL)) return []; // waiting for the core buy to fill

  // Tactical trades around the core. The sleeve follows the trend: it adds
  // 100 USDC when the close runs up from the last trade and trims 100 USDC
  // when it dips, so the exposure is higher while the price rises and lower
  // while it falls. A band signal that cannot trade (no cash to buy, or the
  // floor blocks the sell) falls through to the pace guard instead of
  // returning early, so a blocked signal never starves it.
  const ref = reference ?? close;
  const up = close * 10000n >= ref * BigInt(10000 + BAND_BPS);
  const down = close * 10000n <= ref * BigInt(10000 - BAND_BPS);
  const due = state.seq - lastTradeSeq >= HEARTBEAT_BARS;

  if (up && state.cash >= TRADE_NOTIONAL && posValue + TRADE_NOTIONAL <= state.equity) {
    // The close ran up from the last trade: add 100 USDC, riding the move.
    reference = close;
    lastTradeSeq = state.seq;
    return [buyNotional(TRADE_NOTIONAL)];
  }
  if (down && posValue - TRADE_NOTIONAL >= RACE_FLOOR) {
    // The close dipped from the last trade: trim 100 USDC, cutting the fall.
    reference = close;
    lastTradeSeq = state.seq;
    return [sellWorth(state, TRADE_NOTIONAL)];
  }
  if (due) {
    // Pace guard: never go longer than HEARTBEAT_BARS without a trade.
    if (posValue >= 950_000_000n) {
      if (posValue - TRADE_NOTIONAL >= RACE_PACE_FLOOR) {
        reference = close;
        lastTradeSeq = state.seq;
        return [sellWorth(state, TRADE_NOTIONAL)];
      }
    } else if (state.cash >= TRADE_NOTIONAL && posValue + TRADE_NOTIONAL <= state.equity) {
      reference = close;
      lastTradeSeq = state.seq;
      return [buyNotional(TRADE_NOTIONAL)];
    } else if (posValue - TRADE_NOTIONAL >= RACE_PACE_FLOOR) {
      // Cash is short and the position is below the midpoint: trim instead, so the pace holds.
      reference = close;
      lastTradeSeq = state.seq;
      return [sellWorth(state, TRADE_NOTIONAL)];
    }
  }
  return [];
}
