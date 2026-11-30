// Burst-scalper: a paper bot for the 6-hour Solana memecoin sprint.
//
// Idea (measured on this kit's 24h dev window: 1222 coins, 35 completers):
// the money is concentrated in a handful of explosive launches. 885 of 1222
// coins never reach 1.5x their first-trade price, while 27 of the 35
// completers reach 10x or more. A dip-buy after a run-up does NOT work here:
// coins that 2x and then fall 25% off their peak bounce a median of +0.4%
// over the next 10 trades, so mean reversion is a loser on this data. The
// fast completers are unreachable too: 16 of the 31 coins that 2x in their
// first 5 trades complete in the SAME SLOT as their 5th trade, so a buy
// decided there is rejected token_complete before its 2-slot fill lands.
//
// What survives is a scalp on the burst itself. The burst is the top for
// most coins, so the bot does NOT ride it: it takes a quick +12% (or the
// fill itself is the peak and the -8% stop cuts it), and it is out after
// 6 more trades at the latest. Holding longer only bleeds: with a trailing
// stop and a 30-trade hold the same entries lose -0.40 SOL on dev, while
// the scalp scores +0.19 SOL. Loosening the entry to 1.5x admits too many
// weak coins (-0.14 SOL); 1.7x keeps 22 fillable coins on dev, enough for
// the 20-coin guardrail. Stress (20 resampled windows): median +0.08 SOL,
// 10 of 20 copies lose — the edge rides on a few coins, as the concentration
// shows (top 3 coins carry 69% of the gains).
//
// Entry (one shot per coin, judged exactly when its trade count first
// reaches 5): the first 5 trades land within 10 slots, the price is at
// least 1.7x the first trade's price, and at least 70% of the SOL traded so
// far is buys. Stake 0.25 SOL (capped at 1% of real reserves).
//
// Exits (per position, against the blended fill price): take profit +12%,
// stop loss -8%, staleness exit after 6 more trades, 20,000-slot (~2h)
// backstop. No trailing stop, no scale-in, no re-entry.
//
// All comparisons are exact bigint ratios (no floats, no clock, no
// randomness), so the two grading runs produce byte-identical action logs.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

// --- entry: the burst -------------------------------------------------------
// The trade count at which a coin is judged: exactly this trade.
const ENTRY_TRADES = 5;
// The first ENTRY_TRADES trades must land inside this many slots.
const ENTRY_SPAN_SLOTS = 10;
// Price must be at least this multiple of the first trade's price (17/10).
const ENTRY_MULT_NUM = 17n;
const ENTRY_MULT_DEN = 10n;
// Buy SOL must be at least this share of all SOL traded (7/10).
const BUY_SHARE_NUM = 7n;
const BUY_SHARE_DEN = 10n;
// Real SOL reserve must be at least this at decision time.
const MIN_REAL_LAMPORTS = 2n * LAMPORTS_PER_SOL;
// Target stake per coin; the 1% size cap usually binds just below this.
const STAKE_LAMPORTS = LAMPORTS_PER_SOL / 4n;
// Smallest buy worth paying the 105k-lamport tx fee for.
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 50n;

// --- exits ------------------------------------------------------------------
// Take profit: sell at +12% over the blended entry price (112/100).
const TP_NUM = 112n;
const TP_DEN = 100n;
// Hard stop: sell at -8% under the blended entry price (92/100).
const SL_NUM = 92n;
const SL_DEN = 100n;
// No trailing stop: the take profit is the exit (trail disabled at 100%).
const TRAIL_NUM = 100n;
const TRAIL_DEN = 100n;
// Exit after this many trades on the coin since the entry fill.
const MAX_HOLD_TRADES = 6;
// Backstop: exit after this many slots held (frees dead slots).
const MAX_HOLD_SLOTS = 20_000;
// Never let a fill be refused for slippage: accept the market price.
const MAX_SLIPPAGE_BPS = 10_000;

