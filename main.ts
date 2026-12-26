import { runBars } from './vendor/makefun-bars.ts';
import type { OrderInput } from './vendor/makefun-bars.ts';

// Dip-buy / take-profit / stop / time-exit strategy.
//
// The exit thresholds (TAKE / STOP) are measured against the price recorded on
// the buy fill in batch.fills, not against the cost carried on state.positions.
// The fill price is the exact level the strategy entered at on this holding:
// it is set once per buy fill and cleared on the next sell fill, so +6% / -5%
// mean "+/- from where this position actually traded". Position cost, by
// contrast, is a total in quote units with fees folded in, not a per-unit
// price — dividing it by qty still bakes the buy fee into the reference level,
// and re-buys can average it away from the latest entry. Both would silently
// move where the take-profit and stop trigger, so the fill price is the anchor.

const LOOKBACK = 24; // bars for the dip comparison and the knife filter
const DIP = 0.04; // latest close at least this far below the close 24 bars earlier
const KNIFE = 1.01; // latest close must still be above min(last 24 closes) times this
const TAKE = 1.06; // exit: close at least +6% over the entry fill price
const STOP = 0.95; // exit: close at most -5% under it
const MAX_HELD = 72; // exit: held for this many batches
const REENTRY = 12; // batches to wait after an exit before buying the symbol again
const SLIPPAGE = 100; // max_slippage_bps on every order
const BPS = 10_000n;

interface SymState {
  closes: number[]; // every close seen so far, float64
  entryFillPrice: number | null; // filled buy price of the open position, null when flat
  batchesHeld: number; // batches the open position has been held
  lastExitBatchSeq: number | null; // seq of the batch whose fills carried the last exit
}

const symStates = new Map<string, SymState>();

function stateFor(symbol: string): SymState {
  let s = symStates.get(symbol);
  if (s === undefined) {
    s = { closes: [], entryFillPrice: null, batchesHeld: 0, lastExitBatchSeq: null };
    symStates.set(symbol, s);
  }
  return s;
}

function shouldExit(lastClose: number | null, entryFillPrice: number, batchesHeld: number): boolean {
  return (
    lastClose !== null &&
    (lastClose >= entryFillPrice * TAKE || lastClose <= entryFillPrice * STOP || batchesHeld >= MAX_HELD)
  );
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) stateFor(bar.symbol).closes.push(Number(bar.c));
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const s = stateFor(fill.symbol);
      if (fill.side === 'buy') {
        s.entryFillPrice = Number(fill.price);
        s.batchesHeld = 0;
      } else {
        s.entryFillPrice = null;
        s.lastExitBatchSeq = batch.seq;
      }
    }
    if (state.warmingUp) return [];

    const sells: OrderInput[] = [];
    const buys: OrderInput[] = [];
    const share = state.cash / BigInt(state.hello.symbols.length);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    for (const { symbol } of state.hello.symbols) {
      const s = stateFor(symbol);
      const closes = s.closes;
      const n = closes.length;
      const last = n === 0 ? null : closes[n - 1]!;
      if (s.entryFillPrice !== null) {
        s.batchesHeld++;
        if (shouldExit(last, s.entryFillPrice, s.batchesHeld)) {
          const pos = state.positions.get(symbol);
          if (pos !== undefined && pos.qty > 0n) {
            sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE });
          }
        }
        continue;
      }
      if (last === null || n <= LOOKBACK) continue;
      if (s.lastExitBatchSeq !== null && batch.seq - s.lastExitBatchSeq < REENTRY) continue;
      const ref = closes[n - 1 - LOOKBACK]!;
      let low = last;
      for (let i = n - LOOKBACK; i < n; i++) if (closes[i]! < low) low = closes[i]!;
      if (last > ref * (1 - DIP) || last <= low * KNIFE) continue;
      let amount = (state.equity * 5n) / 100n;
      const room = state.weightRoom(symbol);
      if (room < amount) amount = room;
      if (share < amount) amount = share;
      if (amount < minNotional) continue;
      buys.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: SLIPPAGE });
    }
    return [...sells, ...buys].slice(0, state.hello.caps.max_orders_per_bar);
  },
});
