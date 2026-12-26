// Oversold Bounce — Solana 1H bar paper-trading bot.
// Bounty: u-bryanphan-solana-1h-bar-paper-e74995a9
//
// Buy the washout, not the chase: RSI(14) under 32 while price is
// still above the 50-bar EMA, so the dip is a pullback inside an
// uptrend rather than a falling knife. Candidates rank by how
// oversold they are; the best two get 16% and 10% of equity.
// Leave when RSI recovers past 62, the bounce pays 8%, or the
// dip deepens 7% below cost and admits it was a knife after all.
// Deterministic: no clock, no randomness, no own I/O.
import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const MAX_SLIPPAGE_BPS = 700;
const HISTORY = 120; // bars kept per symbol, plenty for every window

type Bars = { closes: number[]; highs: number[]; lows: number[] };
const history = new Map<string, Bars>();
let barsSeen = 0;

function remember(symbol: string, high: number, low: number, close: number): Bars {
  let bars = history.get(symbol);
  if (!bars) {
    bars = { closes: [], highs: [], lows: [] };
    history.set(symbol, bars);
  }
  bars.closes.push(close);
  bars.highs.push(high);
  bars.lows.push(low);
  if (bars.closes.length > HISTORY) {
    bars.closes.shift();
    bars.highs.shift();
    bars.lows.shift();
  }
  return bars;
}

function ema(values: number[], span: number): number {
  const weight = 2 / (span + 1);
  let average = values[0];
  for (let i = 1; i < values.length; i++) {
    average += (values[i] - average) * weight;
  }
  return average;
}

function rsi(closes: number[], period: number): number {
  if (closes.length <= period) return 50;
  let gains = 0;
  let losses = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const change = closes[i] - closes[i - 1];
    if (change > 0) gains += change;
    else losses -= change;
  }
  if (losses === 0) return 100;
  return 100 - 100 / (1 + gains / losses);
}

// Turn target weights into orders. Cut symbols are sold in full;
// the rest are trimmed or topped up toward their target. Buys are
// sized from cash on hand only, and moves smaller than 1.2% of
// equity are treated as dust so fees do not eat the edge.
function ordersToward(
  state: any,
  targets: Map<string, number>,
  cut: Set<string>,
): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = Number(state.equity);
  const dust = equity * 0.012;
  let cash = Number(state.cash);
  for (const symbol of state.hello.symbols.map((e: any) => e.symbol)) {
    const position = state.positions.get(symbol);
    const held = position ? Number(state.value(symbol, position.qty)) : 0;
    if (cut.has(symbol)) {
      if (position && position.qty > 0n) {
        orders.push({
          side: 'sell', symbol, qty: position.qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
      continue;
    }
    const delta = (targets.get(symbol) ?? 0) * equity - held;
    if (delta < -dust && position && position.qty > 0n) {
      const sellValue = Math.min(held, -delta);
      const qty = sellValue >= held * 0.97
        ? position.qty
        : (position.qty * BigInt(Math.floor(sellValue))) /
          BigInt(Math.max(1, Math.floor(held)));
      if (qty > 0n) {
        orders.push({
          side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    } else if (delta > dust && cash > dust) {
      const spend = Math.min(delta, cash * 0.97, Number(state.weightRoom(symbol)));
      if (spend > dust) {
        orders.push({
          side: 'buy', symbol,
          notional_quote_units: BigInt(Math.floor(spend)),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        cash -= spend;
      }
    }
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      remember(bar.symbol, Number(bar.h), Number(bar.l), Number(bar.c));
    }
    if (state.warmingUp) return [];
    barsSeen += 1;

    const cut = new Set<string>();
    const candidates: { symbol: string; score: number }[] = [];
    for (const { symbol } of state.hello.symbols) {
      const bars = history.get(symbol);
      if (!bars || bars.closes.length < 60) continue;
      const closes = bars.closes;
      const last = closes[closes.length - 1];
      const longTrend = ema(closes.slice(-80), 50);
      const strength = rsi(closes, 14);
      const position = state.positions.get(symbol);
      const heldValue = position ? Number(state.value(symbol, position.qty)) : 0;
      const cost = position ? Number(position.cost) : 0;

      if (position && position.qty > 0n && cost > 0 &&
          (strength > 62 || heldValue > cost * 1.08 || heldValue < cost * 0.93)) {
        cut.add(symbol);
        continue;
      }
      if (strength < 32 && last > longTrend) {
        candidates.push({ symbol, score: 32 - strength });
      } else if (position && position.qty > 0n) {
        candidates.push({ symbol, score: -0.001 });
      }
    }

    if (barsSeen % 2 !== 1 && cut.size === 0) return [];
    candidates.sort(
      (a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1),
    );
    const targets = new Map<string, number>();
    [0.16, 0.10].forEach((weight, i) => {
      if (candidates[i]) targets.set(candidates[i].symbol, weight);
    });
    return ordersToward(state, targets, cut);
  },
});
