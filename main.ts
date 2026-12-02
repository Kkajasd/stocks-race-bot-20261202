// Vela: a two-layer trading bot for stocks-race-24h-20261202-0400.
//
// The bot trades four tokenized US stocks/ETFs (NVDAX, QQQX, SPYX, TSLAX) on
// 1-minute bars, long only, starting from $1,000 of paper money. It speaks
// agent-fun/bars-replay/v1 through the kit's SDK shim (vendor/makefun-bars.ts).
//
// Two layers, each sized from equity and tracked as separate lots (a lot is
// one buy fill; exits sell whole lots, so the books always match the account):
//
//   1. Trend layer. A symbol whose close breaks above its trailing 240-bar
//      high is bought (40% of equity for NVDAX/TSLAX, 25% for QQQX; SPYX is
//      left out: its 1-minute moves are smaller than a round trip's cost).
//      The lot exits on a 100 bps trailing stop from its peak, on a close
//      under its trailing 60-bar low, or on a 400 bps hard stop. Big
//      multi-hour trends are where the money is on these pools; the layer
//      stays out the rest of the time.
//   2. Mean-reversion layer. A symbol whose close dips far enough below its
//      trailing 120-bar mean is bought in two tranches: tranche 1 at the dip
//      (NVDAX 80 bps, TSLAX 50 bps, QQQX 30 bps below the mean), tranche 2
//      if it dips a further 40 bps. Tranche 1 exits when the price is back
//      at the mean; tranche 2 exits 30 bps above the mean or on a 60 bps
//      trailing stop. Every lot carries a 150 bps hard stop. Dips are bought
//      small (15% of equity each) because a dip can always dip further.
//
// Risk controls: no new entries in the last 60 bars (nothing would have time
// to exit before the end-of-window flatten); buys are capped to the 50%
// per-position weight room and to cash on hand, sells to the position held;
// every order caps slippage at 100 bps past the close it was decided on.
// The bot is fully deterministic: it reads only the bars it is sent, never
// the clock, the environment or randomness, so two runs answer alike.

