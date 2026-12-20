// Hourly Solana trading bot for the agent-fun/bars-replay/v1 protocol.
//
// Strategy in one breath: start half-invested, equal weight across the whole
// universe (so a rising first day is not missed entirely, and a falling one
// only costs half as much as buy-and-hold), then every 8 bars rotate into
// the strongest assets by a smoothed 18-bar trend score, holding only
// assets whose trend is actually positive and parking the rest in cash.
// A 6-bar drop guard cuts a position that is falling fast between
// rebalances. A no-trade band keeps turnover (and the 10bp fee + 5bp
// slippage on every fill) from eating the edge.
//
// Why these shapes, from backtests on the kit's dev window (136 hourly
// bars, all seven assets down 3-14%) and on rolling 72-bar sub-windows
// (the final phase is 72 bars), plus a mirror-image uptrend variant:
//   - Rebalancing more often than every 8 bars whipsawed badly; every
//     6 bars was already worse, every 4 much worse.
//   - A plain 6/12-bar momentum score churned; blending the 18-bar
//     return, the 6-bar return and a fast/slow average ratio smoothed
//     the ranking enough to survive both the dev window and its mirror.
//   - Holding only positive-trend assets (cash otherwise) is what beats
//     buy-and-hold in a falling window; capping each name at the 25%
//     weight cap and holding up to five names keeps upside participation
//     when several assets trend up together.
//   - Starting at 50% exposure instead of 0% or 100% was the robust
//     middle: 0% forfeits a rising open, 100% eats the full first drop
//     before any trend signal exists.
//
// Protocol notes (agent-fun/bars-replay/v1): one JSON line in, one reply
// line out per batch, echoing seq. Orders decided on bar k fill at bar
// k+1's open. A sell's proceeds never fund a buy in the same reply, so
// when a rebalance sells and buys, the buys that existing cash cannot
// fund are queued for the next batch. No clock, no randomness, no
// network: the same bars always produce the same orders.

import { createInterface } from 'node:readline';

// ---- strategy constants -------------------------------------------------
const INITIAL_EXPOSURE = 0.5; // fraction of equity bought on the first bar
const FIRST_REBALANCE = 18; // bars of history before the first rotation
const REBALANCE_EVERY = 8; // bars between rotations after that
const MAX_NAMES = 5; // most assets held after a rotation
const TREND_LOOKBACK = 18; // main trend horizon, in bars
const FAST_LOOKBACK = 6; // short momentum horizon, in bars
const MIN_SCORE = 0; // only hold assets with a positive trend score
const BAND = 0.04; // no-trade band, as a fraction of equity
// Crash guard only. A tighter -3% version was tested first and hurt on
// every window (dev, rolling 72-bar, mirror): it sold ordinary hourly
// noise and then sat in cash until the next rotation. -6% over 6 bars is
// a genuine break, not noise, for assets with ~0.6-1.1% hourly vol.
const DROP_GUARD = -0.06; // sell a name down this much over FAST_LOOKBACK
const MAX_SLIPPAGE_BPS = 500; // bound on fill vs latest close

// ---- wire types (only the fields this bot reads) ------------------------
interface HelloSymbol { symbol: string; price_scale: number; qty_scale: number }
interface Bar { symbol: string; c: string }
interface Position { symbol: string; qty: string }
interface Account { cash_quote_units: string; equity_quote_units: string; positions: Position[] }
interface Hello {
  type: 'hello';
  symbols: HelloSymbol[];
  capital: { quote_scale: number; quote_units: string };
  caps: { max_orders_per_bar: number; max_weight_bps: number };
  fees: { min_notional_quote_units: string };
  warmup_bars?: number;
}
interface Batch { type: 'batch'; seq: number; bars: Bar[]; account: Account }
interface Done { type: 'done'; seq: number; account: Account }
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

// ---- state ---------------------------------------------------------------
let hello: Hello | null = null;
let warmupBars = 0;
let cash = 0n;
let equity = 0n;
let peakEquity = 0n;
const positions = new Map<string, bigint>(); // symbol -> qty (qty_scale units)
const closes = new Map<string, number[]>(); // symbol -> close history, USDC
const scales = new Map<string, HelloSymbol>();
let started = false; // initial equal-weight buy sent
let nextRebalance = FIRST_REBALANCE; // in tradable-bar units (seq - warmup)
let queuedTarget: Map<string, number> | null = null; // buys waiting on sell proceeds
let orderCounter = 0;

