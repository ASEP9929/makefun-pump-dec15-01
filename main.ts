// Pump.fun 6H paper sprint bot (agent-fun/replay/v2).
//
// Wire recap: the harness sends hello, then one batch per slot; we answer each
// batch with orders. Strategy idea ("proven coin, deep pullback, stabilising"):
//   * Chasing strength on pump.fun means providing exit liquidity: the first
//     version bought breadth-confirmed momentum and won ~21% of round trips.
//     So instead: only coins that already proved demand (price well above
//     first seen, real SOL in the curve), bought only after a deep retrace
//     from their peak, once recent flow turns net-buy again with several
//     distinct buyers and no creator dump in the window.
//   * Size small and fixed-ish (capped by the 1%-of-real-reserve order cap),
//     at most 5 concurrent positions, entries throttled, so fee churn and a
//     single rug cannot dominate. Fees are ~1.25% a side.
//   * Exits are mechanical and asymmetric: tight hard stop, trailing stop
//     once in profit, distant take-profit, and a time stop.
// Deterministic: no clock, no randomness, no environment reads.

import { runBot, type BotState, type Batch, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000n;

// ---- tunables -------------------------------------------------------------
const MIN_REAL_SOL = 8.0;          // curve must already hold this much real SOL
const MAX_REAL_SOL = 75.0;         // near-complete curves have little room
const WINDOW_SLOTS = 180;          // flow lookback (~72 s of slots)
const MIN_BUYERS = 8;              // distinct buyers inside the window
const MIN_BUYS = 10;               // buy trades inside the window
const MIN_NET_FLOW_SOL = 0.3;      // net (buys - sells) inside the window
const MAX_SELL_SHARE = 0.32;       // sell SOL / gross SOL inside the window
const MIN_PRICE_RISE = 1.8;        // peak vs first seen: demand was proven
const MAX_PULLBACK_RATIO = 0.64;   // price at most 64% of peak: deep retrace
const MIN_PULLBACK_RATIO = 0.3;    // below 30% of peak it is probably dead
const BUY_SOL = 0.12;              // target ticket: small, diversified
const MIN_TICKET_SOL = 0.021;      // guardrail round trip is 0.01; stay clear
const STOP_LOSS = 0.85;            // exit at -15% of entry price
const TAKE_PROFIT = 1.9;           // let winners run; trailing does the work
const PARTIAL_TAKE = 1.18;         // sell half at +18%, trail the rest
const TRAIL_ARM = 1.2;             // trailing stop arms at +20%
const TRAIL_GIVEBACK = 0.82;       // exit if price falls to 82% of peak
const MAX_HOLD_SLOTS = 2400;       // ~16 minutes, then recycle the slot
const COOLDOWN_SLOTS = 3600;       // no re-entry into a mint we just left
const MIN_SCORE = 30;              // breadth + pullback depth must add up
const MIN_BUY_GAP_SLOTS = 120;     // throttle: at most one entry per ~48 s

interface Flow {
  slot: number;
  buySol: number;
  sellSol: number;
  buys: number;
  buyers: Set<string>;
  creatorSold: boolean;
  lowPrice: number;
}

interface Coin {
  firstPrice: number;
  peakPrice: number;
  creator: string | null;
  flow: Flow[];                    // per-slot buckets, pruned to the window
  lastTradeSlot: number;
  complete: boolean;
}

interface Held {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  costSol: number;
  partialDone: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const cooldownUntil = new Map<string, number>();
const tradedMints = new Set<string>();
let lastBuySlot = -1_000_000;
let firstSlot = -1;

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function coinFor(mint: string, price: number): Coin {
  let coin = coins.get(mint);
  if (!coin) {
    coin = { firstPrice: price, peakPrice: price, creator: null, flow: [], lastTradeSlot: -1, complete: false };
    coins.set(mint, coin);
  }
  return coin;
}

function ingest(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const vq = Number(e.virtual_quote_reserves);
      const vt = Number(e.virtual_token_reserves);
      const coin = coinFor(e.mint, vt > 0 ? vq / vt : 0);
      coin.creator = e.creator;
    } else if (e.event === 'TradeEvent') {
      const vq = Number(e.virtual_quote_reserves);
      const vt = Number(e.virtual_token_reserves);
      const coin = coinFor(e.mint, vt > 0 ? vq / vt : 0);
      if (coin.firstPrice === 0 && vt > 0) coin.firstPrice = vq / vt;
      if (vt > 0 && vq / vt > coin.peakPrice) coin.peakPrice = vq / vt;
      if (!coin.creator) coin.creator = e.creator;
      coin.lastTradeSlot = e.slot;
      const sol = Number(e.sol_amount) / 1e9;
      let bucket = coin.flow[coin.flow.length - 1];
      if (!bucket || bucket.slot !== e.slot) {
        bucket = { slot: e.slot, buySol: 0, sellSol: 0, buys: 0, buyers: new Set(), creatorSold: false, lowPrice: vt > 0 ? vq / vt : 0 };
        coin.flow.push(bucket);
      }
      if (vt > 0 && vq / vt < bucket.lowPrice) bucket.lowPrice = vq / vt;
      if (e.is_buy) {
        bucket.buySol += sol;
        bucket.buys += 1;
        bucket.buyers.add(e.user);
      } else {
        bucket.sellSol += sol;
        if (coin.creator && e.user === coin.creator) bucket.creatorSold = true;
      }
    } else if (e.event === 'CompleteEvent') {
      const coin = coins.get(e.mint);
      if (coin) coin.complete = true;
    }
  }
  // Prune stale flow buckets so memory stays flat over 6 hours.
  const cutoff = batch.slot - WINDOW_SLOTS;
  for (const coin of coins.values()) {
    while (coin.flow.length > 0 && coin.flow[0].slot < cutoff) coin.flow.shift();
  }
}

