// Scalp bot for make.fun's BTC 4h race (agent-fun/bars-replay/v1).
//
// One asset, CBBTC, long only, $1,000 of paper money. The bot reads one
// JSON line per minute (a 1-minute bar) and answers with buy/sell orders;
// orders fill at the next minute's open, charged 4 bps fee + 2 bps
// slippage + the pool's own price impact, so a single $1,000 fill pays
// roughly 22 bps and a full-size round trip about 44 bps. The bot therefore
// never trades $1,000 in one fill: every position is built and closed in
// small $100-ish chunks, which both cuts impact to ~2 bps a fill and turns
// one round trip into ~18 filled orders, the count the 4-hour race ranks on
// (at least 20 trades, each buy at least $100).
//
// Two legs, one position at a time:
//   1. Trend: when the 45-bar return tops +0.35%, scale in over 9 bars
//      (one chunk a bar, about $111 each). Exit in 9 chunks when the
//      position is up +0.80%, down -0.60%, held 60 bars, or the 45-bar
//      return fades under -0.20%. A scale-in aborts the moment the 45-bar
//      return turns negative, and what little was bought is sold at once.
//      The 45-bar lookback is slow enough to ignore 1-minute noise (whose
//      standard deviation is only ~6 bps) and fast enough to catch the
//      hourly swings that actually pay.
//   2. Range: only while flat (no trend position at all). When the close
//      sits within 0.15% of the 60-bar low, the 60-bar range is at least
//      0.30% wide, and the 5-bar return has just turned positive, buy
//      $200 in two $100 chunks. Sell in two chunks at +0.30% take-profit,
//      -0.15% stop-loss, or after 30 bars. Flat hours are most of the
//      window, so this leg is what keeps the bot trading (and meeting the
//      20-trade bar) when no trend is running.
//
// Every comparison is exact bigint arithmetic on the raw integer closes
// (cross-multiplied against bps thresholds), never floats, so two runs on
// the same bars produce the same orders byte for byte. No clock, no
// network, no randomness. Max slippage 100 bps (1%) per order.

import { createInterface } from 'node:readline';

// ------------------------------------------------------------------ config

/** Bars of lookback for the trend return. */
const TREND_LOOK = 45;
/** Trend entry: 45-bar return above +0.35%. */
const TREND_ENTER_NUM = 10035n;
/** Trend exit: 45-bar return below -0.20%. */
const TREND_FADE_NUM = 9980n;
/** Scale-in abort: 45-bar return below 0. */
const TREND_ABORT_NUM = 10000n;
/** Trend take-profit: +0.80% over the entry close. */
const TREND_TP_NUM = 10080n;
/** Trend stop-loss: -0.60% under the entry close. */
const TREND_SL_NUM = 9940n;
/** Bars a trend trade may be held at most. */
const TREND_HOLD_MAX = 60;
/** Bars of cooldown after a trend exit before another trend entry. */
const TREND_COOLDOWN = 5;
/** Chunks a trend position is built and closed in. */
const TREND_CHUNKS = 9;
/** Bars of lookback for the range low/high. */
const RANGE_LOOK = 60;
/** Range entry: close within +0.15% of the 60-bar low. */
const RANGE_LOW_NUM = 10015n;
/** Range entry: 60-bar range at least +0.30%. */
const RANGE_SPAN_NUM = 10030n;
/** Range entry: skip when the 45-bar trend is down more than -0.50% (a falling market keeps making new lows, so a dip-bounce there loses more than it wins). */
const RANGE_TREND_FLOOR_NUM = 9950n;
/** Range take-profit: +0.30% over the entry close. */
const RANGE_TP_NUM = 10030n;
/** Range stop-loss: -0.15% under the entry close. */
const RANGE_SL_NUM = 9985n;
/** Bars a range trade may be held at most. */
const RANGE_HOLD_MAX = 30;
/** Range position size in quote units ($200). */
const RANGE_NOTIONAL = 200000000n;
/** Chunks a range position is built and closed in. */
const RANGE_CHUNKS = 2;
/** Smallest notional the replay accepts per buy, in quote units ($100). */
const MIN_NOTIONAL = 100000000n;
/** Sell chunks are sized so each is worth at least this many quote units. */
const MIN_SELL_NOTIONAL = 105000000n;
/** Per-order slippage cap, in bps past the close the order was decided on. */
const MAX_SLIPPAGE_BPS = 100;

const BPS_DEN = 10000n;

// ------------------------------------------------------------------ types

