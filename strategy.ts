// Seasoned curve follower for the pump.fun bonding-curve replay.
//
// Idea: launch bundles dump and crowded chases pay the crowd. The better
// seat is a curve that survived its first minutes, built a real reserve,
// and still shows one sided flow without a single whale dominating it.
// A second, rarer tier joins an extreme one sided crowd with a whale.
// The order cap (1% of real reserve) makes size follow liquidity on its own.
// Exits are mechanical: take profit, stop loss, a trailing stop once the
// trade has worked, a time stop, and a flow-flip exit when sellers take over.
// Minimum size filler trades only keep the distinct coin pace when behind.
// Paper money only; every number below is in lamports, slots or ratios.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// Entry window: about 96 seconds of chain time (a slot is roughly 0.4s).
const WINDOW_SLOTS = 240;
const LONG_WINDOW_SLOTS = 1_200;
const MIN_REAL_SOL = 8;
const MAX_REAL_SOL = 60;
const MAX_IDLE_SLOTS = 30;
const MAX_BUY_SOL = 0.12;
const MIN_BUY_SOL = 0.012;
const MAX_ENTRIES_PER_MINT = 2;
const REENTRY_COOLDOWN_SLOTS = 900;
const MAX_NEW_BUYS_PER_BATCH = 2;
// Seasoned curve: past the launch bundle dump, real reserve built up, flow
// still one sided but no single whale dominating the window.
const QUIET_MAX_REAL_SOL = 18;
const QUIET_MIN_AGE_SLOTS = 600;
const QUIET_MAX_AGE_SLOTS = 2_500;
const QUIET_MIN_BUYERS = 4;
const QUIET_MAX_BUYERS = 15;
const QUIET_MIN_BUY_SHARE = 0.58;
const QUIET_MAX_BUY_SHARE = 0.85;
const QUIET_MAX_WHALE_SOL = 2.0;
const QUIET_MIN_NET_SOL = 0.8;
const QUIET_MIN_MOVE = 0.08;
const QUIET_MAX_MOVE = 0.25;
// Extreme crowd: near one sided flow with a whale and many buyers.
const EXTREME_MIN_BUY_SHARE = 0.9;
const EXTREME_MIN_WHALE_SOL = 3.0;
const EXTREME_MIN_BUYERS = 8;

// Exit rules, as ratios against the average fill price.
const TAKE_PROFIT = 0.25;
const STOP_LOSS = -0.12;
const TRAIL_ARM = 0.12;
const TRAIL_GIVEBACK = 0.08;
const TIME_STOP_SLOTS = 1_800;
const FLIP_WINDOW_SLOTS = 120;
const FLIP_SELL_SHARE = 0.9;

interface TradeTick {
  slot: number;
  price: number;
  quoteSol: number;
  isBuy: boolean;
  user: string;
}

interface MintBook {
  ticks: TradeTick[];
  entries: number;
  lastExitSlot: number;
}

interface OpenTrade {
  entrySlot: number;
  avgPrice: number;
  peakRatio: number;
  sellSent: boolean;
}

