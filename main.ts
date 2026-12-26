import { runBars } from './vendor/makefun-bars.ts';
import type { OrderInput } from './vendor/makefun-bars.ts';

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
  entry: number | null; // filled buy price of the open position, null when flat
  held: number; // batches the open position has been held
  lastExit: number | null; // seq of the batch whose fills carried the last exit
}

const syms = new Map<string, SymState>();

function sym(symbol: string): SymState {
  let s = syms.get(symbol);
  if (s === undefined) {
    s = { closes: [], entry: null, held: 0, lastExit: null };
    syms.set(symbol, s);
  }
  return s;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) sym(bar.symbol).closes.push(Number(bar.c));
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const s = sym(fill.symbol);
      if (fill.side === 'buy') {
        s.entry = Number(fill.price);
        s.held = 0;
      } else {
        s.entry = null;
        s.lastExit = batch.seq;
      }
    }
    if (state.warmingUp) return [];

    const sells: OrderInput[] = [];
    const buys: OrderInput[] = [];
    const share = state.cash / BigInt(state.hello.symbols.length);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    for (const { symbol } of state.hello.symbols) {
      const s = sym(symbol);
      const closes = s.closes;
      const n = closes.length;
      const last = n === 0 ? null : closes[n - 1]!;
      if (s.entry !== null) {
        s.held++;
        if (last !== null && (last >= s.entry * TAKE || last <= s.entry * STOP || s.held >= MAX_HELD)) {
          const pos = state.positions.get(symbol);
          if (pos !== undefined && pos.qty > 0n) {
            sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE });
          }
        }
        continue;
      }
      if (last === null || n <= LOOKBACK) continue;
      if (s.lastExit !== null && batch.seq - s.lastExit < REENTRY) continue;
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