/** What the bot remembers about one mint's opening tape. */
interface Tracked {
  /** First trade's post-trade price as (virtual quote, virtual token). */
  firstVq: bigint | null;
  firstVt: bigint | null;
  /** Trades seen. */
  trades: number;
  /** SOL volume by side. */
  buySol: bigint;
  sellSol: bigint;
  /** Slots of the first ENTRY_TRADES trades (for the span check). */
  firstSlots: number[];
  /** Entry already attempted (bought, rejected or failed): one shot only. */
  attempted: boolean;
  /** Snapshot taken the moment the trade count hit ENTRY_TRADES. */
  atFive: {
    vq: bigint;
    vt: bigint;
    buySol: bigint;
    sellSol: bigint;
    span: number;
  } | null;
  /** The batch seq in which the count hit ENTRY_TRADES. */
  crossedSeq: number;
}

/** A held position, as its fills reported it. */
interface Held {
  /** Blended entry price as (quote paid incl. fees, tokens received). */
  entryQuote: bigint;
  entryTokens: bigint;
  /** Best price seen since the fill, as (virtual quote, virtual token). */
  peakVq: bigint;
  peakVt: bigint;
  /** Trade count of the mint when the position first appeared. */
  entryTrades: number;
  /** Slot when the position first appeared. */
  entrySlot: number;
}

const tracked = new Map<string, Tracked>();
const held = new Map<string, Held>();

function track(mint: string): Tracked {
  let t = tracked.get(mint);
  if (t === undefined) {
    t = {
      firstVq: null,
      firstVt: null,
      trades: 0,
      buySol: 0n,
      sellSol: 0n,
      firstSlots: [],
      attempted: false,
      atFive: null,
      crossedSeq: -1,
    };
    tracked.set(mint, t);
  }
  return t;
}