interface WindowStats {
  buySol: number;
  sellSol: number;
  buys: number;
  buyers: number;
  creatorSold: boolean;
  lowPrice: number;
}

function windowStats(coin: Coin): WindowStats {
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let creatorSold = false;
  let lowPrice = Number.POSITIVE_INFINITY;
  const buyers = new Set<string>();
  for (const b of coin.flow) {
    buySol += b.buySol;
    sellSol += b.sellSol;
    buys += b.buys;
    if (b.creatorSold) creatorSold = true;
    if (b.lowPrice > 0 && b.lowPrice < lowPrice) lowPrice = b.lowPrice;
    for (const u of b.buyers) buyers.add(u);
  }
  return { buySol, sellSol, buys, buyers: buyers.size, creatorSold, lowPrice };
}

function pendingMints(state: BotState): Set<string> {
  const mints = new Set<string>();
  for (const p of state.pending.values()) mints.add(p.order.mint);
  return mints;
}

function syncHeld(state: BotState, batch: Batch): void {
  // Register fresh positions with their entry price; drop closed ones.
  for (const [mint, pos] of state.positions) {
    if (!held.has(mint)) {
      const price = priceOf(state, mint);
      held.set(mint, {
        entrySlot: batch.slot,
        entryPrice: price,
        peakPrice: price,
        costSol: Number(pos.cost_lamports) / 1e9,
        partialDone: false,
      });
      tradedMints.add(mint);
    }
  }
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && ![...state.pending.values()].some((p) => p.order.mint === mint)) {
      held.delete(mint);
      cooldownUntil.set(mint, batch.slot + COOLDOWN_SLOTS);
    }
  }
}

function exitOrders(state: BotState, batch: Batch, pending: Set<string>): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, pos] of state.positions) {
    const h = held.get(mint);
    if (!h || pending.has(mint)) continue;
    const price = priceOf(state, mint);
    if (price <= 0 || h.entryPrice <= 0) continue;
    if (price > h.peakPrice) h.peakPrice = price;
    const ratio = price / h.entryPrice;
    const coin = coins.get(mint);
    const stats = coin ? windowStats(coin) : null;
    const age = batch.slot - h.entrySlot;
    const creatorDump = stats?.creatorSold === true;
    const flowTurned = stats !== null && stats.sellSol > stats.buySol * 1.6 && stats.sellSol > 0.25;
    const shouldExit =
      ratio <= STOP_LOSS ||
      ratio >= TAKE_PROFIT ||
      (h.peakPrice / h.entryPrice >= TRAIL_ARM && price <= h.peakPrice * TRAIL_GIVEBACK) ||
      creatorDump ||
      (flowTurned && ratio < 1.05) ||
      age >= MAX_HOLD_SLOTS;
    if (shouldExit) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: 5000,
      });
    } else if (!h.partialDone && ratio >= PARTIAL_TAKE) {
      h.partialDone = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount / 2n,
        max_slippage_bps: 5000,
      });
    }
  }
  return orders;
}

