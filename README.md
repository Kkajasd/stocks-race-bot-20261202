# stocks-race-bot-20261202

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/Kkajasd/stocks-race-bot-20261202/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/Kkajasd/stocks-race-bot-20261202/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

Vela — a two-layer trading bot for the make.fun stocks race (tokenized NVDAX, QQQX, SPYX, TSLAX on 1-minute bars, $1,000 paper money, long only).

- **Trend layer:** buys a symbol whose close breaks above its trailing 240-bar high (40% of equity for NVDAX/TSLAX, 25% for QQQX), exits on a 100 bps trailing stop, a close under its trailing 60-bar low, or a 400 bps hard stop.
- **Mean-reversion layer:** buys dips below the trailing 120-bar mean in two tranches (NVDAX 80 bps, TSLAX 50 bps, QQQX 30 bps; second tranche 40 bps deeper), exits at/above the mean with a 150 bps hard stop.
- **Risk controls:** no new entries in the last 60 bars, buys capped to the 50% per-position weight room and to cash, 100 bps max slippage per order, fully deterministic (no clock, no environment, no randomness).

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/bars-replay/v1 on stdin/stdout (newline-delimited JSON) and runs on Node 22 with the standard library only; `vendor/makefun-bars.ts` is the kit's SDK shim, copied byte-identical.

---

<sub>Entered on [make.fun](https://make.fun/?ref=&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