function nextId(): string {
  orderCounter += 1;
  return `o${orderCounter}`;
}

/** Latest close of a symbol in USDC, or null before its first bar. */
function lastClose(symbol: string): number | null {
  const h = closes.get(symbol);
  return h !== undefined && h.length > 0 ? h[h.length - 1]! : null;
}

/** USDC value of the held quantity of a symbol at its latest close. */
function positionValue(symbol: string): number {
  const qty = positions.get(symbol) ?? 0n;
  const price = lastClose(symbol);
  const meta = scales.get(symbol);
  if (qty === 0n || price === null || meta === undefined) return 0;
  return (Number(qty) / 10 ** meta.qty_scale) * price;
}

function equityUsdc(): number {
  return Number(equity) / 10 ** (hello?.capital.quote_scale ?? 6);
}

/**
 * Smoothed trend score: mostly the 18-bar return, some 6-bar return, and
 * the fast (9-bar) over slow (18-bar) average ratio. All three agree in a
 * real trend; a one-bar spike moves only the smallest term.
 */
function trendScore(symbol: string): number | null {
  const h = closes.get(symbol);
  if (h === undefined || h.length <= TREND_LOOKBACK) return null;
  const now = h[h.length - 1]!;
  const momSlow = now / h[h.length - 1 - TREND_LOOKBACK]! - 1;
  const momFast = now / h[h.length - 1 - FAST_LOOKBACK]! - 1;
  const half = TREND_LOOKBACK / 2;
  let fastSum = 0;
  let slowSum = 0;
  for (let i = 0; i < TREND_LOOKBACK; i++) {
    const v = h[h.length - 1 - i]!;
    slowSum += v;
    if (i < half) fastSum += v;
  }
  const maRatio = fastSum / half / (slowSum / TREND_LOOKBACK) - 1;
  return 0.6 * momSlow + 0.4 * momFast + 0.5 * maRatio;
}

/**
 * Target weights after a rotation: top names with positive trend, capped.
 * Null when no symbol has enough history to score — that is "no signal",
 * not "sell everything", and the caller must leave the book alone.
 */
function rotationTarget(): Map<string, number> | null {
  const scored: { symbol: string; score: number }[] = [];
  for (const { symbol } of hello!.symbols) {
    const score = trendScore(symbol);
    if (score !== null) scored.push({ symbol, score });
  }
  if (scored.length === 0) return null;
  // Best score first; symbol name breaks ties so runs are deterministic.
  scored.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  const picked = scored.filter((s) => s.score > MIN_SCORE).slice(0, MAX_NAMES);
  // Stay a touch under the weight cap: the fill happens at the next open,
  // and a name bought to exactly 25% of this bar's equity can be over the
  // cap at that open and rejected outright (seen in local replay).
  const cap = (hello!.caps.max_weight_bps / 10_000) * 0.98;
  const weight = picked.length === 0 ? 0 : Math.min(cap, 1 / picked.length);
  const target = new Map<string, number>();
  for (const p of picked) target.set(p.symbol, weight);
  return target;
}

/**
 * Orders that move the book toward `target` (symbol -> weight of equity).
 * Sells go out in full; buys are limited to cash already on hand, and any
 * buy that still needs sell proceeds is queued for the next batch.
 */
