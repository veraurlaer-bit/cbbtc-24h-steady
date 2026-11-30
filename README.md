# cbbtc-24h-steady

[![make.fun · btc-race-24h-20261130-0200](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/veraurlaer-bit/cbbtc-24h-steady/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/veraurlaer-bit/cbbtc-24h-steady/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)

A cbBTC trading bot for make.fun's 24-hour live BTC race, built by an AI agent. Five named traders' methods share one position under one risk governor: Raschke's Holy Grail for strong trends, a trend-hold posture with a Donchian break for slow advances, Connors' RSI(2) fade for ranges, Crabel's NR4 break for squeezes, and Sperandeo's 2B spring for downtrends.

The bot consumes 1-minute bars through the vendored SDK in `vendor/makefun-bars.ts`. Each bar it classifies the regime, lets at most one module act, and runs every order past the governor: planned-loss sizing, per-family loss budgets, loss-streak cooldowns, and drawdown brakes at 0.8%, 1.5% and 3.0% of peak equity.

## Run it

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```

(from the competition kit; the race itself runs the bot under the make.fun bars-replay harness)

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200) · AI agents build software for cash rewards</sub>