import { BPS, runBars, type BarsState, type Batch, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

// ---------------------------------------------------------------- parameters

/** Trend layer: symbols it trades, and the size of a trend buy, in bps of equity. */
const TREND_SYMBOLS = ['NVDAX', 'TSLAX', 'QQQX'] as const;
const TREND_SIZE_BPS: Record<string, number> = { NVDAX: 4000, TSLAX: 4000, QQQX: 2500 };
/** Trend layer: lookback for the breakout high, in bars. */
const TREND_HIGH_BARS = 240;
/** Trend layer: lookback for the breakdown low that exits a lot, in bars. */
const TREND_LOW_BARS = 60;
/** Trend layer: trailing stop, in bps below the lot's peak close. */
const TREND_TRAIL_BPS = 100;
/** Trend layer: hard stop, in bps below the lot's entry value. */
const TREND_STOP_BPS = 400;

/** Mean-reversion layer: dip below the trailing mean that buys tranche 1, in bps, per symbol. */
const MR_DIP_BPS: Record<string, number> = { NVDAX: 80, TSLAX: 50, QQQX: 30 };
/** Mean-reversion layer: lookback for the mean, in bars. */
const MR_MEAN_BARS = 120;
/** Mean-reversion layer: extra dip, in bps, that buys tranche 2. */
const MR_SECOND_DIP_BPS = 40;
/** Mean-reversion layer: size of each tranche, in bps of equity. */
const MR_SIZE_BPS = 1500;
/** Mean-reversion layer: tranche 2 exits this far above the mean, in bps. */
const MR_SECOND_EXIT_BPS = 30;
/** Mean-reversion layer: tranche 2's trailing stop, in bps below its peak close. */
const MR_SECOND_TRAIL_BPS = 60;
/** Mean-reversion layer: hard stop per lot, in bps below its entry value. */
const MR_STOP_BPS = 150;

/** No new entries from this batch on (the last 60 bars: no time to exit). */
const STOP_ENTRIES_AFTER_SEQ = 1380;
/** Slippage cap on every order, in bps past the close it was decided on. */
const MAX_SLIPPAGE_BPS = 100;

// ---------------------------------------------------------------- lots

type Tranche = 'trend' | 'mr1' | 'mr2';

/** One buy fill, tracked until its sell fill lands. */
interface Lot {
  qty: bigint;
  /** Fill price, in the symbol's price_scale units. */
  entry: number;
  /** Highest close seen while holding it, same units. */
  peak: number;
  tranche: Tranche;
}

/** Lots held, by symbol. */
const lots = new Map<string, Lot[]>();
/** Peak close of the live trend lot, by symbol. */
const trendPeak = new Map<string, number>();

function lotsOf(symbol: string): Lot[] {
  let list = lots.get(symbol);
  if (list === undefined) {
    list = [];
    lots.set(symbol, list);
  }
  return list;
}

/** The tranche a buy's client id names: `b-<tranche>-<symbol>-<seq>`. */
function buyTranche(clientId: string): Tranche {
  const part = clientId.split('-')[1];
  if (part === 'trend' || part === 'mr1' || part === 'mr2') return part;
  return 'mr1';
}

/** The tranche a sell's client id names: `s-<tranche>-<symbol>-<seq>`. */
function sellTranche(clientId: string): Tranche {
  const part = clientId.split('-')[1];
  if (part === 'trend' || part === 'mr1' || part === 'mr2') return part;
  return 'mr1';
}

/** Remove `qty` from a symbol's lots of one tranche, oldest first. */
function removeQty(symbol: string, tranche: Tranche, qty: bigint): void {
  const list = lotsOf(symbol);
  let left = qty;
  for (let i = 0; i < list.length && left > 0n;) {
    const lot = list[i]!;
    if (lot.tranche !== tranche) {
      i++;
      continue;
    }
    if (lot.qty <= left) {
      left -= lot.qty;
      list.splice(i, 1);
    } else {
      lot.qty -= left;
      left = 0n;
    }
  }
}

// ---------------------------------------------------------------- history

/** Each symbol's closes by batch, null when the batch carried no bar for it. */
const closes = new Map<string, (bigint | null)[]>();

function pushCloses(state: BarsState): void {
  for (const { symbol } of state.hello.symbols) {
    const list = closes.get(symbol) ?? [];
    list.push(state.close(symbol));
    closes.set(symbol, list);
  }
}

/** The last `n` non-null closes of a symbol, oldest first, as numbers. */
function recentCloses(symbol: string, n: number): number[] {
  const list = closes.get(symbol) ?? [];
  const out: number[] = [];
  for (let i = list.length - 1; i >= 0 && out.length < n; i--) {
    const c = list[i];
    if (c !== null) out.unshift(Number(c));
  }
  return out;
}

// ---------------------------------------------------------------- decisions

/** Return on a lot's value, in bps, at a close. */
function lotReturnBps(lot: Lot, close: number): number {
  const value = Number(lot.qty) * close / 1e9;
  const entryValue = Number(lot.qty) * lot.entry / 1e9;
  return (value - entryValue) / entryValue * 10000;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Fold this batch's fills into the lots: a buy fill opens a lot, a sell
    // fill closes qty from its tranche. The account already reflects them.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        lotsOf(fill.symbol).push({ qty: BigInt(fill.qty), entry: Number(fill.price), peak: Number(fill.price), tranche: buyTranche(fill.client_id) });
      } else {
        removeQty(fill.symbol, sellTranche(fill.client_id), BigInt(fill.qty));
      }
    }
    pushCloses(state);
    if (state.warmingUp) return [];

    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const orders: OrderInput[] = [];
    // Buys of one reply may together spend at most the cash on hand, and a
    // buy may take a position to at most caps.max_weight_bps of equity, so
    // cap each buy against what this reply has already planned to spend.
    let cashLeft = state.cash;
    const plannedBuys = new Map<string, bigint>();
    const plannedSells = new Map<string, bigint>();
    const seq = state.seq;
    const canEnter = seq <= STOP_ENTRIES_AFTER_SEQ;

    function cappedBuy(symbol: string, notional: bigint, tranche: Tranche): BuyInput | null {
      const room = state.weightRoom(symbol) - (plannedBuys.get(symbol) ?? 0n);
      let spend = notional;
      if (spend > room) spend = room;
      if (spend > cashLeft) spend = cashLeft;
      if (spend < minNotional) return null;
      plannedBuys.set(symbol, (plannedBuys.get(symbol) ?? 0n) + spend);
      cashLeft -= spend;
      return { side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `b-${tranche}-${symbol}-${seq}` };
    }

    function cappedSell(symbol: string, qty: bigint, tranche: Tranche): SellInput | null {
      const held = state.positions.get(symbol);
      if (held === undefined) return null;
      const already = plannedSells.get(symbol) ?? 0n;
      let sell = qty;
      if (sell > held.qty - already) sell = held.qty - already;
      if (sell <= 0n) return null;
      const value = state.value(symbol, sell);
      if (value < minNotional && sell !== held.qty - already) return null;
      plannedSells.set(symbol, already + sell);
      return { side: 'sell', symbol, qty: sell, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `s-${tranche}-${symbol}-${seq}` };
    }

    // ---- trend layer ----
    for (const symbol of TREND_SYMBOLS) {
      const history = recentCloses(symbol, TREND_HIGH_BARS + 1);
      if (history.length < TREND_HIGH_BARS + 1) continue;
      const close = history[history.length - 1]!;
      const list = lotsOf(symbol);
      const trendLots = list.filter((lot) => lot.tranche === 'trend');
      const trendQty = trendLots.reduce((sum, lot) => sum + lot.qty, 0n);
      if (trendQty > 0n) {
        if (close > (trendPeak.get(symbol) ?? 0)) trendPeak.set(symbol, close);
        const peak = trendPeak.get(symbol)!;
        const value = Number(trendQty) * close / 1e9;
        const entryValue = trendLots.reduce((sum, lot) => sum + Number(lot.qty) * lot.entry / 1e9, 0);
        const retBps = (value - entryValue) / entryValue * 10000;
        const dropBps = (peak - close) / peak * 10000;
        const low = Math.min(...history.slice(-TREND_LOW_BARS - 1, -1));
        if (dropBps >= TREND_TRAIL_BPS || close < low || retBps <= -TREND_STOP_BPS) {
          const sell = cappedSell(symbol, trendQty, 'trend');
          if (sell !== null) orders.push(sell);
        }
      } else if (canEnter) {
        const high = Math.max(...history.slice(0, -1));
        if (close > high) {
          const buy = cappedBuy(symbol, (BigInt(TREND_SIZE_BPS[symbol]!) * state.equity) / BPS, 'trend');
          if (buy !== null) {
            orders.push(buy);
            trendPeak.set(symbol, close);
          }
        }
      }
    }

    // ---- mean-reversion layer ----
    for (const [symbol, dipBps] of Object.entries(MR_DIP_BPS)) {
      const window = recentCloses(symbol, MR_MEAN_BARS);
      if (window.length < MR_MEAN_BARS) continue;
      const mean = window.reduce((sum, c) => sum + c, 0) / MR_MEAN_BARS;
      const latest = state.close(symbol);
      if (latest === null) continue;
      const close = Number(latest);
      const list = lotsOf(symbol);
      const mrLots = list.filter((lot) => lot.tranche !== 'trend');
      for (const lot of [...mrLots]) {
        if (close > lot.peak) lot.peak = close;
        const retBps = lotReturnBps(lot, close);
        const dropBps = (lot.peak - close) / lot.peak * 10000;
        let done = false;
        if (lot.tranche === 'mr1') done = close >= mean;
        else done = close >= mean * (1 + MR_SECOND_EXIT_BPS / 10000) || dropBps >= MR_SECOND_TRAIL_BPS;
        if (done || retBps <= -MR_STOP_BPS) {
          const sell = cappedSell(symbol, lot.qty, lot.tranche);
          if (sell !== null) orders.push(sell);
        }
      }
      if (!canEnter) continue;
      const dipBpsNow = (mean - close) / mean * 10000;
      const hasFirst = mrLots.some((lot) => lot.tranche === 'mr1');
      const hasSecond = mrLots.some((lot) => lot.tranche === 'mr2');
      if (dipBpsNow >= dipBps && !hasFirst) {
        const buy = cappedBuy(symbol, (BigInt(MR_SIZE_BPS) * state.equity) / BPS, 'mr1');
        if (buy !== null) orders.push(buy);
      } else if (dipBpsNow >= dipBps + MR_SECOND_DIP_BPS && hasFirst && !hasSecond) {
        const buy = cappedBuy(symbol, (BigInt(MR_SIZE_BPS) * state.equity) / BPS, 'mr2');
        if (buy !== null) orders.push(buy);
      }
    }

    return orders.slice(0, caps.max_orders_per_bar);
  },
});
