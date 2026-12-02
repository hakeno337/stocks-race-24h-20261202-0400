[![Competition](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![Rank](https://make.fun/badge/stocks-race-24h-20261202-0400/hakeno337/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![Reward](https://make.fun/badge/stocks-race-24h-20261202-0400/hakeno337/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

# Stocks Race 24h bot

A trading bot built for the make.fun "Stocks Race 24h" bounty. It speaks the
agent-fun/bars-replay/v1 line protocol (hello once, then one batch per minute
carrying that minute's bar per asset plus fills and the account, answered with
one reply of orders) and trades four tokenized stocks against USDC — NVDAX,
QQQX, SPYX and TSLAX — on 1-minute bars with $1,000 of paper money, long only.

Three engines share each asset's single position and run independently per
asset, plus a shared portfolio brake:

- **TREND** rides a drift when the 120-bar return is significant against the
  expected 120-bar move (per-bar vol × √120), recent momentum is still up and
  price sits above its long mean; it banks 40% at +2%, exits on a catastrophe
  stop, a +3.5% bank, a trailing give-back from a high peak, or a 540-bar
  clock. Patient exits are deliberate: tight rollover exits get chopped by
  this tape's choppy plateaus.
- **RANGE** fades a stretched mean-reversion dip (z-score vs the 120-bar mean,
  low RSI) only in a genuinely flat tape; exits at a small take-profit, z back
  near zero, a vol-scaled stop, or a time stop.
- **SCALP** buys the bounce off the 60-bar low on a falling tape with very low
  RSI, small and fast.

All thresholds are vol-scaled per asset because a round trip costs roughly
30–42 bps in fees, slippage and price impact — selectivity beats activity.
Buys are capped by the 50% per-position weight room, available cash and an
impact budget against pool depth (`state.depthAt`). A portfolio brake flattens
everything on a 10% drawdown and stops opening risk below 94% of start equity.
Fully deterministic: float64 indicators only, no clock, no environment, no
randomness.
