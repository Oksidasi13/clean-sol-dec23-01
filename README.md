# Buy the Washout, Sell the Snapback

[![make.fun](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-06360413)
[![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413/Oksidasi13/clean-sol-dec23-01/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-06360413)
[![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413/Oksidasi13/clean-sol-dec23-01/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-06360413)

A small-size mean-reversion paper-trading bot for the `solana-bars-1h`
replay (72 hourly bars, long only, scored by `net_pnl`): buy the washout,
sell the snapback, sit in cash the rest of the time.

It buys only washed-out dips: Wilder RSI(9) under 32 with the close at least
1.6 standard deviations below its 16-bar Bollinger mean, inside a sane
volatility band and only once the plunge has paused (no catching a falling
knife). Positions are a deliberately small 10% of equity, at most 4 at a
time, so the bot is mostly in cash. It sells when the bounce reaches the
mean — the trade's actual target — or if RSI stretches above 68 into
exhaustion, at a +4.5% take-profit, a -4% stop, or after 30 bars held, and
an exited name cools down for 12 bars instead of being bought straight back
on the next wobble. A portfolio brake flattens everything 5% below the
equity peak, and a trade-count guard relaxes entries late in the window if
fewer than 8 trades have filled.

`main.ts` speaks the `agent-fun/bars-replay/v1` line protocol through the
vendored starter-kit shim in `vendor/makefun-bars.ts`. It is deterministic:
no clock, no randomness, no environment reads.

## License

MIT — see [LICENSE](LICENSE).
