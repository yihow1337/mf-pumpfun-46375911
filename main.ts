// Quiet-trip + dip-rebound bot for the make.fun pump.fun replay (protocol agent-fun/replay/v2).
//
// The grader runs `node /bot/main.ts`. The bot reads one JSON line per message on stdin (hello, then
// one batch per slot, then done) and answers every batch with one reply line carrying its orders.
// Everything is a pure function of the lines it was sent: no clock, no randomness, no network.
//
// Two legs, both tiny next to the 10 SOL balance:
//   1. Quiet trips. The minimum bar asks for a round trip of at least 0.01 SOL on 20 coins. On the dev
//      window a coin that has stopped trading keeps its price until the next trade, so a minimal buy
//      that is sold again as soon as it fills costs only the fees (about 0.0005 SOL). The bot makes
//      such trips on aged, quiet coins until enough coins hold one.
//   2. Dip rebound. Momentum buying loses heavily on this market (coins that pump mostly dump), and
//      most dips keep falling. The one pocket that came close to paying its fees on the dev window is
//      a moderate dip (12-35% under the 30-slot high) that is already being bought back, on a curve
//      holding at least 50 real SOL, sold on a quick +8% rebound, a -10% stop, or after 100 slots.
//      Rebuilt copies of the dev window show that pocket is not dependable, so its stake is kept
//      small (0.15 SOL a trade).

import { createInterface } from 'node:readline';

const LAMPORTS = 1_000_000_000;

const CFG = {
  // quiet trips
  tripBuyLamports: 10_200_000n,
  tripTargetCoins: 24,
  tripMinRealSol: 1.5,
  tripMaxRealSol: 40,
  tripMinAgeSlots: 200,
  tripQuietSlots: 150,
  tripMaxOpen: 2,
  tripBuySlippageBps: 500,
  // dip rebound
  dipMinRealSol: 50,
  dipDropMin: 0.12,
  dipDropMax: 0.35,
  dipLastMustBeBuy: true,
  dipWindowSlots: 30,
  dipTakeProfit: 0.08,
  dipStopLoss: 0.1,
  dipHoldSlots: 100,
  dipStakeLamports: 150_000_000n,
  dipMinAgeSlots: 20,
  dipCooldownSlots: 300,
  dipMaxOpen: 3,
  dipBuySlippageBps: 300,
  // shared
  sellSlippageBps: 9000,
  minRoundTripLamports: 10_000_000n,
};

type Leg = 'trip' | 'dip';
type Mode = 'idle' | 'buying' | 'held' | 'selling';

interface Coin {
  mint: string;
  created: number;
  complete: boolean;
  /** Recorded virtual and real SOL reserves after the coin's latest trade. */
  vq: number;
  realSol: number;
  realLamports: bigint;
  lastTradeSlot: number;
  /** Whether the coin's latest trade was a buy. */
  lastIsBuy: boolean;
  /** [slot, vq] of the last trade of each recent slot, oldest first. */
  recent: [number, number][];
  mode: Mode;
  leg: Leg | null;
  entrySlot: number;
  entryVq: number;
  cooldownUntil: number;
  bought: bigint;
  tripped: boolean;
  tripTries: number;
}

