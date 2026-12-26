// Pump.fun 6H Paper Sprint bot — written from scratch for this entry.
//
// Idea in one paragraph: most bonding curves are noise or rugs, and the
// ~1.25% curve fee plus a fixed tx fee on every order punishes churn, so
// this bot only probes coins that already show broad, sustained buying
// (many distinct buyers, buy volume dominating sell volume, price rising
// over a few hundred slots) and that already hold enough real SOL reserve
// that a meaningful order fits under the 1%-of-reserve size cap. Every
// position gets a hard stop-loss, a partial take-profit, a trailing exit
// after a strong run, a creator-dump exit, and a time stop, because on
// pump.fun the exit matters more than the entry. A pacing fallback relaxes
// the entry bar late in the window so the >=20-coin round-trip guardrail
// is met even in a quiet tape, and total exposure is capped far below the
// 50% drawdown guardrail. Everything is deterministic: no clock, no
// randomness, explicit tie-breaking by mint address.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// ---- tunables -------------------------------------------------------------
const MIN_RESERVE = 10n * SOL; // real SOL reserve needed before we touch a coin
const MAX_RESERVE = 80n * SOL; // near graduation the curve math changes; skip
const SIZE_BPS_OF_RESERVE = 92n; // order = 0.92% of real reserve (cap is 1%)
const MIN_ORDER = 50_000_000n; // 0.05 SOL floor (guardrail needs >= 0.01)
const MAX_ORDER = 600_000_000n; // 0.60 SOL ceiling per probe
const MAX_EXPOSURE = 2_500_000_000n; // 2.5 SOL total cost across open positions
const STOP_RATIO = 0.92; // hard stop: estimated net value <= 92% of cost
const TP1_RATIO = 1.15; // sell half here, once
const TP2_RATIO = 1.4; // sell everything here
const TRAIL_ARM = 1.3; // trailing exit arms once peak ratio reaches this
const TRAIL_GIVEBACK = 0.82; // ...and fires at 82% of the peak ratio
const SOFT_TIME_SLOTS = 350; // ~2.3 min: exit if not working
const HARD_TIME_SLOTS = 3_600; // ~24 min: exit regardless
const STALE_SLOTS = 600; // no trades for ~4 min while held: exit
const COOLDOWN_SLOTS = 4_000; // per-mint re-entry cooldown after an exit
const MAX_ENTRIES_PER_MINT = 2;
const WINDOW_SLOTS = 216_000; // 24h at ~2.5 slots/sec, for guardrail pacing
const TARGET_COINS = 26; // round-trip guardrail is 20; keep a margin

interface MintStats {
  creator: string | null;
  creatorSold: boolean;
  lastTradeSlot: number;
  buyVol: number; // decayed, SOL
  sellVol: number; // decayed, SOL
  buyCount: number; // decayed
  sellCount: number; // decayed
  biggestBuy: number; // decayed largest single buy, SOL
  buyers: Map<string, number>; // buyer -> last slot seen (pruned)
  priceTrail: Array<[number, number]>; // [slot, price] samples
  decayedAt: number;
}

interface Held {
  entrySlot: number;
  peakRatio: number;
  tp1Done: boolean;
}

const stats = new Map<string, MintStats>();
const held = new Map<string, Held>();
const boughtBig = new Set<string>(); // mints with a filled buy >= 0.01 SOL
const roundTripped = new Set<string>(); // mints bought big and later sold
const lastExitSlot = new Map<string, number>();
const entryCount = new Map<string, number>();
let firstSlot = -1;
let lastPruneSlot = -1;

function statsFor(mint: string, slot: number): MintStats {
  let s = stats.get(mint);
  if (s === undefined) {
    s = {
      creator: null,
      creatorSold: false,
      lastTradeSlot: slot,
      buyVol: 0,
      sellVol: 0,
      buyCount: 0,
      sellCount: 0,
      biggestBuy: 0,
      buyers: new Map(),
      priceTrail: [],
      decayedAt: slot,
    };
    stats.set(mint, s);
  }
  return s;
}

