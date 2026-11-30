// Stork Sprint — a pump.fun bonding-curve paper-trading bot.
//
// Strategy in one paragraph: most new Solana memecoins die within seconds of
// launch, but the rare ones that complete their bonding curve pay ~14.7x from
// their creation price. This bot snipes only the coins that prove, within two
// minutes of creation, that real buyers are piling in: price already 3x its
// creation price, at least 2 SOL of real reserves, and at least six distinct
// buyers among the last ten buy trades. It buys with a tight 1% slippage cap
// so a fill that ran away in the two-slot latency is rejected instead of
// chasing a spike top, scales into the position as real reserves double, and
// rides the winner with a stop-loss and a trailing stop until the curve
// completes or the position is stopped out. Everything is deterministic: no
// clock, no randomness, no network — every decision is a pure function of the
// replayed batches, so two executions produce byte-identical action logs.

import { runBot, LAMPORTS_PER_SOL, type BotState, type Batch, type OrderInput } from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ constants

/** lamports in one SOL. */
const SOL = LAMPORTS_PER_SOL;
/** Paper capital is 10 SOL; a first buy risks at most this much. */
const FIRST_STAKE_LAMPORTS = SOL / 5n; // 0.20 SOL
/** Each scale-in buy risks at most this much. */
const SCALE_STAKE_LAMPORTS = SOL / 10n; // 0.10 SOL
/** A round trip must buy at least this much to count toward the guardrail. */
const MIN_BUY_LAMPORTS = SOL / 100n; // 0.01 SOL
/** A coin only counts as a candidate once its real SOL reserve reaches this. */
const MIN_REAL_SOL_LAMPORTS = 2n * SOL;
/** Entry needs the price this many times its creation price. */
const ENTRY_MULT_NUM = 3n;
/** Distinct buyers among the last ten buy trades needed to enter. */
const MIN_DISTINCT_BUYERS = 6;
/** How many recent buy trades to look at for the buyer count. */
const BUYER_WINDOW = 10;
/** A coin stops being a candidate this many seconds after creation. */
const MAX_AGE_SECONDS = 120;
/** Buys are rejected when the fill would give this much less than expected. */
const BUY_SLIPPAGE_BPS = 100; // 1%
/** Sells use a wide-open slippage cap: an exit must always go through. */
const SELL_SLIPPAGE_BPS = 10_000;
/** Stop-loss: sell everything at this fraction below the blended entry. */
const STOP_LOSS_NUM = 4n; // 20% below entry -> price <= entry * 4/5
const STOP_LOSS_DEN = 5n;
/** Trailing stop: sell everything at this fraction below the peak since entry. */
const TRAIL_NUM = 3n; // 25% below peak -> price <= peak * 3/4
const TRAIL_DEN = 4n;
/** Time exit: sell everything this many seconds after the first fill. */
const MAX_HOLD_SECONDS = 1800;
/** Scale-ins: at most this many buys per coin (first buy + scale-ins). */
const MAX_BUYS_PER_COIN = 3;

// ------------------------------------------------------------------ price ratios
//
// Prices are kept as exact BigInt ratios (numerator/denominator) so every
// comparison is exact integer arithmetic and therefore deterministic.

/** A price as a ratio: lamports per token = num / den. */
interface Ratio {
  num: bigint;
  den: bigint;
}

/** Is a/b >= c/d? (All values non-negative; denominators non-zero.) */
function ratioGte(a: Ratio, b: Ratio): boolean {
  return a.num * b.den >= b.num * a.den;
}

/** Is a/b <= c/d? */
function ratioLte(a: Ratio, b: Ratio): boolean {
  return a.num * b.den <= b.num * a.den;
}

/** Multiply a ratio by a small integer fraction num/den. */
function ratioScale(r: Ratio, num: bigint, den: bigint): Ratio {
  return { num: r.num * num, den: r.den * den };
}

// ------------------------------------------------------------------ per-coin state

/** Everything the bot remembers about one watched mint. */
interface Watched {
  /** Creation price (virtual quote / virtual token at the CreateEvent). */
  creation: Ratio;
  /** Block time of the CreateEvent (seconds). */
  createdTime: number | null;
  /** Slot of the CreateEvent. */
  createdSlot: number;
  /** Users of the most recent buy trades, oldest first, at most BUYER_WINDOW. */
  recentBuyers: string[];
}