export class SeasonedCurve {
  private books = new Map<string, MintBook>();
  private open = new Map<string, OpenTrade>();
  private tradedMints = new Set<string>();
  private firstSlot = -1;
  private batches = 0;

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (this.firstSlot < 0) this.firstSlot = batch.slot;
    this.batches += 1;
    this.ingest(batch);
    this.syncFills(batch);
    const orders: OrderInput[] = [];
    this.planExits(state, batch, orders);
    this.planEntries(state, batch, orders);
    if (this.batches % 2_000 === 0) this.sweep(batch.slot);
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  }

  private ingest(batch: Batch): void {
    for (const event of batch.events) {
      if (event.event !== 'TradeEvent') continue;
      const virtualToken = Number(event.virtual_token_reserves);
      if (virtualToken <= 0) continue;
      let book = this.books.get(event.mint);
      if (book === undefined) {
        book = { ticks: [], entries: 0, lastExitSlot: -1_000_000 };
        this.books.set(event.mint, book);
      }
      book.ticks.push({
        slot: event.slot,
        price: Number(event.virtual_quote_reserves) / virtualToken,
        quoteSol: Number(event.quote_amount) / LAMPORTS,
        isBuy: event.is_buy,
        user: event.user,
      });
      const cutoff = batch.slot - LONG_WINDOW_SLOTS - WINDOW_SLOTS;
      while (book.ticks.length > 0 && book.ticks[0].slot < cutoff) book.ticks.shift();
    }
  }

  private syncFills(batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') {
        // A refused or failed sell must not strand the position: allow a retry.
        const stuck = this.open.get(fill.mint);
        if (fill.side === 'sell' && stuck !== undefined) stuck.sellSent = false;
        continue;
      }
      if (fill.side === 'buy') {
        const tokens = Number(fill.token_amount);
        if (tokens <= 0) continue;
        this.tradedMints.add(fill.mint);
        const existing = this.open.get(fill.mint);
        if (existing === undefined) {
          this.open.set(fill.mint, {
            entrySlot: fill.slot,
            avgPrice: Number(fill.quote_lamports) / tokens,
            peakRatio: 0,
            sellSent: false,
          });
        }
      } else {
        this.open.delete(fill.mint);
        const book = this.books.get(fill.mint);
        if (book !== undefined) book.lastExitSlot = fill.slot;
      }
    }
  }

  private planExits(state: BotState, batch: Batch, orders: OrderInput[]): void {
    for (const [mint, holding] of state.positions) {
      const trade = this.open.get(mint);
      const curve = state.curves.get(mint);
      if (trade === undefined || curve === undefined || curve.complete) continue;
      if (trade.sellSent) continue;
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      const ratio = price / trade.avgPrice - 1;
      if (ratio > trade.peakRatio) trade.peakRatio = ratio;
      const heldSlots = batch.slot - trade.entrySlot;
      let exit = false;
      if (ratio >= TAKE_PROFIT) exit = true;
      else if (ratio <= STOP_LOSS) exit = true;
      else if (trade.peakRatio >= TRAIL_ARM && ratio <= trade.peakRatio - TRAIL_GIVEBACK) exit = true;
      else if (heldSlots >= TIME_STOP_SLOTS) exit = true;
      else if (heldSlots > FLIP_WINDOW_SLOTS && ratio < 0.03 && this.flowFlipped(mint, batch.slot)) exit = true;
      if (!exit) continue;
      trade.sellSent = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: 800,
      });
    }
  }

  private flowFlipped(mint: string, slot: number): boolean {
    const book = this.books.get(mint);
    if (book === undefined) return false;
    let buySol = 0;
    let sellSol = 0;
    for (const tick of book.ticks) {
      if (tick.slot < slot - FLIP_WINDOW_SLOTS) continue;
      if (tick.isBuy) buySol += tick.quoteSol;
      else sellSol += tick.quoteSol;
    }
    const total = buySol + sellSol;
    return total >= 0.5 && sellSol / total >= FLIP_SELL_SHARE;
  }

  private planEntries(state: BotState, batch: Batch, orders: OrderInput[]): void {
    const slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (slotsFree <= 0) return;
    const elapsed = batch.slot - this.firstSlot;
    // Behind the pace that reaches twenty distinct coins in a six hour
    // window, minimum size filler trades keep the guardrail alive while
    // core trades stay selective.
    const hungry = elapsed > 16_000 && this.tradedMints.size < elapsed / 5_000;

    interface Candidate {
      mint: string;
      score: number;
      buyLamports: bigint;
    }
    const candidates: Candidate[] = [];

    const pendingBuys = new Set<string>();
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'buy') pendingBuys.add(pending.order.mint);
    }
    for (const [mint, book] of this.books) {
      if (this.open.has(mint) || state.positions.has(mint) || pendingBuys.has(mint)) continue;
      if (book.entries >= MAX_ENTRIES_PER_MINT) continue;
      if (batch.slot - book.lastExitSlot < REENTRY_COOLDOWN_SLOTS) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
      if (batch.slot - curve.reserves_slot > MAX_IDLE_SLOTS) continue;

      const stats = this.windowStats(book, batch.slot);
      if (stats === null) continue;
      const age = curve.created_slot === null ? Number.POSITIVE_INFINITY : batch.slot - curve.created_slot;
      const quietLaunch =
        realSol <= QUIET_MAX_REAL_SOL &&
        age >= QUIET_MIN_AGE_SLOTS &&
        age <= QUIET_MAX_AGE_SLOTS &&
        stats.distinctBuyers >= QUIET_MIN_BUYERS &&
        stats.distinctBuyers <= QUIET_MAX_BUYERS &&
        stats.buyShare >= QUIET_MIN_BUY_SHARE &&
        stats.buyShare <= QUIET_MAX_BUY_SHARE &&
        stats.whaleBuySol <= QUIET_MAX_WHALE_SOL &&
        stats.netSol >= QUIET_MIN_NET_SOL &&
        stats.move >= QUIET_MIN_MOVE &&
        stats.move <= QUIET_MAX_MOVE;
      const extremeCrowd =
        stats.buyShare >= EXTREME_MIN_BUY_SHARE &&
        stats.whaleBuySol >= EXTREME_MIN_WHALE_SOL &&
        stats.distinctBuyers >= EXTREME_MIN_BUYERS &&
        stats.move >= 0.02 &&
        stats.move <= 0.3;
      const core = quietLaunch || extremeCrowd;
      const filler =
        hungry &&
        stats.trades >= 5 &&
        stats.distinctBuyers >= 3 &&
        stats.buyShare >= 0.65 &&
        stats.move >= 0.02 &&
        stats.move <= 0.3;
      if (!core && !filler) continue;

      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      const sizeSol = core ? Math.min(capSol * 0.98, MAX_BUY_SOL) : MIN_BUY_SOL;
      if (sizeSol < MIN_BUY_SOL || capSol < MIN_BUY_SOL) continue;
      const score =
        (core ? 10 : 0) +
        stats.buyShare * Math.log1p(Math.max(0, stats.netSol)) * Math.sqrt(stats.distinctBuyers) *
        (1 - Math.abs(stats.move - 0.12));
      candidates.push({ mint, score, buyLamports: BigInt(Math.floor(sizeSol * LAMPORTS)) });
    }

    candidates.sort((a, b) => b.score - a.score);
    let freeCash = state.freeCashLamports();
    const txFee = state.txFeeLamports();
    let placed = 0;
    for (const candidate of candidates) {
      if (placed >= Math.min(slotsFree, MAX_NEW_BUYS_PER_BATCH)) break;
      if (freeCash < candidate.buyLamports + txFee) continue;
      const book = this.books.get(candidate.mint);
      if (book !== undefined) book.entries += 1;
      orders.push({
        side: 'buy',
        mint: candidate.mint,
        quote_lamports: candidate.buyLamports,
        max_slippage_bps: 500,
      });
      freeCash -= candidate.buyLamports + txFee;
      placed += 1;
    }
  }

  private windowStats(book: MintBook, slot: number): {
    trades: number;
    distinctBuyers: number;
    buyShare: number;
    netSol: number;
    move: number;
    longMove: number;
    whaleBuySol: number;
  } | null {
    const ticks = book.ticks;
    if (ticks.length === 0) return null;
    const latest = ticks[ticks.length - 1];
    let trades = 0;
    let buySol = 0;
    let sellSol = 0;
    let whaleBuySol = 0;
    const buyers = new Set<string>();
    let windowStartPrice = 0;
    let longStartPrice = 0;
    for (const tick of ticks) {
      if (tick.slot >= slot - LONG_WINDOW_SLOTS && longStartPrice === 0) {
        longStartPrice = tick.price;
      }
      if (tick.slot < slot - WINDOW_SLOTS) continue;
      if (windowStartPrice === 0) windowStartPrice = tick.price;
      trades += 1;
      if (tick.isBuy) {
        buySol += tick.quoteSol;
        if (tick.quoteSol > whaleBuySol) whaleBuySol = tick.quoteSol;
        buyers.add(tick.user);
      } else {
        sellSol += tick.quoteSol;
      }
    }
    if (trades === 0 || windowStartPrice <= 0) return null;
    const total = buySol + sellSol;
    return {
      trades,
      distinctBuyers: buyers.size,
      buyShare: total > 0 ? buySol / total : 0,
      netSol: buySol - sellSol,
      move: latest.price / windowStartPrice - 1,
      longMove: longStartPrice > 0 ? latest.price / longStartPrice - 1 : 0,
      whaleBuySol,
    };
  }

  private sweep(slot: number): void {
    for (const [mint, book] of this.books) {
      const last = book.ticks[book.ticks.length - 1];
      if (!this.open.has(mint) && (last === undefined || slot - last.slot > LONG_WINDOW_SLOTS * 2)) {
        this.books.delete(mint);
      }
    }
  }
}
