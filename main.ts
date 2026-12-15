// Paper-only pump.fun replay bot: opening buy-streak scalper.
//
// The harness sends a hello, then one batch per slot; each batch carries
// events and fills, and we answer with orders for that slot. Only the paper
// balance is traded. Offline analysis of the dev window (with the 2-slot
// fill latency modelled) showed that chasing accumulated momentum loses:
// by the time flow looks broad, the price has already run and the exit
// fills into the dump. The least-bad signal was an opening streak: a young
// coin with at least eight consecutive buys, real liquidity already in the
// curve, price up but not vertical, and the creator not selling. Buy that
// at a fixed small stake, then leave fast on a fixed take-profit,
// stop-loss, time stop, or staleness. Deterministic: no clock, no
// randomness, insertion-ordered iteration only.

import { LAMPORTS_PER_SOL, runBot, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// Entry filters.
const MAX_AGE_SLOTS = 900; // opening streak, within ~6 minutes; enough round trips in 6h
const MIN_REAL_SOL = 5; // real liquidity, and a >= 0.05 SOL order cap
const MAX_REAL_SOL = 60; // too mature, skip
const MIN_BUYERS = 5; // distinct buyer wallets
const MIN_BUY_STREAK = 8; // consecutive buys with no sell between
const MIN_PRICE_MULT = 1.0; // vs the fresh-curve price
const MAX_PRICE_MULT = 4; // not yet vertical
const MAX_STAKE = LAMPORTS_PER_SOL / 20n; // 0.05 SOL ceiling per coin
const MIN_STAKE = 12_000_000n; // 0.012 SOL, above the 0.01 round-trip bar
const BUY_SLIPPAGE_BPS = 900;
const SELL_SLIPPAGE_BPS = 1500;

// Exit rules, relative to the entry curve price.
const TAKE_PROFIT = 1.15;
const STOP_LOSS = 0.88;
const MAX_HOLD_SLOTS = 800; // ~5 minutes, then leave regardless
const STALE_SLOTS = 250; // no trades for this long: leave

// Fresh pump.fun curve: 30 SOL virtual quote over 1.073e15 virtual tokens.
const FRESH_PRICE = 30_000_000_000 / 1_073_000_000_000_000;

interface Coin {
  born: number;
  creator: string;
  creatorSold: boolean;
  trades: number;
  buyers: Set<string>;
  buySol: number;
  sellSol: number;
  buyStreak: number;
  lastSlot: number;
  entryMult: number;
  entrySlot: number;
  bought: boolean;
}

const coins = new Map<string, Coin>();

function freshCoin(slot: number): Coin {
  return {
    born: slot, creator: '', creatorSold: false, trades: 0,
    buyers: new Set(), buySol: 0, sellSol: 0, buyStreak: 0, lastSlot: slot,
    entryMult: 0, entrySlot: -1, bought: false,
  };
}

function priceMult(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
  return price / FRESH_PRICE;
}

function observe(batch: { events: readonly any[] }): void {
  for (const e of batch.events) {
    let coin = coins.get(e.mint);
    if (!coin) {
      coin = freshCoin(e.slot);
      coins.set(e.mint, coin);
    }
    if (e.event === 'CreateEvent') {
      coin.born = e.slot;
      coin.creator = e.creator;
    } else if (e.event === 'TradeEvent') {
      coin.trades += 1;
      coin.lastSlot = e.slot;
      const amount = Number(BigInt(e.sol_amount)) / SOL;
      if (e.is_buy) {
        coin.buySol += amount;
        coin.buyers.add(e.user);
        coin.buyStreak += 1;
      } else {
        coin.sellSol += amount;
        coin.buyStreak = 0;
        if (coin.creator && e.user === coin.creator) coin.creatorSold = true;
      }
    }
  }
}

function exitOrders(state: BotState, budget: number): OrderInput[] {
  const orders: OrderInput[] = [];
  const pendingSell = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell') pendingSell.add(p.order.mint);
  }
  for (const [mint, holding] of state.positions) {
    if (orders.length >= budget) break;
    const coin = coins.get(mint);
    const curve = state.curves.get(mint);
    if (!coin || !curve || curve.complete || pendingSell.has(mint)) continue;
    const mult = priceMult(state, mint);
    if (coin.entryMult <= 0) {
      coin.entryMult = mult;
      coin.entrySlot = state.slot;
    }
    const rel = mult / coin.entryMult;
    const held = coin.entrySlot >= 0 ? state.slot - coin.entrySlot : 0;
    const leave =
      rel >= TAKE_PROFIT ||
      rel <= STOP_LOSS ||
      held >= MAX_HOLD_SLOTS ||
      state.slot - coin.lastSlot >= STALE_SLOTS;
    if (leave && holding.token_amount > 0n) {
      orders.push({
        side: 'sell', mint, token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

function score(coin: Coin, mult: number, realSol: number): number {
  // Among simultaneous candidates prefer the longest streak, broadest buyer
  // set, and lowest price multiple.
  const ratio = coin.buySol / Math.max(coin.sellSol, 0.05);
  return coin.buyStreak * 3 + coin.buyers.size - coin.trades * 0.3
    + Math.min(ratio, 12) + realSol * 0.2 - mult * 2;
}

function entryOrders(state: BotState, budget: number, slotsFree: number): OrderInput[] {
  const orders: OrderInput[] = [];
  if (budget <= 0 || slotsFree <= 0) return orders;
  const tx = state.txFeeLamports();
  let free = state.freeCashLamports();
  const pendingBuy = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
  }
  const ranked: { s: number; mint: string; cap: bigint; mult: number }[] = [];
  for (const [mint, coin] of coins) {
    if (coin.bought || coin.creatorSold) continue;
    if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
    if (state.slot - coin.born > MAX_AGE_SLOTS) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete || curve.created_slot === null) continue;
    const realSol = Number(curve.real_quote_reserves) / SOL;
    if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
    if (coin.buyers.size < MIN_BUYERS) continue;
    if (coin.buyStreak < MIN_BUY_STREAK) continue;
    const mult = priceMult(state, mint);
    if (mult < MIN_PRICE_MULT || mult > MAX_PRICE_MULT) continue;
    const cap = state.maxBuyLamports(mint);
    if (cap < MIN_STAKE) continue;
    ranked.push({ s: score(coin, mult, realSol), mint, cap, mult });
  }
  ranked.sort((a, b) => b.s - a.s || (a.mint < b.mint ? -1 : 1));
  for (const row of ranked) {
    if (orders.length >= budget || slotsFree <= 0) break;
    const amount = row.cap < MAX_STAKE ? row.cap : MAX_STAKE;
    if (amount < MIN_STAKE || free < amount + tx) continue;
    orders.push({
      side: 'buy', mint: row.mint, quote_lamports: amount,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    const coin = coins.get(row.mint)!;
    coin.bought = true;
    coin.entryMult = row.mult;
    coin.entrySlot = state.slot;
    free -= amount + tx;
    slotsFree -= 1;
  }
  return orders;
}

await runBot({
  onBatch(state, batch) {
    observe(batch);
    const cap = state.hello.caps.max_orders_per_batch;
    const orders = exitOrders(state, cap);
    const slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    orders.push(...entryOrders(state, cap - orders.length, slotsFree));
    return orders;
  },
});