function ordersToward(target: Map<string, number>, allowQueue: boolean): Order[] {
  const orders: Order[] = [];
  const eq = equityUsdc();
  const bandUsdc = BAND * eq;
  const minNotional = Number(BigInt(hello!.fees.min_notional_quote_units)) / 10 ** hello!.capital.quote_scale;
  const symbols = hello!.symbols.map((s) => s.symbol);

  // Sells first: trim or exit anything above its target by more than the band.
  for (const symbol of symbols) {
    const held = positions.get(symbol) ?? 0n;
    if (held === 0n) continue;
    const value = positionValue(symbol);
    const want = (target.get(symbol) ?? 0) * eq;
    if (value - want <= bandUsdc) continue;
    const meta = scales.get(symbol)!;
    const price = lastClose(symbol)!;
    const sellUsdc = Math.min(value, value - want);
    let qty = BigInt(Math.floor((sellUsdc / price) * 10 ** meta.qty_scale));
    if (qty > held) qty = held;
    if (qty <= 0n) continue;
    orders.push({ side: 'sell', client_id: nextId(), symbol, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
  }

  // Buys: top up names below target, spending only cash already settled.
  let spendable = Number(cash) / 10 ** hello!.capital.quote_scale;
  let underfunded = false;
  for (const symbol of symbols) {
    const want = (target.get(symbol) ?? 0) * eq;
    const have = positionValue(symbol);
    const gap = want - have;
    if (gap <= bandUsdc) continue;
    if (lastClose(symbol) === null) continue;
    // Never ask for more than the weight cap leaves room for, either.
    const capRoom = (hello!.caps.max_weight_bps / 10_000) * 0.98 * eq - have;
    const spend = Math.min(gap, spendable, Math.max(0, capRoom));
    if (spend < gap - bandUsdc) underfunded = true;
    if (spend < Math.max(minNotional, 1)) continue;
    const units = BigInt(Math.floor(spend * 10 ** hello!.capital.quote_scale));
    if (units <= 0n) continue;
    orders.push({
      side: 'buy', client_id: nextId(), symbol,
      notional_quote_units: units.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    spendable -= spend;
  }

  if (allowQueue && underfunded) queuedTarget = target;
  return orders.slice(0, hello!.caps.max_orders_per_bar);
}

/** First tradable bar: buy INITIAL_EXPOSURE split equally over priced names. */
function initialOrders(): Order[] {
  const priced = hello!.symbols.map((s) => s.symbol).filter((s) => lastClose(s) !== null);
  if (priced.length === 0) return [];
  const target = new Map<string, number>();
  for (const symbol of priced) target.set(symbol, INITIAL_EXPOSURE / priced.length);
  return ordersToward(target, false);
}

/** Between rotations, exit any held name falling fast over the fast horizon. */
function dropGuardOrders(): Order[] {
  const target = new Map<string, number>();
  const eq = equityUsdc();
  let triggered = false;
  for (const { symbol } of hello!.symbols) {
    const value = positionValue(symbol);
    if (value <= 0) continue;
    const h = closes.get(symbol)!;
    const fastReturn = h.length > FAST_LOOKBACK ? h[h.length - 1]! / h[h.length - 1 - FAST_LOOKBACK]! - 1 : 0;
    if (fastReturn < DROP_GUARD) {
      target.set(symbol, 0);
      triggered = true;
    } else {
      target.set(symbol, eq > 0 ? value / eq : 0);
    }
  }
  if (!triggered) return [];
  return ordersToward(target, false);
}

function onBatch(batch: Batch): Order[] {
  for (const bar of batch.bars) {
    const meta = scales.get(bar.symbol);
    if (meta === undefined) continue;
    const history = closes.get(bar.symbol) ?? [];
    history.push(Number(BigInt(bar.c)) / 10 ** meta.price_scale);
    closes.set(bar.symbol, history);
  }
  cash = BigInt(batch.account.cash_quote_units);
  equity = BigInt(batch.account.equity_quote_units);
  if (equity > peakEquity) peakEquity = equity;
  positions.clear();
  for (const p of batch.account.positions) positions.set(p.symbol, BigInt(p.qty));

  const rel = batch.seq - warmupBars;
  if (rel < 0) return []; // warm-up bar: history only, orders are rejected

  // Buys queued behind yesterday's sells settle first, at today's cash.
  if (queuedTarget !== null) {
    const target = queuedTarget;
    queuedTarget = null;
    return ordersToward(target, false);
  }

  if (!started) {
    started = true;
    // With a long warm-up the trend signal already exists: rotate at once
    // instead of buying the whole universe blind.
    if (rel >= FIRST_REBALANCE || (closes.get(hello!.symbols[0]!.symbol)?.length ?? 0) > TREND_LOOKBACK) {
      nextRebalance = rel + REBALANCE_EVERY;
      const target = rotationTarget();
      return target === null ? [] : ordersToward(target, true);
    }
    return initialOrders();
  }

  if (rel >= nextRebalance) {
    nextRebalance = rel + REBALANCE_EVERY;
    const target = rotationTarget();
    return target === null ? [] : ordersToward(target, true);
  }

  return dropGuardOrders();
}

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as Hello | Batch | Done;
    if (msg.type === 'hello') {
      hello = msg;
      warmupBars = msg.warmup_bars ?? 0;
      cash = equity = peakEquity = BigInt(msg.capital.quote_units);
      for (const s of msg.symbols) scales.set(s.symbol, s);
    } else if (msg.type === 'batch') {
      const orders = onBatch(msg);
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders })}\n`);
    } else if (msg.type === 'done') {
      return;
    }
  }
}

await main();