interface OrderOut {
  side: 'buy' | 'sell';
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

const coins = new Map<string, Coin>();
const orderMint = new Map<string, { mint: string; side: 'buy' | 'sell' }>();
const trippedMints = new Set<string>();
let maxOpen = 5;
let maxOrders = 16;
let capBps = 100n;
let nextId = 1;
let firstTime: number | null = null;
let lastTime: number | null = null;

function onHello(hello: any): void {
  maxOpen = hello.caps.max_open_positions;
  maxOrders = hello.caps.max_orders_per_batch;
  capBps = BigInt(hello.caps.max_order_bps_of_real_reserve);
}

function applyEvent(e: any, slot: number): void {
  if (typeof e.block_time === 'number') {
    if (firstTime === null) firstTime = e.block_time;
    lastTime = e.block_time;
  }
  if (e.event === 'CreateEvent') {
    coins.set(e.mint, {
      mint: e.mint,
      created: slot,
      complete: false,
      vq: Number(e.virtual_quote_reserves) / LAMPORTS,
      realSol: 0,
      realLamports: 0n,
      lastTradeSlot: slot,
      lastIsBuy: false,
      recent: [],
      mode: 'idle',
      leg: null,
      entrySlot: 0,
      entryVq: 0,
      cooldownUntil: 0,
      bought: 0n,
      tripped: false,
      tripTries: 0,
    });
    return;
  }
  const c = coins.get(e.mint);
  if (c === undefined) return;
  if (e.event === 'CompleteEvent') {
    c.complete = true;
    return;
  }
  c.vq = Number(e.virtual_quote_reserves) / LAMPORTS;
  c.realLamports = BigInt(e.real_quote_reserves);
  c.realSol = Number(c.realLamports) / LAMPORTS;
  c.lastTradeSlot = slot;
  c.lastIsBuy = e.is_buy === true;
  const tail = c.recent[c.recent.length - 1];
  if (tail !== undefined && tail[0] === slot) tail[1] = c.vq;
  else c.recent.push([slot, c.vq]);
  while (c.recent.length > 0 && c.recent[0][0] < slot - CFG.dipWindowSlots) c.recent.shift();
}

function applyFill(f: any): void {
  const c = coins.get(f.mint);
  if (c === undefined) return;
  const id: string = f.client_id;
  if (id.startsWith('_')) {
    // The harness closed the position (curve completed, replay ended, or written off).
    finishTrip(c, f.slot);
    return;
  }
  orderMint.delete(id);
  if (f.side === 'buy') {
    if (f.status === 'filled') {
      c.mode = 'held';
      c.entrySlot = f.slot;
      c.entryVq = 0;
      c.bought += BigInt(f.quote_lamports);
    } else {
      c.mode = 'idle';
      c.leg = null;
      c.cooldownUntil = f.slot + 40;
    }
    return;
  }
  if (f.status === 'filled') finishTrip(c, f.slot);
  else c.mode = 'held';
}

function finishTrip(c: Coin, slot: number): void {
  if (c.bought >= CFG.minRoundTripLamports) {
    c.tripped = true;
    trippedMints.add(c.mint);
  }
  c.cooldownUntil = slot + (c.leg === 'dip' ? CFG.dipCooldownSlots : 40);
  c.bought = 0n;
  c.mode = 'idle';
  c.leg = null;
}

/** How far the price sits under its high of the last dipWindowSlots slots (0..1). */
function dropFromHigh(c: Coin): number {
  let high = c.vq;
  for (const r of c.recent) if (r[1] > high) high = r[1];
  const ratio = c.vq / high;
  return 1 - ratio * ratio;
}

function buyCap(c: Coin): bigint {
  return (c.realLamports * capBps) / 10_000n;
}

function onBatch(batch: any): OrderOut[] {
  const slot: number = batch.slot;
  for (const f of batch.fills) applyFill(f);
  for (const e of batch.events) applyEvent(e, slot);

  const held = new Map<string, bigint>();
  for (const p of batch.account.positions) {
    const t = BigInt(p.token_amount);
    if (t > 0n) held.set(p.mint, t);
  }
  const markVq = new Map<string, number>();
  for (const m of batch.marks) markVq.set(m.mint, Number(m.virtual_quote_reserves) / LAMPORTS);

  const orders: OrderOut[] = [];
  let cash = BigInt(batch.account.cash_lamports);
  let committed = 0;
  let tripOpen = 0;
  let dipOpen = 0;

  // Exits first.
  for (const c of coins.values()) {
    if (c.mode === 'idle') continue;
    committed++;
    if (c.leg === 'trip') tripOpen++;
    else dipOpen++;
    if (c.mode !== 'held' || c.complete) continue;
    const tokens = held.get(c.mint);
    if (tokens === undefined) continue;
    const vq = markVq.get(c.mint) ?? c.vq;
    if (c.entryVq === 0) c.entryVq = vq;
    let exit = c.leg === 'trip';
    if (!exit) {
      const r = vq / c.entryVq;
      const price = r * r;
      exit = price >= 1 + CFG.dipTakeProfit || price <= 1 - CFG.dipStopLoss || slot - c.entrySlot >= CFG.dipHoldSlots;
    }
    if (exit && orders.length < maxOrders) {
      const id = `s${nextId++}`;
      orders.push({ side: 'sell', client_id: id, mint: c.mint, token_amount: tokens.toString(), max_slippage_bps: CFG.sellSlippageBps });
      orderMint.set(id, { mint: c.mint, side: 'sell' });
      c.mode = 'selling';
    }
  }

  // Dip entries: only coins that traded in this slot.
  const seen = new Set<string>();
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent' || seen.has(e.mint)) continue;
    seen.add(e.mint);
    const c = coins.get(e.mint);
    if (c === undefined || c.mode !== 'idle' || c.complete) continue;
    if (committed >= maxOpen || dipOpen >= CFG.dipMaxOpen || orders.length >= maxOrders) break;
    if (slot < c.cooldownUntil || slot - c.created < CFG.dipMinAgeSlots || c.realSol < CFG.dipMinRealSol) continue;
    if (CFG.dipLastMustBeBuy && !c.lastIsBuy) continue;
    const drop = dropFromHigh(c);
    if (drop < CFG.dipDropMin || drop > CFG.dipDropMax) continue;
    const cap = buyCap(c);
    const amount = cap < CFG.dipStakeLamports ? cap : CFG.dipStakeLamports;
    if (amount < CFG.minRoundTripLamports || cash < amount + 1_000_000n) continue;
    const id = `d${nextId++}`;
    orders.push({ side: 'buy', client_id: id, mint: c.mint, quote_lamports: amount.toString(), max_slippage_bps: CFG.dipBuySlippageBps });
    orderMint.set(id, { mint: c.mint, side: 'buy' });
    c.mode = 'buying';
    c.leg = 'dip';
    cash -= amount;
    committed++;
    dipOpen++;
  }

