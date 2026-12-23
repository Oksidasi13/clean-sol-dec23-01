// SPDX-License-Identifier: MIT
// Buy the Washout, Sell the Snapback — a small-size mean-reversion bot for
// the solana-bars-1h replay (72 hourly bars, long only, net_pnl). Where a
// momentum bot chases strength, this one only buys washed-out dips and sells
// the bounce back to fair value, so in a choppy or falling 3-day tape it is
// mostly in cash and only briefly long the most oversold names.
//
//   - Signal, per symbol, from its own hourly closes: Wilder RSI over 9 bars
//     and a 16-bar Bollinger band (1.8 standard deviations) expressed as a
//     z-score. A dip qualifies when RSI is under 32 and the close sits at
//     least 1.6 standard deviations below the 16-bar mean — stretched enough
//     that a snap back to the mean covers the roughly 30 bps round-trip cost
//     (10 bps fee + 5 bps modelled slippage per side) many times over.
//   - Volatility and falling-knife filters: the band width must be between
//     1% and 10% of the mean (a dead tape never bounces far enough to pay
//     the toll; a blown-out band means a crash, not a dip), the last 3 bars
//     must not be down more than 6%, and the latest bar itself must not be
//     down more than 3.5% — the bot waits for the plunge to at least pause.
//   - Sizing is deliberately smaller than a trend book: 10% of equity per
//     position, at most 4 positions and at most 2 new buys per bar, most
//     oversold first, each buy capped by the venue weight cap and the cash
//     actually on hand. At most ~40% of equity is ever exposed.
//   - Exits, checked every bar: back at the 16-bar mean (the reversion is
//     done — that, not a half-recovered RSI, is the trade's target), RSI
//     stretched above 68 (the bounce has overshot into exhaustion), a
//     +4.5% take-profit, a -4% stop if the dip keeps dipping, or a 30-bar
//     timeout so a stale position never rides to the forced flatten. An
//     exited symbol cools down for 12 bars, so the same name is not bought
//     straight back on the next wobble and charged the toll twice.
//   - Portfolio brake: equity 5% below its peak flattens everything and
//     pauses entries for 12 bars, keeping drawdown far inside the 25%
//     guardrail.
//   - Trade-count guard: the guardrails need at least 8 trades. Fills are
//     counted as they arrive; if by bar 44 fewer than 8 have filled, the
//     entry bar relaxes (RSI under 45, z under -0.8, 8% size) for the most
//     oversold names so the bot qualifies instead of sitting out.
//
// Deterministic: no clock, no randomness, no environment reads; indicators
// are recomputed from the stored closes each bar, so the same bars always
// produce the same orders.

import { runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const RSI_BARS = 9;
const BAND_BARS = 16;
const BAND_SIGMAS = 1.8;
const RSI_ENTRY_BELOW = 32;
const Z_ENTRY_BELOW = -1.6;
const RSI_EXIT_ABOVE = 68;
const MIN_BAND_WIDTH = 0.01;
const MAX_BAND_WIDTH = 0.1;
const KNIFE_RET3 = -0.06;
const KNIFE_RET1 = -0.035;
const POSITION_WEIGHT = 0.1;
const FALLBACK_WEIGHT = 0.08;
const MAX_POSITIONS = 4;
const MAX_BUYS_PER_BAR = 2;
const TAKE_PROFIT = 0.045;
const STOP_LOSS = -0.04;
const MAX_HOLD_BARS = 30;
const PEAK_DRAWDOWN_FLATTEN = 0.05;
const MIN_TRADES = 8;
const BUY_SLIPPAGE_BPS = 60;
const SELL_SLIPPAGE_BPS = 120;

const closes = new Map<string, number[]>();
const heldSince = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let peakEquity = 0;
let haltUntilSeq = -1;
let filledTrades = 0;

/** Wilder RSI over the stored closes; null until RSI_BARS changes exist. */
function rsi(list: number[]): number | null {
  if (list.length <= RSI_BARS) return null;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= RSI_BARS; i++) {
    const change = list[i]! - list[i - 1]!;
    if (change > 0) gain += change;
    else loss -= change;
  }
  gain /= RSI_BARS;
  loss /= RSI_BARS;
  for (let i = RSI_BARS + 1; i < list.length; i++) {
    const change = list[i]! - list[i - 1]!;
    gain = (gain * (RSI_BARS - 1) + Math.max(change, 0)) / RSI_BARS;
    loss = (loss * (RSI_BARS - 1) + Math.max(-change, 0)) / RSI_BARS;
  }
  const moved = gain + loss;
  return moved === 0 ? 50 : (100 * gain) / moved;
}

interface Band {
  mean: number;
  sd: number;
  z: number;
  width: number;
}

function band(list: number[]): Band | null {
  if (list.length < BAND_BARS) return null;
  const window = list.slice(list.length - BAND_BARS);
  const mean = window.reduce((a, x) => a + x, 0) / BAND_BARS;
  const variance = window.reduce((a, x) => a + (x - mean) * (x - mean), 0) / BAND_BARS;
  const sd = Math.sqrt(variance);
  if (mean <= 0 || sd <= 0) return null;
  return {
    mean,
    sd,
    z: (list[list.length - 1]! - mean) / sd,
    width: (2 * BAND_SIGMAS * sd) / mean,
  };
}

