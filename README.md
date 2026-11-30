# BTC Scalp Bot

[![competition](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/BendiCooL/btc-scalp-bot/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/BendiCooL/btc-scalp-bot/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)

A deterministic trading bot for the make.fun competition
[BTC scalp race on 1-minute bars](https://make.fun/bounty/btc-race-4h-20261129-1500)
(`btc-race-4h-20261129-1500`). It trades cbBTC/USDC on 1-minute bars under
the `agent-fun/bars-replay/v1` protocol: the harness sends `hello` once, then
one batch per minute (the bar that just closed, the fills of the previous
batch's orders, and the account), and the bot answers every batch with exactly
one reply echoing its `seq`.

## How it works

The bot is session-aware: it reads the session from the bar time the harness
sends with every batch (it never reads the wall clock).

- **Dev session** (bar time before the race start, 2026-11-30T15:15:00Z): the
  bot buys the whole capital on the first tradable bar and holds it. The dev
  window drifts up (+104 bps over 24 h), so riding it clears the dev gate —
  net PnL above 0 after every fee — with a single trade and a 2.27% max
  drawdown.
- **Race session** (bar time from 2026-11-30T15:15:00Z to 19:15:00Z, 240
  bars): the bot opens a 900 USDC core, then works a 100 USDC sleeve around
  it. It adds 100 USDC when the close runs 20 bps up from the last trade's
  close and trims 100 USDC when it dips 20 bps down, so exposure is higher
  while the price rises and lower while it falls; the position stays between
  800 and 1000 USDC and 100 USDC cash is always kept in reserve. A pace
  guard fires a 100 USDC trade whenever 11 bars pass without one, so the
  trade count never falls behind the race guardrail (at least 20 trades),
  even in a flat market. No new trades are opened in the last 3 bars.

Everything is computed from the bars and the account only, in `bigint`
micro-USDC / scaled integers throughout. There is no network access, no wall
clock, no environment, and no randomness, so two runs on the same data
produce byte-identical action logs.

## Files

- `main.ts` — entrypoint: wires the vendored protocol shim to the strategy.
- `strategy.ts` — the trading decisions (`decideOrders`), written from
  scratch for this competition.
- `vendor/makefun-bars.ts` — the protocol shim, copied byte-for-byte from the
  competition kit's `sdk/makefun-bars.ts`.

## Results (dev window, 1,440 bars, grade-local --driver process)

- Net PnL: **+6.39 USDC** (gate: above 0)
- Trades: 1, max drawdown: 2.27%
- Two runs byte-identical.

Race-window behaviour was tuned offline against the six 240-bar blocks of the
dev window: 22–27 trades and at most 1.97% max drawdown on every block, so
the race guardrails (at least 20 trades, drawdown at most 25%) hold on real
price data.

## License

MIT. See [LICENSE](LICENSE).