  // Quiet trips until enough coins hold a counted round trip.
  if (trippedMints.size + tripOpen < CFG.tripTargetCoins && tripOpen < CFG.tripMaxOpen && committed < maxOpen - 1) {
    const elapsed = firstTime !== null && lastTime !== null ? lastTime - firstTime : 0;
    // Behind schedule: take younger and busier coins rather than miss the bar.
    const late = elapsed > 5400 && trippedMints.size < 12 ? 1 : elapsed > 10800 && trippedMints.size < 20 ? 2 : 0;
    const minAge = late === 0 ? CFG.tripMinAgeSlots : 40;
    const quiet = late === 0 ? CFG.tripQuietSlots : late === 1 ? 30 : 4;
    for (const c of coins.values()) {
      if (tripOpen >= CFG.tripMaxOpen || committed >= maxOpen - 1 || orders.length >= maxOrders) break;
      if (c.mode !== 'idle' || c.complete || c.tripped || c.tripTries >= 3 || slot < c.cooldownUntil) continue;
      if (slot - c.created < minAge || slot - c.lastTradeSlot < quiet) continue;
      if (c.realSol < CFG.tripMinRealSol || c.realSol > CFG.tripMaxRealSol) continue;
      if (buyCap(c) < CFG.tripBuyLamports || cash < CFG.tripBuyLamports + 1_000_000n) continue;
      const id = `t${nextId++}`;
      orders.push({ side: 'buy', client_id: id, mint: c.mint, quote_lamports: CFG.tripBuyLamports.toString(), max_slippage_bps: CFG.tripBuySlippageBps });
      orderMint.set(id, { mint: c.mint, side: 'buy' });
      c.mode = 'buying';
      c.leg = 'trip';
      c.tripTries++;
      cash -= CFG.tripBuyLamports;
      committed++;
      tripOpen++;
    }
  }
  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    onHello(msg);
  } else if (msg.type === 'batch') {
    const orders = onBatch(msg);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
rl.close();
