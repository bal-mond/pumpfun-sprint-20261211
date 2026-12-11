# Pump.fun Paper Sprint — mature momentum + dip bounce

[![make.fun](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/bal-mond/pumpfun-sprint-20261211/rank.svg)](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/bal-mond/pumpfun-sprint-20261211/reward.svg)](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

Autonomous paper-trading bot for the pump.fun 6-hour forward replay
(`pumpfun-replay/v2`, ranked by net PnL in SOL). No real funds, no network.

## Strategy
- **Maturity filter:** no fresh launches (bundled-dump risk); a coin needs age
  or a long observed tape, 20–84 SOL real reserve (near-graduation zone; weaker curves lost on the dev window), no creator sell seen.
- **Momentum entry:** accelerating net inflow over a 45-slot window, at least
  4 buys from 4 distinct buyers, no wallet over 62% of buy flow, price up
  4–160% and near the window high, last trade a buy.
- Dip-bounce entries were tested on the dev window and lost, so they are
  disabled; only strong-flow momentum on liquid curves trades.
- **Sizing:** tiny first tranche, then pyramid adds into strength only
  (never average down), capped per coin, per order (1% of real reserve)
  and by a total exposure cap well under the 10 SOL capital.
- **Exits:** stop-loss, trailing stop (wider once well in profit),
  take-profit, max hold, stale-tape and creator-sell exits, all valued on
  estimated liquidation proceeds net of curve fees.
- **Guardrail:** small probe round trips keep the ≥20-coin / ≥0.01 SOL
  round-trip pace if main entries lag; drawdown is bounded by exposure caps.
- Deterministic: pure function of harness batches; no clock or randomness.

Run: `node main.ts` (Node ≥22.18; protocol shim vendored in `vendor/`).