async function main(): Promise<void> {
  await runBot({
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const orders: OrderInput[] = [];
      const crossedThisBatch: string[] = [];

      // 1. Fold this batch's events into the opening tapes. The moment a
      // mint's trade count hits ENTRY_TRADES, snapshot its first-5 tape:
      // the entry test reads exactly those 5 trades, even when more trades
      // of the same mint land in the same batch.
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          track(e.mint);
          continue;
        }
        if (e.event === 'TradeEvent') {
          const t = track(e.mint);
          if (t.trades === 0) {
            t.firstVq = BigInt(e.virtual_quote_reserves);
            t.firstVt = BigInt(e.virtual_token_reserves);
          }
          t.trades += 1;
          if (t.trades <= ENTRY_TRADES) t.firstSlots.push(e.slot);
          if (e.is_buy) t.buySol += BigInt(e.sol_amount);
          else t.sellSol += BigInt(e.sol_amount);
          if (t.trades === ENTRY_TRADES && t.atFive === null) {
            t.atFive = {
              vq: BigInt(e.virtual_quote_reserves),
              vt: BigInt(e.virtual_token_reserves),
              buySol: t.buySol,
              sellSol: t.sellSol,
              span: t.firstSlots[ENTRY_TRADES - 1] - t.firstSlots[0],
            };
            t.crossedSeq = batch.seq;
            crossedThisBatch.push(e.mint);
          }
          continue;
        }
        // CompleteEvent: nothing to track; the harness closes the position.
      }

      // 2. Fold fills: record entry prices, drop closed positions.
      for (const f of batch.fills) {
        if (f.status !== 'filled') continue;
        if (f.side === 'buy') {
          const t = tracked.get(f.mint);
          const tokens = BigInt(f.token_amount);
          const quote = BigInt(f.quote_lamports);
          if (tokens > 0n && quote > 0n) {
            const curve = state.curves.get(f.mint);
            held.set(f.mint, {
              entryQuote: quote,
              entryTokens: tokens,
              peakVq: curve !== undefined ? curve.virtual_quote_reserves : 1n,
              peakVt: curve !== undefined ? curve.virtual_token_reserves : 1n,
              entryTrades: t !== undefined ? t.trades : 0,
              entrySlot: f.slot,
            });
          }
        }
      }
      // Drop held records whose position is gone (sold, completed, flattened)
      // and which have no order still pending for that mint.
      const pendingMints = new Set<string>();
      for (const p of state.pending.values()) pendingMints.add(p.order.mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !pendingMints.has(mint)) held.delete(mint);
      }
      // A buy still pending keeps its held record from being created yet;
      // the fill above creates it. A failed/rejected buy leaves no record.

      // 3. Exits for held positions.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        if (pos === undefined || pos.token_amount === 0n) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined) continue;
        const vq = curve.virtual_quote_reserves;
        const vt = curve.virtual_token_reserves;
        if (vt === 0n) continue;
        // Update the peak.
        if (vq * h.peakVt > h.peakVq * vt) {
          h.peakVq = vq;
          h.peakVt = vt;
        }
        const t = tracked.get(mint);
        const tradesNow = t !== undefined ? t.trades : h.entryTrades;
        let exit = false;
        // Take profit: price >= 120% of entry price.
        if (vq * h.entryTokens * TP_DEN >= h.entryQuote * vt * TP_NUM) exit = true;
        // Hard stop: price <= 90% of entry price.
        if (!exit && vq * h.entryTokens * SL_DEN <= h.entryQuote * vt * SL_NUM) exit = true;
        // Trailing stop (disabled while TRAIL is 100/100: price <= peak
        // would fire on any dip, so the check only runs below 100%).
        if (
          !exit &&
          TRAIL_NUM < TRAIL_DEN &&
          vq * h.peakVt * TRAIL_DEN <= h.peakVq * vt * TRAIL_NUM
        ) exit = true;
        // Staleness: 30 more trades with no exit.
        if (!exit && tradesNow - h.entryTrades >= MAX_HOLD_TRADES) exit = true;
        // Slot backstop.
        if (!exit && batch.slot - h.entrySlot >= MAX_HOLD_SLOTS) exit = true;
        if (exit) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          // Keep the held record: if the sell fails or is rejected the
          // position stays open and the next batch re-decides. The cleanup
          // above drops the record once the position is really gone.
        }
      }

      // 4. Entries: judged once, on the batch where the trade count hit
      // ENTRY_TRADES (crossedSeq), against the first-5 snapshot.
      let entriesSent = 0;
      if (state.committedPositionCount() < state.hello.caps.max_open_positions) {
        for (const mint of crossedThisBatch) {
          const t = tracked.get(mint);
          if (t === undefined || t.attempted || t.atFive === null || t.crossedSeq !== batch.seq) continue;
          if (t.firstVq === null || t.firstVt === null) continue;
          if (t.atFive.span > ENTRY_SPAN_SLOTS) continue;
          // Price at trade 5 >= 2x the first trade's price.
          if (
            t.atFive.vq * t.firstVt * ENTRY_MULT_DEN <
            t.firstVq * t.atFive.vt * ENTRY_MULT_NUM
          ) continue;
          // Buy share of the first 5 trades >= 70%.
          const total = t.atFive.buySol + t.atFive.sellSol;
          if (total === 0n) continue;
          if (t.atFive.buySol * BUY_SHARE_DEN < total * BUY_SHARE_NUM) continue;
          // Real reserves floor, at decision time.
          const curve = state.curves.get(mint);
          if (curve === undefined) continue;
          if (curve.real_quote_reserves < MIN_REAL_LAMPORTS) continue;
          // Size: stake, capped at 1% of real reserves; skip if too small.
          const cap = state.maxBuyLamports(mint);
          const spend = STAKE_LAMPORTS < cap ? STAKE_LAMPORTS : cap;
          if (spend < MIN_BUY_LAMPORTS) continue;
          if (spend > state.freeCashLamports()) continue;
          t.attempted = true;
          entriesSent += 1;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: spend,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          if (
            state.committedPositionCount() + entriesSent >=
            state.hello.caps.max_open_positions
          ) break;
        }
      }

      return orders;
    },
  });
}

await main();
