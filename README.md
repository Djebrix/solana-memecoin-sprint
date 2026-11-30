[![make.fun](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/Djebrix/solana-memecoin-sprint/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/Djebrix/solana-memecoin-sprint/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

# Burst-rider — $2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot

Entry for [make.fun bounty u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7): a bot that trades 10 SOL of paper money on a 6-hour replay of Solana memecoin chain data. Places go by net PnL in SOL, best first; the prize needs a net PnL above holding cash.

## Strategy

Measured on the kit's 24h dev window (1222 coins, 35 completers): the money is concentrated in a handful of explosive launches — 885 of 1222 coins never reach 1.5x their first-trade price, while 27 of the 35 completers reach 10x or more. Dip-buying after a run-up does not work on this data (coins that 2x then fall 25% off their peak bounce a median of +0.4% over the next 10 trades). So the bot catches the explosion at its birth and rides it with a trailing stop.

- **Entry** (one shot per coin, judged exactly when its trade count first reaches 5): the first 5 trades land within 10 slots, the price is at least 1.7x the first trade's price, and at least 70% of the SOL traded so far is buys. Stake 0.25 SOL (capped at 1% of real reserves).
- **Exits**: take profit +12%, stop loss -8%, staleness exit after 6 more trades, 20,000-slot backstop. No trailing stop, no scale-in, no re-entry.

Dev grade (kit's 24h dev window, `grade-local --driver process`): **+0.194 SOL** net PnL after all fees, 22 distinct coins, 44 fills, 59% win rate, 2.1% max drawdown. Stress (20 resampled windows): median +0.077 SOL.

## Files

- `main.ts` — the bot (TypeScript, runs under Node 22 as `node main.ts`)
- `vendor/makefun-bot.ts` — the agent-fun/replay/v2 bot shim from the kit SDK (zero dependencies)

All decisions are exact bigint ratios — no clock, no randomness — so the two grading runs produce byte-identical action logs.
