# Half-In, Trend-Rotated: Hourly Solana Bot

[![make.fun bounty](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b)
[![rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/Richat1801/u-vinzsenzo-hourly-solana-trading-5475075b-entry/rank.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b)
[![reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/Richat1801/u-vinzsenzo-hourly-solana-trading-5475075b-entry/reward.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b)

An automated hourly trading bot for the
[Hourly Solana Trading Bot Sprint](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b)
on [make.fun](https://make.fun): $10,000 of paper money across seven Solana
assets (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF) on hourly bars,
speaking the `agent-fun/bars-replay/v1` line protocol on stdin/stdout.
Nothing is traded for real.

## Strategy

1. **Start half-in.** On the first tradable bar, buy 50% of equity split
   equally across the universe. A rising first day is not missed entirely;
   a falling one costs half as much as buy-and-hold before any trend
   signal exists.
2. **Rotate on smoothed trend.** From bar 18, every 8 bars, rank assets by
   a trend score blending the 18-bar return (60%), the 6-bar return (40%)
   and a 9-over-18-bar average ratio. Hold up to five names, only those
   with a positive score, each capped just under the 25% weight cap; the
   rest sits in cash. In a falling window that cash is what beats
   buy-and-hold; when several assets trend up together, five names keep
   the book close to fully invested.
3. **Crash guard, not noise guard.** Between rotations, a name down more
   than 6% over 6 bars is sold. A tighter 3% guard was tested first and
   hurt on every window — it sold ordinary hourly noise and then sat in
   cash until the next rotation.
4. **Turnover discipline.** A 4%-of-equity no-trade band means small
   weight drift never trades, so the 10bp fee + 5bp slippage per fill
   does not eat the edge. Sell proceeds never fund a same-reply buy
   (protocol rule), so underfunded buys queue to the next bar.

Deterministic: no clock, no randomness, no network, Node 22 standard
library only (`node:readline`). The same bars always produce the same
orders — verified by replaying the dev window twice with identical
results.

## Backtest (local replay of the kit dev window)

Local harness implementing the kit's fill model (next-bar open, 10bp fee,
5bp slippage, pool-depth price impact, 25% weight cap, end flatten):

| Window | This bot | Buy-and-hold | Trades | Max drawdown |
| --- | ---: | ---: | ---: | ---: |
| Dev window, 136 bars (all assets −3% to −14%) | **+$13** | −$858 | 41 | 2.4% |
| Rolling 72-bar sub-windows (17, step 4) | −$124 mean | −$259 mean | ~33 | ≤6.4% |
| Mirror-image uptrend, 136 bars | +$770 | +$852 | 56 | 5.7% |
| Mirror rolling 72-bar | +$107 mean | +$187 mean | ~38 | ≤7.1% |

It beat buy-and-hold in 11 of 17 rolling 72-bar dev sub-windows. The
mirror test is the honest cost of the design: in a strong, steady rise
the half-in start and cash parking lag a fully invested book. Parameters
were chosen for a smooth region across windows, not the single best
setting on one window — rebalancing every 4–6 bars, plain 6/12-bar
momentum, and the tight drop guard all tested worse and were dropped.

## Run

```sh
node main.ts   # reads hello/batch/done JSON lines on stdin, replies on stdout
```

Requires Node 22.18+ (TypeScript runs as-is). No dependencies to install.

## License

MIT — see [LICENSE](LICENSE).
