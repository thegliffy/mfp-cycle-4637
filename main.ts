// Coyote Take-Profits: buy new coins early like the equal-weight baseline, then actively exit.
// Sell a whole holding when its mark value reaches TP (1.5x cost) or falls to SL (0.5x cost).
// Deterministic: no randomness, no clock, no network — pure batch replay of shipped data.
import { LAMPORTS_PER_SOL, runBot, type BuyInput, type SellInput } from './vendor/makefun-bot.ts';

const STAKE_LAMPORTS = LAMPORTS_PER_SOL / 20n;      // 0.05 SOL per coin
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 200n;    // 0.005 SOL
const MAX_SLIPPAGE_BPS = 10_000;
const TP_NUM = 3n, TP_DEN = 2n;   // sell at >= 1.5x cost
const SL_NUM = 1n, SL_DEN = 2n;   // cut at <= 0.5x cost

const candidates = new Set<string>();

await runBot({
  onBatch(state, batch) {
    const { caps } = state.hello;
    const tx = state.txFeeLamports();
    const orders: (SellInput | BuyInput)[] = [];
    let slots = caps.max_orders_per_batch;

    // 1) Exits first: free positions and cash before new buys.
    for (const [mint, hold] of state.positions) {
      if (slots <= 0) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.virtual_token_reserves <= 0n) continue;
      const exiting = [...state.pending.values()].some((p) => p.order.mint === mint);
      if (exiting) continue;
      // value = tokens * vq / vt  (lamports, floor)
      const value = (hold.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
      if (value * TP_DEN >= hold.cost_lamports * TP_NUM || value * SL_DEN <= hold.cost_lamports * SL_NUM) {
        orders.push({ side: 'sell', mint, token_amount: hold.token_amount.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
        slots -= 1;
      }
    }

    // 2) Entries: same shape as the baseline, minus coins we already exited.
    const exited = new Set<string>();
    let free = state.freeCashLamports();
    let open = caps.max_open_positions - state.committedPositionCount();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') candidates.add(e.mint);
      if (!candidates.has(e.mint)) continue;
      const curve = state.curves.get(e.mint);
      if (curve === undefined || curve.complete) {
        candidates.delete(e.mint);
        continue;
      }
      const cap = state.maxBuyLamports(e.mint);
      if (cap < MIN_BUY_LAMPORTS) continue;
      candidates.delete(e.mint);
      if (exited.has(e.mint)) continue;
      const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
      if (slots <= 0 || open <= 0 || free < amount + tx) continue;
      orders.push({ side: 'buy', mint: e.mint, quote_lamports: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      free -= amount + tx;
      open -= 1;
      slots -= 1;
    }
    return orders;
  },
});