/** A held position, tracked from the bot's own fills. */
interface TrackedPosition {
  /** Blended entry price (total lamports paid / total tokens). */
  entry: Ratio;
  /** Highest price seen since entry, as a ratio. */
  peak: Ratio;
  /** Lamports paid for the tokens still held (fees included). */
  cost: bigint;
  /** Tokens held. */
  tokens: bigint;
  /** Number of buy fills so far. */
  buys: number;
  /** Real SOL reserve (lamports) at the last buy fill. */
  lastBuyRealSol: bigint;
  /** Block time of the first fill. */
  firstFillTime: number | null;
  /** Slot of the first fill. */
  firstFillSlot: number;
}

// ------------------------------------------------------------------ bot state

/** Mints watched for a possible entry, in first-seen order. */
const watched = new Map<string, Watched>();
/** Positions the bot is tracking, by mint. */
const positions = new Map<string, TrackedPosition>();
/** Mints whose entry buy was already placed (never enter the same coin twice). */
const entered = new Set<string>();
/** Mints with a buy order in flight (do not stack another order on them). */
const buyPending = new Set<string>();
/** Latest block time seen on any event (seconds); null until the first one. */
let lastBlockTime: number | null = null;

/** Fold one batch's events into the watch map and the tracked positions. */
function foldBatch(state: BotState, batch: Batch): void {
  for (const e of batch.events) {
    if (e.block_time !== null && e.block_time !== undefined) lastBlockTime = e.block_time;
    if (e.event === 'CreateEvent') {
      const creation: Ratio = {
        num: BigInt(e.virtual_quote_reserves),
        den: BigInt(e.virtual_token_reserves),
      };
      watched.set(e.mint, {
        creation,
        createdTime: e.block_time ?? null,
        createdSlot: e.slot,
        recentBuyers: [],
      });
    } else if (e.event === 'TradeEvent') {
      const w = watched.get(e.mint);
      if (w !== undefined && e.is_buy) {
        w.recentBuyers.push(e.user);
        if (w.recentBuyers.length > BUYER_WINDOW) w.recentBuyers.shift();
      }
    } else if (e.event === 'CompleteEvent') {
      // A completed curve closes any position in it by itself; forget the mint.
      watched.delete(e.mint);
      positions.delete(e.mint);
    }
  }
  // Fold this batch's fills into the tracked positions.
  for (const f of batch.fills) {
    if (f.status === 'rejected' || f.status === 'failed') {
      // A buy that did not fill leaves no position behind. For a first
      // entry the mint stays in `entered` (it was marked when the order was
      // placed) and is never retried — see the entry loop. A rejected
      // scale-in is different: the coin is already held and rising, so
      // clearing its pending flag lets a later batch scale in again.
      if (f.side === 'buy') buyPending.delete(f.mint);
      continue;
    }
    if (f.side === 'buy') {
      buyPending.delete(f.mint);
      const tokens = BigInt(f.token_amount);
      const paid = BigInt(f.quote_lamports);
      if (tokens <= 0n || paid <= 0n) continue;
      entered.add(f.mint);
      const curve = state.curves.get(f.mint);
      const realSol = curve === undefined ? 0n : curve.real_quote_reserves;
      const prev = positions.get(f.mint);
      if (prev === undefined) {
        const entry: Ratio = { num: paid, den: tokens };
        positions.set(f.mint, {
          entry,
          peak: entry,
          cost: paid,
          tokens,
          buys: 1,
          lastBuyRealSol: realSol,
          firstFillTime: lastBlockTime,
          firstFillSlot: f.slot,
        });
      } else {
        const totalTokens = prev.tokens + tokens;
        const totalCost = prev.cost + paid;
        const entry: Ratio = { num: totalCost, den: totalTokens };
        prev.entry = entry;
        prev.cost = totalCost;
        prev.tokens = totalTokens;
        prev.buys += 1;
        prev.lastBuyRealSol = realSol;
      }
    } else {
      // A sell fill reduces (or closes) the tracked position.
      const pos = positions.get(f.mint);
      if (pos === undefined) continue;
      const sold = BigInt(f.token_amount);
      if (sold >= pos.tokens) {
        positions.delete(f.mint);
      } else {
        pos.tokens -= sold;
        pos.cost = (pos.cost * pos.tokens) / (pos.tokens + sold);
      }
    }
  }
  // Reconcile with the harness account: a position the harness closed on our
  // behalf (curve complete / flatten) disappears from the account, so drop
  // any tracked position the account no longer holds.
  for (const mint of [...positions.keys()]) {
    if (!state.positions.has(mint)) positions.delete(mint);
  }
}

/** True when a watched coin is too old to enter (block time only: the replay's
 *  slot clock runs ~4.67 slots/s, not Solana's 0.4s/slot, so a slot-based age
 *  would prune coins far too early). */
