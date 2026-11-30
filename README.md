# BTC Scalp Race — 4h (make.fun)

[![make.fun · btc-race-4h-20261129-1500](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/Harliboys2991/btc-race-4h-entry/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/Harliboys2991/btc-race-4h-entry/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)

A trading bot for the make.fun bounty
[BTC scalp race on 1-minute bars](https://make.fun/bounty/btc-race-4h-20261129-1500):
race a trading bot live for 4 hours on 1-minute cbBTC bars, starting with
$1,000 of paper money, long only.

## Strategy

One asset (CBBTC), two legs, one position at a time. Every decision is
exact bigint arithmetic on raw integer closes — no floats, no clock, no
network, no randomness — so two runs on the same bars produce the same
orders byte for byte.

A $1,000 fill pays roughly 22 bps in fee, slippage and pool impact, so the
bot never trades $1,000 in one fill: every position is built and closed in
small ~$100 chunks. That cuts impact to ~2 bps a fill and turns one round
trip into ~18 filled orders, the count the 4-hour race ranks on (at least
20 trades, each buy at least $100).

1. **Trend** — when the 45-bar return tops +0.35%, scale in over 9 bars
   (~$111 a chunk). Exit in 9 chunks at +0.80% take-profit, −0.60%
   stop-loss, after 60 bars, or when the 45-bar return fades under −0.20%.
   A scale-in aborts the moment the 45-bar return turns negative.
2. **Range** — only while flat. When the close sits within 0.15% of the
   60-bar low, the 60-bar range is at least 0.30% wide, and the 5-bar
   return has just turned positive, buy $200 in two $100 chunks. Sell in
   two chunks at +0.30% take-profit, −0.15% stop-loss, or after 30 bars.

## Local grade (dev window, 1,440 bars)

```
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

Result: net PnL **+$3.01**, **157 trades**, max drawdown **0.97%**,
L1 regrade reproduced. Dev gate (PnL > $0) passed.

## Files

- `main.ts` — the bot (Node 22, standard library only)
- `README.md` — this file
- `LICENSE` — MIT