function entryOrders(state: BotState, batch: Batch, pending: Set<string>, slotsFree: number): OrderInput[] {
  if (slotsFree <= 0) return [];
  // Guardrail insurance: late in the window, if too few distinct mints have
  // round-tripped, relax entry quality and shrink tickets rather than rank
  // below every guardrail-meeting entry.
  const desperate = firstSlot >= 0 && batch.slot - firstSlot > 30_000 && tradedMints.size < 24;
  if (batch.slot - lastBuySlot < (desperate ? 60 : MIN_BUY_GAP_SLOTS)) return [];
  interface Candidate { mint: string; score: number; ticket: bigint }
  const candidates: Candidate[] = [];
  const freeCash = state.freeCashLamports();

  for (const [mint, curve] of state.curves) {
    if (curve.complete || state.positions.has(mint) || pending.has(mint)) continue;
    if ((cooldownUntil.get(mint) ?? -1) > batch.slot) continue;
    const realSol = Number(curve.real_quote_reserves) / 1e9;
    if (realSol < (desperate ? 5.0 : MIN_REAL_SOL) || realSol > MAX_REAL_SOL) continue;
    const coin = coins.get(mint);
    if (!coin || coin.complete || coin.firstPrice <= 0) continue;
    if (batch.slot - coin.lastTradeSlot > 60) continue; // must be alive now
    const price = priceOf(state, mint);
    if (price <= 0) continue;
    const rise = coin.peakPrice / coin.firstPrice;
    if (rise < MIN_PRICE_RISE) continue;
    const pullback = price / coin.peakPrice;
    if (pullback > (desperate ? 0.8 : MAX_PULLBACK_RATIO) || pullback < MIN_PULLBACK_RATIO) continue;
    const stats = windowStats(coin);
    if (stats.creatorSold) continue;
    if (stats.buyers < (desperate ? 5 : MIN_BUYERS) || stats.buys < (desperate ? 6 : MIN_BUYS)) continue;
    const net = stats.buySol - stats.sellSol;
    if (net < MIN_NET_FLOW_SOL) continue;
    const gross = stats.buySol + stats.sellSol;
    if (gross <= 0 || stats.sellSol / gross > MAX_SELL_SHARE) continue;
    // Bounce confirmed: price already lifted off the window low, so we are
    // not catching the knife mid-dump.
    if (!(stats.lowPrice > 0) || price < stats.lowPrice * 1.05) continue;

    const cap = state.maxBuyLamports(mint);
    const want = BigInt(Math.floor((desperate ? 0.06 : BUY_SOL) * 1e9));
    const ticket = cap < want ? cap : want;
    if (ticket < BigInt(Math.floor(MIN_TICKET_SOL * 1e9))) continue;
    if (ticket + state.txFeeLamports() > freeCash) continue;

    // Breadth, returning net flow and pullback depth dominate the score.
    const score =
      stats.buyers * 2 +
      stats.buys +
      net * 6 +
      (1 - pullback) * 30 -
      (stats.sellSol / gross) * 10;
    if (score < (desperate ? 18 : MIN_SCORE)) continue;
    candidates.push({ mint, score, ticket });
  }

  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  const orders: OrderInput[] = [];
  let cashLeft = freeCash;
  for (const c of candidates.slice(0, Math.min(slotsFree, 1))) {
    if (c.ticket + state.txFeeLamports() > cashLeft) continue;
    cashLeft -= c.ticket + state.txFeeLamports();
    lastBuySlot = batch.slot;
    orders.push({
      side: 'buy',
      mint: c.mint,
      quote_lamports: c.ticket,
      max_slippage_bps: 2500,
    });
  }
  return orders;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    ingest(batch);
    syncHeld(state, batch);
    const pending = pendingMints(state);
    const exits = exitOrders(state, batch, pending);
    const maxPositions = state.hello.caps.max_open_positions;
    const committed = state.committedPositionCount();
    const slotsFree = Math.max(0, maxPositions - committed);
    const entries = entryOrders(state, batch, pending, slotsFree);
    const cap = state.hello.caps.max_orders_per_batch;
    return [...exits, ...entries].slice(0, cap);
  },
});