// Exponential decay with a ~350-slot half-life-ish horizon, applied lazily.
function decay(s: MintStats, slot: number): void {
  const dt = slot - s.decayedAt;
  if (dt <= 0) return;
  const f = Math.exp(-dt / 500);
  s.buyVol *= f;
  s.sellVol *= f;
  s.buyCount *= f;
  s.sellCount *= f;
  s.biggestBuy *= f;
  s.decayedAt = slot;
}

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (c === undefined || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

// Estimated net SOL (lamports, as a float) for selling `tokens` right now:
// constant-product gross out, minus ~1.25% curve fees, minus the tx fee.
function estSellNet(state: BotState, mint: string, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (c === undefined || tokens === 0n) return 0;
  const vq = Number(c.virtual_quote_reserves);
  const vt = Number(c.virtual_token_reserves);
  const t = Number(tokens);
  if (vq <= 0 || vt <= 0) return 0;
  const gross = (vq * t) / (vt + t);
  return gross * 0.9875 - Number(state.txFeeLamports());
}

function ingest(state: BotState, batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) {
      boughtBig.add(f.mint);
      if (!held.has(f.mint)) {
        held.set(f.mint, { entrySlot: f.slot, peakRatio: 1, tp1Done: false });
      }
    }
    if (f.side === 'sell' && boughtBig.has(f.mint)) roundTripped.add(f.mint);
  }
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const s = statsFor(e.mint, e.slot);
      s.creator = e.creator;
    } else if (e.event === 'TradeEvent') {
      const s = statsFor(e.mint, e.slot);
      decay(s, e.slot);
      s.lastTradeSlot = e.slot;
      const sol = Number(BigInt(e.quote_amount)) / 1e9;
      if (e.is_buy) {
        s.buyVol += sol;
        s.buyCount += 1;
        if (sol > s.biggestBuy) s.biggestBuy = sol;
        s.buyers.set(e.user, e.slot);
        if (s.buyers.size > 400) {
          // Deterministic prune: drop the oldest-seen buyers.
          const sorted = [...s.buyers.entries()].sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1));
          for (let i = 0; i < sorted.length - 300; i++) s.buyers.delete(sorted[i][0]);
        }
      } else {
        s.sellVol += sol;
        s.sellCount += 1;
        if (s.creator !== null && e.user === s.creator) s.creatorSold = true;
      }
      const p = priceOf(state, e.mint);
      const trail = s.priceTrail;
      if (p > 0 && (trail.length === 0 || e.slot - trail[trail.length - 1][0] >= 40)) {
        trail.push([e.slot, p]);
        while (trail.length > 40) trail.shift();
      }
    }
  }
  // Drop stats for long-dead coins we do not hold, to bound memory.
  if (batch.slot - lastPruneSlot >= 5_000) {
    lastPruneSlot = batch.slot;
    for (const [mint, s] of stats) {
      if (!state.positions.has(mint) && batch.slot - s.lastTradeSlot > 30_000) stats.delete(mint);
    }
  }
}

// Price change vs the sample closest to `lookback` slots ago (0 if unknown).
function momentum(s: MintStats, slot: number, lookback: number): number {
  const trail = s.priceTrail;
  if (trail.length < 2) return 0;
  const now = trail[trail.length - 1][1];
  let base = 0;
  for (const [sl, p] of trail) {
    if (sl <= slot - lookback) base = p;
    else break;
  }
  if (base <= 0) return 0;
  return now / base - 1;
}

function recentBuyers(s: MintStats, slot: number): number {
  let n = 0;
  for (const sl of s.buyers.values()) if (slot - sl <= 1_200) n++;
  return n;
}

function pendingMints(state: BotState): Set<string> {
  const out = new Set<string>();
  for (const p of state.pending.values()) out.add(p.order.mint);
  return out;
}

function exits(state: BotState, batch: Batch, pending: Set<string>): OrderInput[] {
  const orders: OrderInput[] = [];
  const mints = [...state.positions.keys()].sort();
  for (const mint of mints) {
    const pos = state.positions.get(mint)!;
    const h = held.get(mint) ?? { entrySlot: batch.slot, peakRatio: 1, tp1Done: false };
    held.set(mint, h);
    const cost = Number(pos.cost_lamports);
    if (cost <= 0) continue;
    const ratio = estSellNet(state, mint, pos.token_amount) / cost;
    if (ratio > h.peakRatio) h.peakRatio = ratio;
    if (pending.has(mint)) continue;
    const s = stats.get(mint);
    const age = batch.slot - h.entrySlot;
    const curve = state.curves.get(mint);
    let sellAll = false;
    let sellHalf = false;
    let slippage = 1_500;
    if (curve !== undefined && curve.complete) continue; // harness closes it
    if (s !== undefined && s.creatorSold) { sellAll = true; slippage = 4_000; }
    else if (ratio <= STOP_RATIO) { sellAll = true; slippage = 4_000; }
    else if (ratio >= TP2_RATIO) sellAll = true;
    else if (h.peakRatio >= TRAIL_ARM && ratio <= h.peakRatio * TRAIL_GIVEBACK) sellAll = true;
    else if (age >= HARD_TIME_SLOTS) sellAll = true;
    else if (s !== undefined && batch.slot - s.lastTradeSlot >= STALE_SLOTS && age >= 300) sellAll = true;
    else if (age >= SOFT_TIME_SLOTS && ratio < 1.08) sellAll = true;
    else if (!h.tp1Done && ratio >= TP1_RATIO) sellHalf = true;
    if (sellAll) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: slippage });
      lastExitSlot.set(mint, batch.slot);
      held.delete(mint);
    } else if (sellHalf) {
      const half = pos.token_amount / 2n;
      if (half > 0n) {
        orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: 1_200 });
        h.tp1Done = true;
      }
    }
  }
  return orders;
}

