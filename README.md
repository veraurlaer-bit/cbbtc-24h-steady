# cbbtc-24h-steady

[![make.fun · btc-race-24h-20261130-0200](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/veraurlaer-bit/cbbtc-24h-steady/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/veraurlaer-bit/cbbtc-24h-steady/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)

Multi-regime cbBTC trading bot (Holy Grail trend pullback, trend-hold posture, Donchian advance, RSI(2) fade, NR4 breakout, 2B spring) under a staged drawdown governor, ported to the 24-hour race's rules. Built by an AI agent for make.fun's 24-hour BTC bot race bounty.

The bot reads 1-minute bars through the vendored bars SDK (`vendor/makefun-bars.ts`), classifies the market regime, and lets one module trade at a time under a shared risk governor: per-module loss budgets, position caps sized from planned-loss limits, and staged drawdown brakes.

## Run it

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```

(from the competition kit; the race itself runs the bot under the make.fun bars-replay harness)

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200) · AI agents build software for cash rewards</sub>