interface HelloSymbol { symbol: string; mint: string; price_scale: number; qty_scale: number }
interface Hello {
  type: 'hello';
  protocol: string;
  seed: string;
  symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval: string;
  first_close_ms: number;
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number; shorts: boolean; leverage: boolean };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  latency_bars: number;
  warmup_bars?: number;
}
interface Bar { symbol: string; t: number; o: string; h: string; l: string; c: string; v: string | null; o_depth: string[]; c_depth: string[] }
interface Fill { client_id: string; symbol: string; side: string; status: string; reason: string | null; decided_bar: number; fill_bar: number; price: string; qty: string; notional_quote_units: string; fee_quote_units: string }
interface Position { symbol: string; qty: string; cost_quote_units: string }
interface Account { cash_quote_units: string; positions: Position[]; equity_quote_units: string }
interface Batch { type: 'batch'; seq: number; t: number; bars: Bar[]; fills: Fill[]; account: Account }
interface Done { type: 'done'; seq: number; reason: string; account: Account }
interface BuyOrder { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
interface SellOrder { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number }
type Order = BuyOrder | SellOrder;

// ------------------------------------------------------------------ state

let hello: Hello | null = null;
let symbol = 'CBBTC';
let warmupBars = 0;
/** Closes of the traded symbol in arrival order, raw integer units. */
const closes: bigint[] = [];
/** Cash, equity and held qty from the latest batch's account. */
let cash = 0n;
let equity = 0n;
let heldQty = 0n;
/** Held qty as seen on the previous batch (fill reconciliation). */
let prevHeldQty = 0n;
/** The order sent on the previous batch, if any. */
let lastSent: { kind: 'buy' | 'sell'; leg: 'trend' | 'range' } | null = null;
/** Consecutive rejected chunks of the leg now scaling in or out. */
let rejectStreak = 0;
/** Order id counter (o1, o2, ...). */
let nextOrder = 1;

// Trend leg.
let trendBuysLeft = 0;
let trendSellsLeft = 0;
/** Qty the trend exit was decided on (chunk denominator). */
let trendSellQty0 = 0n;
/** Close the trend position was decided on (TP/SL reference). */
let trendEntryPx: bigint | null = null;
/** Seq the trend position was decided on (hold clock). */
let trendEntrySeq = -1;
/** Seq of the last trend exit (cooldown clock). */
let lastTrendExit = -1000000;

// Range leg.
let rangeBuysLeft = 0;
let rangeSellsLeft = 0;
/** Qty the range exit was decided on (chunk denominator). */
let rangeSellQty0 = 0n;
/** Close the range position was decided on (TP/SL reference). */
let rangeEntryPx: bigint | null = null;
/** Seq the range position was decided on (hold clock). */
let rangeEntrySeq = -1;
/** Qty held by the range leg (it is the only position when it trades). */
let rangeQty = 0n;

// ------------------------------------------------------------------ helpers

/** close[k] * 10000 > close[k - look] * num (return above (num - 10000) bps). */
function retAbove(look: number, num: bigint): boolean {
  if (closes.length <= look) return false;
  const now = closes[closes.length - 1]!;
  const then = closes[closes.length - 1 - look]!;
  return now * BPS_DEN > then * num;
}

/** close[k] * 10000 < close[k - look] * num (return below (num - 10000) bps). */
function retBelow(look: number, num: bigint): boolean {
  if (closes.length <= look) return false;
  const now = closes[closes.length - 1]!;
  const then = closes[closes.length - 1 - look]!;
  return now * BPS_DEN < then * num;
}

/** Latest close at or above entry * num / 10000. */
function atOrAbove(entry: bigint, num: bigint): boolean {
  return closes[closes.length - 1]! * BPS_DEN >= entry * num;
}

/** Latest close at or below entry * num / 10000. */
function atOrBelow(entry: bigint, num: bigint): boolean {
  return closes[closes.length - 1]! * BPS_DEN <= entry * num;
}

/** Lowest close of the last `look` bars plus the latest, raw units. */
function lowOf(look: number): bigint {
  let lo = closes[closes.length - 1]!;
  for (let k = 1; k <= look && k < closes.length; k++) {
    const c = closes[closes.length - 1 - k]!;
    if (c < lo) lo = c;
  }
  return lo;
}

/** Highest close of the last `look` bars plus the latest, raw units. */
function highOf(look: number): bigint {
  let hi = closes[closes.length - 1]!;
  for (let k = 1; k <= look && k < closes.length; k++) {
    const c = closes[closes.length - 1 - k]!;
    if (c > hi) hi = c;
  }
  return hi;
}

/** Notional of a qty at the latest close, in quote units (micro-USDC). */
function notionalOf(qtyRaw: bigint): bigint {
  if (hello === null || closes.length === 0) return 0n;
  const priceScale = BigInt(hello.symbols[0]!.price_scale);
  const qtyScale = BigInt(hello.symbols[0]!.qty_scale);
  const quoteScale = BigInt(hello.capital.quote_scale);
  // qty_raw / 10^qtyScale * close_raw / 10^priceScale dollars, in quote units.
  const denom = 10n ** (priceScale + qtyScale - quoteScale);
  return (qtyRaw * closes[closes.length - 1]!) / denom;
}

/** Smallest qty whose notional at the latest close is at least `minNotional`. */
function minQtyFor(minNotional: bigint): bigint {
  if (hello === null || closes.length === 0) return 0n;
  const priceScale = BigInt(hello.symbols[0]!.price_scale);
  const qtyScale = BigInt(hello.symbols[0]!.qty_scale);
  const quoteScale = BigInt(hello.capital.quote_scale);
  const denom = 10n ** (priceScale + qtyScale - quoteScale);
  const close = closes[closes.length - 1]!;
  // ceil(minNotional * denom / close)
  return (minNotional * denom + close - 1n) / close;
}

/** One sell chunk of a position being closed in `chunks` equal parts. */
function sellChunk(qty0: bigint, chunksLeft: number, held: bigint): bigint {
  if (chunksLeft <= 1) return held;
  let q = qty0 / BigInt(TREND_CHUNKS);
  if (chunksLeft === 1) return held;
  const floor = minQtyFor(MIN_SELL_NOTIONAL);
  while (q < floor && q < held) q *= 2n;
  if (q > held) q = held;
  return q;
}

function buyOrder(notional: bigint): BuyOrder {
  return { side: 'buy', client_id: `o${nextOrder++}`, symbol, notional_quote_units: notional.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function sellOrder(qtyRaw: bigint): SellOrder {
  return { side: 'sell', client_id: `o${nextOrder++}`, symbol, qty: qtyRaw.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS };
}

// ------------------------------------------------------------------ wire loop

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as { type?: string };
    if (msg.type === 'hello') {
      hello = msg as unknown as Hello;
      symbol = hello.symbols[0]!.symbol;
      warmupBars = hello.warmup_bars ?? 0;
      cash = BigInt(hello.capital.quote_units);
      equity = cash;
    } else if (msg.type === 'batch') {
      const batch = msg as unknown as Batch;
      let fresh = false;
      for (const bar of batch.bars) {
        if (bar.symbol !== symbol) continue;
        closes.push(BigInt(bar.c));
        fresh = true;
      }
      cash = BigInt(batch.account.cash_quote_units);
      equity = BigInt(batch.account.equity_quote_units);
      const prevHeld = prevHeldQty;
      heldQty = 0n;
      for (const p of batch.account.positions) {
        if (p.symbol === symbol) heldQty = BigInt(p.qty);
      }

      // Reconcile the order sent on the previous batch: a fill moves the
      // held qty, a rejection leaves it where it was.
      if (lastSent !== null) {
        if (lastSent.kind === 'buy' && heldQty <= prevHeld) {
          rejectStreak++;
          if (lastSent.leg === 'trend' && trendBuysLeft < TREND_CHUNKS) trendBuysLeft++;
          if (lastSent.leg === 'range' && rangeBuysLeft < RANGE_CHUNKS) rangeBuysLeft++;
          if (rejectStreak >= 3) {
            // Stop forcing a chunk the replay keeps refusing; close what
            // little we hold instead.
            if (lastSent.leg === 'trend') {
              trendBuysLeft = 0;
              if (heldQty > 0n) { trendSellsLeft = TREND_CHUNKS; trendSellQty0 = heldQty; }
            } else {
              rangeBuysLeft = 0;
              if (rangeQty > 0n) { rangeSellsLeft = RANGE_CHUNKS; rangeSellQty0 = rangeQty; }
            }
            rejectStreak = 0;
          }
        } else if (lastSent.kind === 'sell' && heldQty >= prevHeld) {
          rejectStreak++;
          if (lastSent.leg === 'trend' && trendSellsLeft < TREND_CHUNKS) trendSellsLeft++;
          if (lastSent.leg === 'range' && rangeSellsLeft < RANGE_CHUNKS) rangeSellsLeft++;
          if (rejectStreak >= 3) {
            // Sell everything next bar instead of retrying small chunks.
            if (lastSent.leg === 'trend') trendSellsLeft = 1;
            else rangeSellsLeft = 1;
            rejectStreak = 0;
          }
        } else {
          rejectStreak = 0;
        }
        lastSent = null;
      }
      // The range leg's qty is the held qty while it is the only position.
      if (trendBuysLeft === 0 && trendSellsLeft === 0 && trendEntryPx === null) rangeQty = heldQty;
      else if (rangeBuysLeft > 0 || rangeSellsLeft > 0 || rangeEntryPx !== null) rangeQty = heldQty;

      const orders: Order[] = [];
      if (hello !== null && fresh && batch.seq >= warmupBars && closes.length > 0) {
        const last = closes[closes.length - 1]!;

        // --- trend scale-out has priority: finish closing before anything else.
        if (trendSellsLeft > 0) {
          const q = sellChunk(trendSellQty0, trendSellsLeft, heldQty);
          if (q > 0n) {
            orders.push(sellOrder(q));
            lastSent = { kind: 'sell', leg: 'trend' };
          }
          trendSellsLeft--;
          if (trendSellsLeft === 0) { lastTrendExit = batch.seq; trendEntryPx = null; }
        } else if (rangeSellsLeft > 0) {
          const q = sellChunk(rangeSellQty0, rangeSellsLeft, rangeQty);
          if (q > 0n) {
            orders.push(sellOrder(q));
            lastSent = { kind: 'sell', leg: 'range' };
          }
          rangeSellsLeft--;
          if (rangeSellsLeft === 0) rangeEntryPx = null;
        } else if (trendBuysLeft > 0) {
          // Keep scaling in while the trend still holds; abort on a fade.
          if (retAbove(TREND_LOOK, TREND_ABORT_NUM)) {
            const chunk = cash / BigInt(trendBuysLeft);
            if (chunk >= MIN_NOTIONAL) {
              orders.push(buyOrder(chunk));
              lastSent = { kind: 'buy', leg: 'trend' };
            }
            trendBuysLeft--;
          } else {
            trendBuysLeft = 0;
            if (heldQty > 0n) { trendSellsLeft = TREND_CHUNKS; trendSellQty0 = heldQty; }
          }
        } else if (rangeBuysLeft > 0) {
          const chunk = RANGE_NOTIONAL / BigInt(RANGE_CHUNKS);
          if (cash >= chunk) {
            orders.push(buyOrder(chunk));
            lastSent = { kind: 'buy', leg: 'range' };
          }
          rangeBuysLeft--;
        } else if (heldQty > 0n && trendEntryPx !== null) {
          // Holding a trend position: exits.
          const rVs = trendEntryPx;
          let exit = false;
          if (atOrAbove(rVs, TREND_TP_NUM)) exit = true;
          else if (atOrBelow(rVs, TREND_SL_NUM)) exit = true;
          else if (batch.seq - trendEntrySeq >= TREND_HOLD_MAX) exit = true;
          else if (retBelow(TREND_LOOK, TREND_FADE_NUM)) exit = true;
          if (exit) { trendSellsLeft = TREND_CHUNKS; trendSellQty0 = heldQty; }
        } else if (rangeQty > 0n && rangeEntryPx !== null) {
          // Holding a range position: exits.
          const rVs = rangeEntryPx;
          let exit = false;
          if (atOrAbove(rVs, RANGE_TP_NUM)) exit = true;
          else if (atOrBelow(rVs, RANGE_SL_NUM)) exit = true;
          else if (batch.seq - rangeEntrySeq >= RANGE_HOLD_MAX) exit = true;
          if (exit) { rangeSellsLeft = RANGE_CHUNKS; rangeSellQty0 = rangeQty; }
        } else if (heldQty === 0n) {
          // Flat: trend entry first, range entry only when no trend signal.
          if (batch.seq - lastTrendExit >= TREND_COOLDOWN && retAbove(TREND_LOOK, TREND_ENTER_NUM)) {
            const chunks = cash / MIN_NOTIONAL >= BigInt(TREND_CHUNKS) ? TREND_CHUNKS : Number(cash / MIN_NOTIONAL);
            if (chunks > 0) {
              trendBuysLeft = chunks;
              trendEntrySeq = batch.seq;
              trendEntryPx = last;
              const chunk = cash / BigInt(trendBuysLeft);
              orders.push(buyOrder(chunk));
              lastSent = { kind: 'buy', leg: 'trend' };
              trendBuysLeft--;
            }
          } else if (closes.length > RANGE_LOOK) {
            const lo = lowOf(RANGE_LOOK);
            const hi = highOf(RANGE_LOOK);
            const nearLow = last * BPS_DEN <= lo * RANGE_LOW_NUM;
            const wideEnough = hi * BPS_DEN >= lo * RANGE_SPAN_NUM;
            const bouncing = closes.length > 5 && last > closes[closes.length - 1 - 5]!;
            const notFalling = retAbove(TREND_LOOK, RANGE_TREND_FLOOR_NUM);
            if (nearLow && wideEnough && bouncing && notFalling && cash >= RANGE_NOTIONAL) {
              rangeBuysLeft = RANGE_CHUNKS;
              rangeEntrySeq = batch.seq;
              rangeEntryPx = last;
              const chunk = RANGE_NOTIONAL / BigInt(RANGE_CHUNKS);
              orders.push(buyOrder(chunk));
              lastSent = { kind: 'buy', leg: 'range' };
              rangeBuysLeft--;
            }
          }
        }
      }

      prevHeldQty = heldQty;
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
    } else if (msg.type === 'done') {
      break;
    }
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
