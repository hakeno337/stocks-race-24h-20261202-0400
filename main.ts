// Stocks Race 24h bot for make.fun (agent-fun/bars-replay/v1).
// Trades NVDAX, QQQX, SPYX, TSLAX vs USDC on 1-minute bars, long only.
//
// Design: three engines share each asset's single long position and run
// independently per asset, plus one shared portfolio brake.
//   TREND - rides a slow drift when the long-window return is clearly up.
//   RANGE - fades a stretched dip only in a genuinely flat tape.
//   SCALP - buys a bounce off the low on a falling tape, small and fast.
// A round trip costs roughly 30-42 bps (10 bps fee + 5 bps slippage per
// side plus price impact), so every entry threshold is vol-scaled per
// asset: SPYX barely moves (per-bar sd ~1.4 bps) while NVDAX is wild
// (~9.4 bps), and fixed-bps thresholds would misfire on both.
// Deterministic: float64 indicators only, no clock, no environment,
// no randomness. Money stays in bigint quote units (1 USDC = 1e6);
// prices are used only as ratios, so no price scale is assumed.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

type Engine = 'trend' | 'range' | 'scalp';

interface AssetState {
  closes: number[]; // raw close values as float64 (ratios only)
  posEngine: Engine | null;
  entryPrice: number; // close at the entry decision bar
  entryBar: number;
  peakPrice: number; // highest close since entry
  pendingEngine: Engine | null; // engine of a buy sent last batch
  cooldownUntil: number;
  consecLosses: number;
  negTrendBars: number; // consecutive bars with negative long return
  tookProfit: boolean; // trend partial profit already banked
}

const START_EQUITY = 1_000_000_000n; // 1,000 USDC in quote units
const MIN_NOTIONAL = 1_000_000n; // 1 USDC

const assets = new Map<string, AssetState>();
let barCount = 0;
let peakEquity = 0;
let sizeMult = 1;
let brakeUntil = -1;
let riskOff = false;

function asset(sym: string): AssetState {
  let a = assets.get(sym);
  if (a === undefined) {
    a = {
      closes: [], posEngine: null, entryPrice: 0, entryBar: -1,
      peakPrice: 0, pendingEngine: null, cooldownUntil: -1,
      consecLosses: 0, negTrendBars: 0, tookProfit: false,
    };
    assets.set(sym, a);
  }
  return a;
}

function mean(xs: number[], n: number, end: number): number {
  let s = 0;
  for (let i = end - n; i < end; i++) s += xs[i]!;
  return s / n;
}

function std(xs: number[], n: number, end: number, m: number): number {
  let s = 0;
  for (let i = end - n; i < end; i++) { const d = xs[i]! - m; s += d * d; }
  return Math.sqrt(s / n);
}

function ema(xs: number[], period: number): number {
  const k = 2 / (period + 1);
  let e = xs[0]!;
  for (let i = 1; i < xs.length; i++) e = xs[i]! * k + e * (1 - k);
  return e;
}

function rsi(closes: number[], period: number): number {
  const n = closes.length;
  if (n <= period) return 50;
  let gain = 0, loss = 0;
  for (let i = n - period; i < n; i++) {
    const d = closes[i]! - closes[i - 1]!;
    if (d > 0) gain += d; else loss -= d;
  }
  if (loss === 0) return gain > 0 ? 100 : 50;
  const rs = gain / loss;
  return 100 - 100 / (1 + rs);
}

// Per-bar volatility: stdev of the last 120 simple returns, floored so a
// dead-flat stretch cannot make thresholds collapse to zero.
function barVol(closes: number[]): number {
  const n = closes.length;
  const w = Math.min(120, n - 1);
  if (w < 20) return 0.001;
  let m = 0;
  const rets: number[] = [];
  for (let i = n - w; i < n; i++) {
    const r = closes[i]! / closes[i - 1]! - 1;
    rets.push(r); m += r;
  }
  m /= w;
  let s = 0;
  for (const r of rets) { const d = r - m; s += d * d; }
  return Math.max(Math.sqrt(s / w), 0.00008);
}

// Buy notional for a target weight, capped by weight room, cash share and
// an impact budget (notional <= impactBps/10000 * min pool depth).
function buySize(state: BarsState, sym: string, weight: number, impactBps: number, cashLeft: bigint): bigint {
  const equity = Number(state.equity);
  let want = Math.floor(weight * sizeMult * equity);
  const room = Number(state.weightRoom(sym));
  if (want > room) want = room;
  if (BigInt(want) > cashLeft) want = Number(cashLeft);
  const depth = state.depthAt(sym);
  if (depth !== null && depth.length > 0) {
    let minD = depth[0]!;
    for (const d of depth) if (d < minD) minD = d;
    // depth is in USDC raw units (1e6 per USDC) = quote units here
    const cap = Math.floor((impactBps / 10_000) * Number(minD));
    if (want > cap) want = cap;
  }
  // round down to whole USDC
  want = Math.floor(want / 1_000_000) * 1_000_000;
  return BigInt(want);
}