interface Candidate {
  mint: string;
  score: number;
  size: bigint;
}

function entries(state: BotState, batch: Batch, pending: Set<string>, exitCount: number): OrderInput[] {
  const slot = batch.slot;
  const committed = state.committedPositionCount();
  const room = state.hello.caps.max_open_positions - committed;
  if (room <= 0) return [];
  let exposure = 0n;
  for (const p of state.positions.values()) exposure += p.cost_lamports;
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') exposure += BigInt(p.order.quote_lamports);
  }
  if (exposure >= MAX_EXPOSURE) return [];

  // Guardrail pacing: how far behind the round-trip target are we?
  const elapsed = firstSlot >= 0 ? slot - firstSlot : 0;
  const frac = Math.min(1, elapsed / WINDOW_SLOTS);
  const have = roundTripped.size + state.positions.size;
  const behind = have < TARGET_COINS * frac * 0.8;
  const desperate = frac > 0.55 && have < TARGET_COINS;
  const relax = desperate ? 2 : behind ? 1 : 0;

  // Only coins that traded in this batch can be fresh entries; in desperate
  // mode also scan everything still active so the guardrail gets met.
  const consider = new Set<string>();
  for (const e of batch.events) if (e.event === 'TradeEvent' && e.is_buy) consider.add(e.mint);
  if (desperate && slot % 250 < 40) {
    for (const [mint, s] of stats) if (slot - s.lastTradeSlot <= 600) consider.add(mint);
  }

  const cands: Candidate[] = [];
  for (const mint of consider) {
    if (state.positions.has(mint) || pending.has(mint)) continue;
    if ((entryCount.get(mint) ?? 0) >= MAX_ENTRIES_PER_MINT) continue;
    const lastExit = lastExitSlot.get(mint);
    if (lastExit !== undefined && slot - lastExit < COOLDOWN_SLOTS) continue;
    const curve = state.curves.get(mint);
    const s = stats.get(mint);
    if (curve === undefined || s === undefined || curve.complete) continue;
    const reserve = curve.real_quote_reserves;
    if (reserve < MIN_RESERVE || reserve > MAX_RESERVE) continue;
    if (s.creatorSold) continue;
    decay(s, slot);
    const mom = momentum(s, slot, 1000);
    const buyers = recentBuyers(s, slot);
    const flowRatio = s.buyVol / Math.max(0.05, s.sellVol);
    const whaleShare = s.buyVol > 0 ? s.biggestBuy / s.buyVol : 1;

    let ok: boolean;
    if (relax === 0) {
      ok = mom >= 0.15 && mom <= 0.9 && flowRatio >= 2.6 && s.buyCount >= 9 && buyers >= 8 && whaleShare <= 0.45 && s.buyVol >= 1.2;
    } else if (relax === 1) {
      ok = mom >= 0.04 && flowRatio >= 1.4 && s.buyCount >= 5 && buyers >= 4 && whaleShare <= 0.65;
    } else {
      ok = flowRatio >= 0.9 && s.buyCount >= 3 && buyers >= 3 && mom >= -0.05;
    }
    if (!ok) continue;

    let size = (reserve * SIZE_BPS_OF_RESERVE) / 10_000n;
    if (relax === 2) size = size / 2n; // guardrail probes stay small
    if (size < MIN_ORDER) size = MIN_ORDER;
    if (size > MAX_ORDER) size = MAX_ORDER;
    const cap = state.maxBuyLamports(mint);
    if (size > (cap * 95n) / 100n) size = (cap * 95n) / 100n;
    if (size < 12_000_000n) continue; // must clear the 0.01 SOL round-trip bar
    if (size > state.freeCashLamports() - state.txFeeLamports()) continue;
    if (exposure + size > MAX_EXPOSURE) continue;

    const score = mom * 3 + Math.min(2, flowRatio - 1) + Math.min(1, buyers / 20) - whaleShare * 0.5;
    cands.push({ mint, score, size });
  }
  cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  const orders: OrderInput[] = [];
  const maxNew = Math.min(room, relax === 2 ? 3 : 2, 16 - exitCount);
  for (const c of cands.slice(0, Math.max(0, maxNew))) {
    orders.push({ side: 'buy', mint: c.mint, quote_lamports: c.size, max_slippage_bps: 900 });
    entryCount.set(c.mint, (entryCount.get(c.mint) ?? 0) + 1);
  }
  return orders;
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    ingest(state, batch);
    const pending = pendingMints(state);
    const sellOrders = exits(state, batch, pending);
    const buyOrders = entries(state, batch, pending, sellOrders.length);
    return [...sellOrders, ...buyOrders].slice(0, state.hello.caps.max_orders_per_batch);
  },
});