function tooOld(w: Watched): boolean {
  if (w.createdTime === null || lastBlockTime === null) return false;
  return lastBlockTime - w.createdTime > MAX_AGE_SECONDS;
}

/** True when a position has been held too long (block time only). */
function heldTooLong(pos: TrackedPosition): boolean {
  if (pos.firstFillTime === null || lastBlockTime === null) return false;
  return lastBlockTime - pos.firstFillTime >= MAX_HOLD_SECONDS;
}

/** The bot's decision for one batch: the orders to send. */
function decide(state: BotState, batch: Batch): OrderInput[] {
  foldBatch(state, batch);
  const orders: OrderInput[] = [];
  const txFee = state.txFeeLamports();
  // Mints with a sell already in flight: do not stack another exit on them.
  const sellPending = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell') sellPending.add(p.order.mint);
  }

  // 1. Exits first: stop-loss, trailing stop, time exit.
  for (const [mint, pos] of positions) {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (sellPending.has(mint)) continue;
    const price: Ratio = {
      num: curve.virtual_quote_reserves,
      den: curve.virtual_token_reserves,
    };
    if (ratioGte(price, pos.peak)) pos.peak = price;
    const stopPrice = ratioScale(pos.entry, STOP_LOSS_NUM, STOP_LOSS_DEN);
    const trailPrice = ratioScale(pos.peak, TRAIL_NUM, TRAIL_DEN);
    let sell = false;
    if (ratioLte(price, stopPrice)) sell = true;
    else if (ratioLte(price, trailPrice)) sell = true;
    else if (heldTooLong(pos)) sell = true;
    if (sell && orders.length < state.hello.caps.max_orders_per_batch) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.tokens,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }

  // 2. Entries: young coins that already proved themselves (3x, 2 SOL real
  // reserves, six distinct recent buyers), cheapest first-seen order.
  const freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
  let slotsLeft = freeSlots;
  for (const [mint, w] of watched) {
    if (orders.length >= state.hello.caps.max_orders_per_batch || slotsLeft <= 0) break;
    if (positions.has(mint) || entered.has(mint) || buyPending.has(mint)) continue;
    if (tooOld(w)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const price: Ratio = {
      num: curve.virtual_quote_reserves,
      den: curve.virtual_token_reserves,
    };
    const entryBar = ratioScale(w.creation, ENTRY_MULT_NUM, 1n);
    if (!ratioGte(price, entryBar)) continue;
    if (curve.real_quote_reserves < MIN_REAL_SOL_LAMPORTS) continue;
    const buyers = new Set(w.recentBuyers);
    if (buyers.size < MIN_DISTINCT_BUYERS) continue;
    const cap = state.maxBuyLamports(mint);
    const stake = cap < FIRST_STAKE_LAMPORTS ? cap : FIRST_STAKE_LAMPORTS;
    if (stake < MIN_BUY_LAMPORTS) continue;
    if (state.freeCashLamports() < stake + txFee) continue;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: stake,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    buyPending.add(mint);
    // Mark the coin entered NOW, when the order is placed — not when it
    // fills. A first buy whose fill is rejected for slippage must never be
    // retried: the rejection means the price ran away in the two-slot
    // latency, and a retry fills at the top of that spike. The rejection is
    // itself the filter that keeps only the gradual pumpers.
    entered.add(mint);
    slotsLeft -= 1;
  }

  // 3. Scale-ins: add to a held winner while its real reserves keep doubling
  // and its price is still above the blended entry. Each add is capped the
  // same way as a first buy, so a completing curve can take a much bigger
  // position than the 1%-of-reserves cap allows at entry time.
  for (const [mint, pos] of positions) {
    if (orders.length >= state.hello.caps.max_orders_per_batch) break;
    if (pos.buys >= MAX_BUYS_PER_COIN) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (curve.real_quote_reserves < pos.lastBuyRealSol * 2n) continue;
    const price: Ratio = {
      num: curve.virtual_quote_reserves,
      den: curve.virtual_token_reserves,
    };
    if (!ratioGte(price, pos.entry)) continue;
    const cap = state.maxBuyLamports(mint);
    const stake = cap < SCALE_STAKE_LAMPORTS ? cap : SCALE_STAKE_LAMPORTS;
    if (stake < MIN_BUY_LAMPORTS) continue;
    if (state.freeCashLamports() < stake + txFee) continue;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: stake,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    buyPending.add(mint);
  }

  // 4. Forget watched coins that aged out and were never entered.
  for (const [mint, w] of watched) {
    if (tooOld(w) && !positions.has(mint)) watched.delete(mint);
  }

  return orders;
}

await runBot({
  onBatch(state, batch) {
    return decide(state, batch);
  },
});
