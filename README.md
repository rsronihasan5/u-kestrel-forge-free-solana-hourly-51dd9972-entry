# Dip-Tilt Rotation — Solana Hourly Bars

[![make.fun bounty](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972.svg)](https://make.fun/competitions/u-kestrel-forge-free-solana-hourly-51dd9972)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/rsronihasan5/u-kestrel-forge-free-solana-hourly-51dd9972-entry/rank.svg)](https://make.fun/competitions/u-kestrel-forge-free-solana-hourly-51dd9972)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/rsronihasan5/u-kestrel-forge-free-solana-hourly-51dd9972-entry/reward.svg)](https://make.fun/competitions/u-kestrel-forge-free-solana-hourly-51dd9972)

Entry for the [Free Solana Hourly Bars Sprint](https://make.fun/competitions/u-kestrel-forge-free-solana-hourly-51dd9972)
on [make.fun](https://make.fun): net PnL over a 72-hour forward window of
hourly bars (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), long-only,
25% max weight per asset, 10bp fees + 5bp slippage, fills one bar after the
decision bar, minimum 8 trades and 25% max drawdown guardrails.

## Strategy

Hourly momentum chasing whipsaws in this universe once fees and one-bar
latency are paid. On 72-hour slices of the dev window (and on the
time-reversed window as an up-market stress), a mostly-invested portfolio
tilted toward recent relative losers beat equal-weight buy-and-hold on most
slices, while concentrated momentum and aggressive cash timing did not.

- Score each asset by vol-normalised log returns over 3/6/12/24h.
- Target weight ∝ `exp(-0.85 × score)` (dip tilt), capped at 25% each.
- Exposure 95–100% normally; trimmed to 88%/75% in a broad 24h slide and
  capped under drawdown (≤75% past 6% DD, ≤55% past 10% DD).
- Rebalance every 12 bars, only when a weight is off target by ≥3% of
  equity (fee-aware turnover).
- Hard stop: exit any position down 15% from cost, checked every bar.
- Guardrail insurance: force a small rotation late if filled trades < 8.

## Run

Node 22, no dependencies. Speaks `agent-fun/bars-replay/v1` JSON lines on
stdin/stdout (implemented directly from the kit's `protocol.schema.json`):

```sh
node main.ts
```

Fully deterministic: no clock, randomness, network, or environment reads, so
the two grading executions produce byte-identical action logs.

## Dev-window check

`grade-local --driver process` on the kit's dev window (136 hourly bars, all
seven assets down 3–14%): net PnL −820.76 USDC on 10,000, 42 trades, max
drawdown 10.3%, 0 rejected orders, guardrails met, and the regrade
reproduced byte for byte. In offline slice tests (nine overlapping 72h
slices, equal-weight buy-and-hold as the comparator), the strategy's margin
over buy-and-hold summed to +141 USDC on the dev slices (6/9 slices ahead)
and +161 USDC on the time-reversed window used as an up-market stress
(3/9 slices ahead, larger wins than losses). Losing slices are included in
those sums; the final window is forward data, so none of this guarantees a
placement.

## License

MIT — see [LICENSE](LICENSE).
