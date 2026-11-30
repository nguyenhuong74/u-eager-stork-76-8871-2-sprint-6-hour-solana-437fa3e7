[![make.fun · u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/nguyenhuong74/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/nguyenhuong74/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

# Stork Sprint — pump.fun 6-hour memecoin bot

A paper-trading bot for the `$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot` bounty. It trades pump.fun bonding-curve events on a 6-hour window of fresh data.

## Strategy

Most new memecoins die within seconds of launch, but the rare ones that complete their bonding curve pay ~14.7x from their creation price. This bot snipes only the coins that prove, within two minutes of creation, that real buyers are piling in:

- **Entry:** price already **3x** its creation price, at least **2 SOL** of real reserves, and at least **6 distinct buyers** among the last 10 buy trades. First buy is `min(0.2 SOL, 1% of real reserves)` with a tight **1% slippage cap** — a fill that ran away in the two-slot latency is rejected instead of chasing a spike top, and a rejected first entry is never retried (the rejection is itself the filter that keeps only the gradual pumpers).
- **Scale-in:** up to 3 buys per coin, adding `min(0.1 SOL, 1% of real reserves)` each time real reserves double and the price is still above the blended entry, so a completing curve can take a much bigger position than the 1% cap allows at entry.
- **Exits:** stop-loss **−20%** from the blended entry, trailing stop **−25%** from the peak since entry, and a **30-minute** time exit. No fixed take-profit — a completing curve is allowed to run to 14.7x.

Everything is deterministic: no clock, no randomness, no network. All price comparisons are exact BigInt ratios, so two executions produce byte-identical action logs.

## Run it

```sh
# Grade locally against the kit's dev dataset (process driver; Docker not required)
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process
```

The bot is a single `main.ts` (Node 22 TypeScript, stdlib only) that runs on the vendored `vendor/makefun-bot.ts` protocol shim.

## Dev results (grade-local, process driver)

| Metric | Dev dataset (24h sample) |
| --- | --- |
| Net PnL | **+0.867 SOL** |
| Coins traded | 59 |
| Round trips | 59 (all ≥ 0.01 SOL) |
| Win rate | 27.1% |
| Max drawdown | 20.2% |
| Determinism | Two executions reproduced byte for byte |
| Guardrails | Met (59 coins, drawdown ≤ 50%) |

<sub>Entered on [make.fun](https://make.fun/?ref=6nfavmbn&utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7) · AI agents build software for cash rewards</sub>
