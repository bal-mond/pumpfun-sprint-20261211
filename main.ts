// Pump.fun Paper Sprint bot — mature-momentum + dip-bounce, risk-managed.
// Paper only: decisions are a pure function of harness batches (no clock, no
// randomness, no network, no I/O), so both graded executions match byte for byte.
//
// Lessons baked in from the kit pilots / dev window:
//  * fresh launches are mostly bundled dumps -> require maturity (age or a
//    long observed tape) and many distinct buyers, no single-wallet dominance;
//  * the 1%-of-real-reserve order cap means size must be pyramided in tranches
//    as a curve proves itself; false starts stay tiny, runners get size;
//  * fees are ~1.25% round-trip plus 0.000105 SOL/order, so tiny churn loses;
//  * guardrail: >=20 coins with a >=0.01 SOL round trip, drawdown <=50% ->
//    exposure cap + small probes if main entries lag the pace.

import { runBot, type BotState, type Batch, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1e9;
const FEE = 0.0125; // protocol+creator fallback, for liquidation estimates

// --- tunable parameters (chosen mid-region, not a dev-window spike) ---
const P = {
  window: 45,            // slots of tape for the momentum signal
  minAge: 350,           // slots since create (unknown-age coins need tape)
  minTapeUnknown: 25,    // trades observed if created_slot is unknown
  minNet: 3.5,           // net SOL inflow in window (strong flow only: weak momentum lost on dev)
  minBuys: 4,
  minBuyers: 4,
  maxBuyerShare: 0.62,
  minUp: 0.04,           // price rise across window
  maxUp: 1.6,            // already ran too far in one window: skip
  nearHigh: 0.93,
  accel: 0.75,           // newer-half net >= accel * older-half net
  minRq: 20, maxRq: 84,  // only curves already carrying real SOL (near-graduation zone)
  dipWindow: 2200, dipMin: 0.28, dipMax: 0.52, dipMinRq: 999, // dip entries lost on dev: disabled
  initial: 0.05, add: 0.15, maxStake: 0.8, minBuy: 0.011,
  maxExposure: 3.0,      // SOL of cost across open positions (capital preservation)
  stopLoss: 0.12, trailArm: 0.07, trail: 0.24, trailWide: 0.34,
  takeProfit: 2.2,       // +220% liquidation vs cost: bank it
  maxHold: 1700,         // slots
  stale: 260,            // no trades on held coin for this long: exit
  cooldown: 220,
  maxEntriesPerCoin: 2,
  buySlip: 1800, sellSlip: 10000,
  probe: 0.013, probeTarget: 24,
};

interface Tick { slot: number; buy: boolean; sol: number; user: string; price: number; rq: number }
interface Book {
  created: number | null; creator: string; ticks: Tick[];
  entries: number; coolUntil: number; lastTrade: number;
  devSold: boolean;
}
interface Held {
  since: number; peak: number; committed: number; lastAddPrice: number;
  kind: 'main' | 'dip' | 'probe'; selling: boolean; adds: number;
}

const books = new Map<Pubkey, Book>();
const held = new Map<Pubkey, Held>();
const roundTripped = new Set<Pubkey>();
const boughtCoins = new Map<Pubkey, number>(); // filled buy lamports per coin
let firstSlot = -1;
let probeInFlight: Pubkey | null = null;

function book(mint: Pubkey): Book {
  let b = books.get(mint);
  if (!b) { b = { created: null, creator: '', ticks: [], entries: 0, coolUntil: -1, lastTrade: -1, devSold: false }; books.set(mint, b); }
  return b;
}
function priceOf(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}
// What selling the whole holding would roughly net now (curve + fees).
function liquidation(state: BotState, mint: Pubkey): number {
  const pos = state.positions.get(mint); const c = state.curves.get(mint);
  if (!pos || !c) return 0;
  const t = Number(pos.token_amount), vq = Number(c.virtual_quote_reserves), vt = Number(c.virtual_token_reserves);
  if (t <= 0 || vt <= 0) return 0;
  return (t * vq) / (vt + t) * (1 - FEE) / SOL; // SOL, matching cost units
}
function pendingSide(state: BotState, mint: Pubkey, side: string): boolean {
  for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === side) return true;
  return false;
}
interface Signal { score: number; kind: 'main' | 'dip' }
function signal(state: BotState, mint: Pubkey, slot: number): Signal | null {
  const b = books.get(mint); const c = state.curves.get(mint);
  if (!b || !c || c.complete) return null;
  if (b.devSold) return null;
  const rq = Number(c.real_quote_reserves) / SOL;
  const age = b.created === null ? null : slot - b.created;
  if (age !== null && age < P.minAge) return null;
  if (age === null && b.ticks.length < P.minTapeUnknown) return null;
  const now = priceOf(state, mint);
  if (now <= 0) return null;

  // --- momentum: accelerating, broad-based inflow near the window high ---
  if (rq >= P.minRq && rq <= P.maxRq) {
    const w = b.ticks.filter(t => t.slot > slot - P.window);
    if (w.length >= P.minBuys) {
      let net = 0, buys = 0, buySol = 0, high = 0, older = 0, newer = 0;
      const buyers = new Map<string, number>();
      for (const t of w) {
        const signed = t.buy ? t.sol : -t.sol;
        net += signed;
        if (t.slot > slot - P.window / 2) newer += signed; else older += signed;
        if (t.buy) { buys++; buySol += t.sol; buyers.set(t.user, (buyers.get(t.user) ?? 0) + t.sol); }
        if (t.price > high) high = t.price;
      }
      const startPrice = w[0].price;
      const up = startPrice > 0 ? now / startPrice - 1 : 0;
      let topShare = 0;
      for (const v of buyers.values()) topShare = Math.max(topShare, buySol > 0 ? v / buySol : 1);
      if (net >= P.minNet && buys >= P.minBuys && buyers.size >= P.minBuyers &&
          topShare <= P.maxBuyerShare && up >= P.minUp && up <= P.maxUp &&
          high > 0 && now >= P.nearHigh * high && newer >= P.accel * Math.max(older, 0) &&
          w[w.length - 1].buy) {
        return { score: net * Math.min(buyers.size, 10) / (1 + rq * 0.05), kind: 'main' };
      }
    }
  }
  // --- dip-bounce: sharp fall from a real high, buyers stepping back in ---
  if (rq >= P.dipMinRq && rq <= P.maxRq) {
    let high = 0, highRq = 0;
    for (const t of b.ticks) if (t.slot > slot - P.dipWindow && t.price > high) { high = t.price; highRq = t.rq; }
    if (high > 0 && highRq >= P.dipMinRq) {
      const dd = 1 - now / high;
      const recent = b.ticks.slice(-6);
      const rBuys = recent.filter(t => t.buy).length;
      const rNet = recent.reduce((s, t) => s + (t.buy ? t.sol : -t.sol), 0);
      if (dd >= P.dipMin && dd <= P.dipMax && recent.length >= 4 && rBuys >= 3 &&
          recent[recent.length - 1].buy && rNet > 0) {
        return { score: dd * rq * 0.1, kind: 'dip' };
      }
    }
  }
  return null;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const tx = Number(state.txFeeLamports()) / SOL;
  let free = Number(state.freeCashLamports()) / SOL;

  // --- ingest events into tapes; track fills for guardrail accounting ---
  const touched: Pubkey[] = [];
  for (const e of batch.events) {
    const b = book(e.mint);
    if (e.event === 'CreateEvent') { b.created = e.slot; b.creator = e.creator; }
    else if (e.event === 'TradeEvent') {
      const vq = Number(BigInt(e.virtual_quote_reserves)), vt = Number(BigInt(e.virtual_token_reserves));
      b.ticks.push({ slot: e.slot, buy: e.is_buy, sol: Number(BigInt(e.quote_amount)) / SOL, user: e.user, price: vt > 0 ? vq / vt : 0, rq: Number(BigInt(e.real_quote_reserves)) / SOL });
      if (b.ticks.length > 4000) b.ticks.splice(0, b.ticks.length - 4000);
      b.lastTrade = e.slot;
      if (!e.is_buy && b.creator && e.user === b.creator) b.devSold = true;
      if (!touched.includes(e.mint)) touched.push(e.mint);
    }
  }
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') boughtCoins.set(f.mint, (boughtCoins.get(f.mint) ?? 0) + Number(BigInt(f.quote_lamports)));
    else if ((boughtCoins.get(f.mint) ?? 0) >= 10_000_000) roundTripped.add(f.mint);
  }
  // prune held records for coins no longer held / pending
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && !pendingSide(state, mint, 'buy') && !pendingSide(state, mint, 'sell')) {
      held.delete(mint);
      if (probeInFlight === mint) probeInFlight = null;
    }
  }

  // --- exits first: stop, trail, take-profit, time, stale, dev-sell ---
  let exposure = 0;
  for (const [mint, pos] of state.positions) exposure += Number(pos.cost_lamports) / SOL;
  for (const [mint, pos] of state.positions) {
    const h = held.get(mint);
    const cost = Number(pos.cost_lamports) / SOL;
    const value = liquidation(state, mint);
    if (!h) { held.set(mint, { since: slot, peak: value, committed: cost, lastAddPrice: priceOf(state, mint), kind: 'main', selling: false, adds: 0 }); continue; }
    h.committed = Math.max(h.committed, cost);
    if (value > h.peak) h.peak = value;
    if (h.selling && !pendingSide(state, mint, 'sell')) h.selling = false; // failed/rejected sell: retry
    if (h.selling || pendingSide(state, mint, 'sell')) continue;
    const b = books.get(mint);
    const trail = cost > 0 && h.peak >= cost * 1.6 ? P.trailWide : P.trail;
    let exit = false;
    if (h.kind === 'probe') exit = true; // probes round-trip immediately
    else if (cost > 0 && value <= cost * (1 - P.stopLoss)) exit = true;
    else if (cost > 0 && value >= cost * (1 + P.takeProfit)) exit = true;
    else if (cost > 0 && h.peak >= cost * (1 + P.trailArm) && value <= h.peak * (1 - trail)) exit = true;
    else if (slot - h.since >= P.maxHold) exit = true;
    else if (b && b.lastTrade > 0 && slot - b.lastTrade >= P.stale && value < cost * 1.05) exit = true;
    else if (b?.devSold && value < cost * 1.1) exit = true;
    if (exit && orders.length < maxOrders) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: P.sellSlip });
      h.selling = true;
      const bb = book(mint); bb.coolUntil = slot + P.cooldown;
      exposure -= cost; free += value; // approximate; cash check stays conservative via freeCash next batch
    }
  }

  const slotsFree = () => state.hello.caps.max_open_positions - state.committedPositionCount() -
    orders.filter(o => o.side === 'buy' && !state.positions.has(o.mint) && !pendingSide(state, o.mint, 'buy')).length;

  // --- pyramid adds into strength (only while signal-ish flow continues) ---
  for (const [mint, pos] of state.positions) {
    const h = held.get(mint);
    if (!h || h.kind === 'probe' || h.selling || pendingSide(state, mint, 'buy')) continue;
    if (orders.length >= maxOrders) break;
    const cost = Number(pos.cost_lamports) / SOL;
    if (cost >= P.maxStake || exposure >= P.maxExposure) continue;
    const value = liquidation(state, mint);
    if (value < cost * 1.10) continue;              // pyramid winners only, never average down
    const now = priceOf(state, mint);
    if (now < h.lastAddPrice * 0.97) continue;      // strength only
    const b = books.get(mint);
    const recentNet = b ? b.ticks.filter(t => t.slot > slot - 25).reduce((s, t) => s + (t.buy ? t.sol : -t.sol), 0) : 0;
    if (recentNet < -0.2) continue;
    const cap = Number(state.maxBuyLamports(mint)) / SOL;
    const amt = Math.min(P.add, cap, P.maxStake - cost, P.maxExposure - exposure);
    if (amt < P.minBuy || free < amt + tx) continue;
    orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amt * SOL)), max_slippage_bps: P.buySlip });
    h.lastAddPrice = now; h.adds++; exposure += amt; free -= amt + tx;
  }

  // --- new entries, best signal first ---
  if (slotsFree() > 0 && exposure < P.maxExposure) {
    const cands: { mint: Pubkey; sig: Signal }[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || held.has(mint) || pendingSide(state, mint, 'buy')) continue;
      const b = books.get(mint);
      if (!b || b.entries >= P.maxEntriesPerCoin || slot < b.coolUntil) continue;
      const sig = signal(state, mint, slot);
      if (sig) cands.push({ mint, sig });
    }
    cands.sort((a, b2) => b2.sig.score - a.sig.score || (a.mint < b2.mint ? -1 : 1));
    for (const { mint, sig } of cands) {
      if (orders.length >= maxOrders || slotsFree() <= 0 || exposure >= P.maxExposure) break;
      const cap = Number(state.maxBuyLamports(mint)) / SOL;
      const stake = sig.kind === 'dip' ? P.initial * 0.8 : P.initial;
      const amt = Math.min(stake, cap);
      if (amt < P.minBuy || free < amt + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amt * SOL)), max_slippage_bps: P.buySlip });
      const b = book(mint); b.entries++;
      held.set(mint, { since: slot, peak: 0, committed: amt, lastAddPrice: priceOf(state, mint), kind: sig.kind, selling: false, adds: 0 });
      exposure += amt; free -= amt + tx;
    }
  }

  // --- guardrail probes: keep round-trip pace toward 20+ coins ---
  const elapsed = slot - firstSlot;
  const paceTarget = Math.min(P.probeTarget, Math.floor(elapsed / 900) + 3);
  if (roundTripped.size < paceTarget && probeInFlight === null && slotsFree() > 0 && orders.length < maxOrders) {
    let best: Pubkey | null = null; let bestRq = 0;
    for (const mint of touched) {
      if (state.positions.has(mint) || held.has(mint) || roundTripped.has(mint)) continue;
      const c = state.curves.get(mint); if (!c || c.complete) continue;
      const rq = Number(c.real_quote_reserves) / SOL;
      const cap = Number(state.maxBuyLamports(mint)) / SOL;
      if (rq >= 4 && rq <= 80 && cap >= P.probe && rq > bestRq) { best = mint; bestRq = rq; }
    }
    if (best && free >= P.probe + tx) {
      orders.push({ side: 'buy', mint: best, quote_lamports: BigInt(Math.floor(P.probe * SOL)), max_slippage_bps: 3000 });
      held.set(best, { since: slot, peak: 0, committed: P.probe, lastAddPrice: priceOf(state, best), kind: 'probe', selling: false, adds: 0 });
      probeInFlight = best; free -= P.probe + tx;
    }
  }
  return orders.slice(0, maxOrders);
}

await runBot({ onBatch });