await runBars({
  onBatch(state: BarsState) {
    const orders: OrderInput[] = [];
    barCount++;
    const seq = state.seq;
    const equityN = Number(state.equity);

    // ---- portfolio brake bookkeeping ----
    if (equityN > peakEquity) peakEquity = equityN;
    const dd = peakEquity > 0 ? 1 - equityN / peakEquity : 0;
    if (equityN < 0.94 * Number(START_EQUITY)) riskOff = true;
    if (riskOff && equityN > 0.985 * Number(START_EQUITY)) riskOff = false;

    let flattenAll = false;
    if (dd >= 0.10 && seq > brakeUntil) {
      flattenAll = true;
      sizeMult = 0.5;
      brakeUntil = seq + 240;
    }
    if (brakeUntil >= 0 && seq > brakeUntil && sizeMult < 1) sizeMult = 1;

    let cashLeft = state.cash;

    for (const sym of state.symbols.keys()) {
      const a = asset(sym);
      const closeBI = state.close(sym);
      if (closeBI === null) continue;
      const c = Number(closeBI);
      a.closes.push(c);
      if (a.closes.length > 720) a.closes.shift();
      const closes = a.closes;
      const n = closes.length;
      const pos = state.positions.get(sym);
      const held = pos !== undefined && pos.qty > 0n;

      // adopt a position whose fill landed after our buy last batch
      if (held && a.posEngine === null) {
        a.posEngine = a.pendingEngine ?? 'range';
        a.entryPrice = closes.length >= 2 ? closes[closes.length - 2]! : c;
        a.entryBar = seq - 1;
        a.peakPrice = c;
        a.tookProfit = false;
      }
      if (!held && a.posEngine !== null) {
        // position closed (our sell filled, or end flatten): book the trip
        const pnl = a.entryPrice > 0 ? c / a.entryPrice - 1 : 0;
        if (pnl < 0) a.consecLosses++; else a.consecLosses = 0;
        a.posEngine = null;
        a.pendingEngine = null;
      }
      a.pendingEngine = null;
      if (held && c > a.peakPrice) a.peakPrice = c;

      if (state.warmingUp) continue;

      const sd = barVol(closes);

      // ---------------- exits ----------------
      if (held && a.posEngine !== null) {
        const gain = a.entryPrice > 0 ? c / a.entryPrice - 1 : 0;
        // trend partial: bank 40% once a ride is up 2%+, let the rest run
        if (a.posEngine === 'trend' && !a.tookProfit && gain >= 0.02 && pos !== undefined) {
          const part = (pos.qty * 40n) / 100n;
          if (part > 0n) {
            orders.push({ side: 'sell', symbol: sym, qty: part, max_slippage_bps: 500 });
            a.tookProfit = true;
            continue;
          }
        }
        const peakGain = a.entryPrice > 0 ? a.peakPrice / a.entryPrice - 1 : 0;
        const dropFromPeak = a.peakPrice > 0 ? 1 - c / a.peakPrice : 0;
        const age = seq - a.entryBar;
        let sell = false;
        if (flattenAll || riskOff) sell = true;
        if (a.posEngine === 'trend') {
          // Patient exits: this tape is one step up, a choppy plateau and
          // a fade, and tight rollover exits get chopped by plateau noise.
          // Only a catastrophe, a banked big ride, a real trailing
          // give-back from a high peak, or the clock ends a trend trade.
          if (gain <= -0.011) sell = true; // catastrophe stop
          if (gain >= 0.035) sell = true; // bank a big ride
          const trail = Math.min(0.016, Math.max(0.007, 60 * sd));
          if (peakGain >= 0.015 && dropFromPeak >= trail) sell = true;
          if (age >= 540) sell = true;
        } else if (a.posEngine === 'range') {
          const stop = Math.min(0.02, Math.max(0.007, 85 * sd));
          const tp = Math.max(0.005, 55 * sd);
          if (gain >= tp) sell = true;
          if (gain <= -stop) sell = true;
          if (age >= 210) sell = true;
          if (n >= 120 && gain >= 0.0045) {
            const m = mean(closes, 120, n);
            const z = (c - m) / Math.max(std(closes, 120, n, m), m * 0.00008);
            if (z >= 0.2) sell = true;
          }
        } else { // scalp
          const stop = Math.min(0.012, Math.max(0.004, 55 * sd));
          if (gain >= 0.005) sell = true;
          if (gain <= -stop) sell = true;
          if (age >= 30) sell = true;
        }
        if (sell && pos !== undefined) {
          orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: 500 });
          // trend exits cool down longer: re-chasing the same move right
          // after banking it buys the top of an exhausted rally
          const baseCd = a.posEngine === 'trend' ? 90 : 20;
          a.cooldownUntil = seq + baseCd + 20 * Math.min(a.consecLosses, 3);
          a.posEngine = null; // avoid double-sell next batch before fill lands
          a.entryBar = seq; // reuse as "exit decided" marker via posEngine null
          continue;
        }
        continue; // one position per asset: no adds while held
      }

      // ---------------- entries ----------------
      if (riskOff || flattenAll) continue;
      if (seq < a.cooldownUntil) continue;
      if (n < 130) continue;
      // Runway: the window is 1,440 bars (per the spec) and everything
      // still held at the end is flattened at the last close, so a late
      // entry has truncated upside but full downside. Trend holds need
      // ~420 bars, range/scalp holds ~170.
      const barsLeft = 1440 - seq;
      if (barsLeft < 30) continue;

      const rsi14 = rsi(closes, 14);
      const ema20 = ema(closes.slice(-160), 20);
      const ema50 = ema(closes.slice(-160), 50);

      // TREND: a 120-bar drift clearly positive, price above its mean,
      // but not a vertical blow-off (do not chase a spike top: require
      // price within a vol-scaled band above its 20-bar EMA).
      let entered = false;
      if (n >= 121 && barsLeft >= 470) {
        const ret120 = c / closes[n - 121]! - 1;
        const ret60 = c / closes[n - 61]! - 1;
        const m120t = mean(closes, 120, n);
        // significance vs the expected 120-bar move: sd * sqrt(120) ~ 11*sd
        const need = Math.max(0.0035, 9 * sd);
        const chase = c / ema20 - 1;
        // ret60 > 0 and price at/above its short EMA: the long window
        // stays positive long after a rally dies (its lookback still
        // holds the dip), so without this the bot re-buys the fade
        if (ret120 > need && ret60 > 0 && c > m120t * 1.0003 &&
            chase >= -2 * sd && chase <= Math.max(0.02, 160 * sd)) {
          const strength = Math.min(1, ret120 / 0.012);
          const w = 0.24 + 0.21 * strength; // 0.24 .. 0.45 of equity
          const amt = buySize(state, sym, w, 12, cashLeft);
          if (amt >= MIN_NOTIONAL) {
            orders.push({ side: 'buy', symbol: sym, notional_quote_units: amt, max_slippage_bps: 500 });
            cashLeft -= amt;
            a.pendingEngine = 'trend';
            entered = true;
          }
        }
      }
      if (entered) continue;

      // RANGE: stretched dip in a flat tape.
      if (barsLeft >= 170) {
        const m120 = mean(closes, 120, n);
        const s120 = Math.max(std(closes, 120, n, m120), m120 * 0.00008);
        const z = (c - m120) / s120;
        // (guard: with fewer than 180 bars the lookback mean would read
        // off the front of the array and poison the comparison)
        const mOld = n >= 180 ? mean(closes, 120, n - 60) : m120;
        const migrating = Math.abs(m120 / mOld - 1);
        const emaGap = Math.abs(ema20 / ema50 - 1);
        // never fade a genuine long-window downtrend (the end-of-window
        // fade makes late dip-buys toxic); early bars have no 360 window
        const longRet = n >= 361 ? c / closes[n - 361]! - 1 : 0;
        if (z <= -2.1 && rsi14 <= 38 && migrating <= 0.005 && emaGap <= Math.max(0.004, 30 * sd) && longRet >= -0.002) {
          const amt = buySize(state, sym, 0.30, 6, cashLeft);
          if (amt >= MIN_NOTIONAL) {
            orders.push({ side: 'buy', symbol: sym, notional_quote_units: amt, max_slippage_bps: 500 });
            cashLeft -= amt;
            a.pendingEngine = 'range';
            entered = true;
          }
        }
      }
      if (entered) continue;

      // SCALP: bounce off the 60-bar low on a falling tape.
      if (barsLeft >= 170) {
        let low60 = Infinity;
        for (let i = n - 60; i < n; i++) if (closes[i]! < low60) low60 = closes[i]!;
        const gap = ema50 / ema20 - 1; // > 0 when fast EMA is below slow
        const bounced = c / low60 - 1;
        if (gap >= Math.max(0.0006, 5 * sd) && rsi14 <= 32 &&
            bounced >= 5 * sd && bounced <= 0.01 && c > closes[n - 2]!) {
          const amt = buySize(state, sym, 0.15, 6, cashLeft);
          if (amt >= MIN_NOTIONAL) {
            orders.push({ side: 'buy', symbol: sym, notional_quote_units: amt, max_slippage_bps: 500 });
            cashLeft -= amt;
            a.pendingEngine = 'scalp';
          }
        }
      }
    }

    return orders.slice(0, 16);
  },
});