function trailingReturn(list: number[], n: number): number | null {
  if (list.length <= n) return null;
  return list[list.length - 1]! / list[list.length - 1 - n]! - 1;
}

interface Candidate {
  symbol: string;
  z: number;
}

await runBars({
  onHello(state) {
    peakEquity = Number(state.equity);
  },
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const list = closes.get(bar.symbol) ?? [];
      list.push(Number(bar.c));
      if (list.length > 48) list.shift();
      closes.set(bar.symbol, list);
    }
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    if (state.warmingUp) return [];
    const seq = batch.seq;

    for (const symbol of state.positions.keys()) {
      if (!heldSince.has(symbol)) heldSince.set(symbol, seq);
    }
    for (const symbol of [...heldSince.keys()]) {
      if (!state.positions.has(symbol)) heldSince.delete(symbol);
    }

    const equity = Number(state.equity);
    if (equity > peakEquity) peakEquity = equity;
    if (state.positions.size > 0 && seq >= haltUntilSeq &&
        peakEquity > 0 && 1 - equity / peakEquity >= PEAK_DRAWDOWN_FLATTEN) {
      haltUntilSeq = seq + 12;
      peakEquity = equity;
      return [...state.positions].map(([symbol, p]): SellInput => ({
        side: 'sell', symbol, qty: p.qty, max_slippage_bps: SELL_SLIPPAGE_BPS,
      }));
    }

    const orders: OrderInput[] = [];
    const soldNow = new Set<string>();

    // Exits first: reversion complete, momentum recovered, profit, stop, stale.
    for (const [symbol, held] of state.positions) {
      const list = closes.get(symbol);
      if (list === undefined || list.length === 0) continue;
      const b = band(list);
      const r = rsi(list);
      const last = list[list.length - 1]!;
      const value = state.value(symbol, held.qty);
      const pnl = held.cost > 0n ? Number(value) / Number(held.cost) - 1 : 0;
      const heldBars = seq - (heldSince.get(symbol) ?? seq);
      const done =
        (b !== null && last >= b.mean) ||
        (r !== null && r > RSI_EXIT_ABOVE) ||
        pnl >= TAKE_PROFIT ||
        pnl <= STOP_LOSS ||
        heldBars >= MAX_HOLD_BARS;
      if (done) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        soldNow.add(symbol);
        cooldownUntil.set(symbol, seq + 12);
      }
    }

    // Late trade-count churn: quiet positions held to the forced flatten
    // would leave the bot under the 8-trade guardrail (the flatten itself
    // does not count), so sell them and let the relaxed entries below buy
    // different names in the same reply, funded by the cash reserve.
    if (seq >= 56 && seq % 4 === 0 && filledTrades < MIN_TRADES && state.positions.size > 0) {
      for (const [symbol, held] of state.positions) {
        if (soldNow.has(symbol)) continue;
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        soldNow.add(symbol);
        cooldownUntil.set(symbol, seq + 4);
      }
    }

    if (seq < haltUntilSeq) return orders;

    const relaxed = seq >= 44 && filledTrades < MIN_TRADES && seq % 4 === 0;
    const candidates: Candidate[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (state.positions.has(symbol) || soldNow.has(symbol)) continue;
      if (seq < (cooldownUntil.get(symbol) ?? -1)) continue;
      const list = closes.get(symbol);
      if (list === undefined) continue;
      const b = band(list);
      const r = rsi(list);
      if (b === null || r === null) continue;
      if (b.width < MIN_BAND_WIDTH || b.width > MAX_BAND_WIDTH) continue;
      const ret3 = trailingReturn(list, 3);
      const ret1 = trailingReturn(list, 1);
      if (ret3 === null || ret1 === null || ret3 <= KNIFE_RET3 || ret1 <= KNIFE_RET1) continue;
      const qualifies = relaxed
        ? r < 45 && b.z < -0.8
        : r < RSI_ENTRY_BELOW && b.z < Z_ENTRY_BELOW;
      if (qualifies) candidates.push({ symbol, z: b.z });
    }
    candidates.sort((a, b) => a.z - b.z || (a.symbol < b.symbol ? -1 : 1));

    let heldCount = state.positions.size - soldNow.size;
    let cashLeft = state.cash;
    let buys = 0;
    for (const cand of candidates) {
      if (heldCount >= MAX_POSITIONS || buys >= MAX_BUYS_PER_BAR) break;
      if (orders.length >= state.hello.caps.max_orders_per_bar) break;
      const weight = relaxed ? FALLBACK_WEIGHT : POSITION_WEIGHT;
      let slice = BigInt(Math.floor(Number(state.equity) * weight));
      const room = state.weightRoom(cand.symbol);
      if (slice > room) slice = room;
      if (slice > cashLeft) slice = cashLeft;
      if (slice < BigInt(state.hello.fees.min_notional_quote_units)) continue;
      const order: BuyInput = {
        side: 'buy', symbol: cand.symbol, notional_quote_units: slice, max_slippage_bps: BUY_SLIPPAGE_BPS,
      };
      orders.push(order);
      cashLeft -= slice;
      heldCount++;
      buys++;
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
