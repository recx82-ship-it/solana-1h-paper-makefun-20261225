// Solana 1H bar paper bot: cross-sectional momentum rotation with a trend gate.
//
// Idea, in one paragraph: every eight scored hourly bars, rank the whole
// universe by a blend of 24h, 12h and 6h returns, penalised by recent
// hourly volatility. Only assets trading above their 24h exponential
// average, with the 8h average also above it, are eligible. Hold at most
// three of them, sized by inverse volatility under the weight cap, and
// keep the rest in cash. When nothing passes the gate, hold two small
// probe positions in the least-bad names instead of sitting fully out:
// the probe keeps the bot participating (and trading) through a bounce
// without betting the account on a downtrend. A per-position stop and an
// account drawdown brake sit underneath the rotation.
//
// The wire protocol is agent-fun/bars-replay/v1: newline-delimited JSON
// on stdin (hello, then one batch per bar, then done) and exactly one
// reply line per batch on stdout. Orders decided on a bar fill at the
// next bar's open. The bot reads no clock, no environment and no random
// source, so two runs over the same bars produce identical replies.

import { createInterface } from 'node:readline';

type U64 = string;

interface HelloSymbol {
  symbol: string;
  mint: string;
  price_scale: number;
  qty_scale: number;
}

interface Position {
  symbol: string;
  qty: U64;
  cost_quote_units: U64;
}

interface Account {
  cash_quote_units: U64;
  positions: Position[];
  equity_quote_units: U64;
}

interface Bar {
  symbol: string;
  t: number;
  o: U64;
  h: U64;
  l: U64;
  c: U64;
  v: U64 | null;
  o_depth: U64[];
  c_depth: U64[];
}

interface Hello {
  type: 'hello';
  protocol: string;
  seed: U64;
  symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: U64 };
  bar_interval: string;
  first_close_ms: number;
  caps: {
    max_open_positions: number;
    max_orders_per_bar: number;
    max_weight_bps: number;
    shorts: boolean;
    leverage: boolean;
  };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: U64 };
  latency_bars: number;
  warmup_bars?: number;
}

interface Batch {
  type: 'batch';
  seq: number;
  t: number;
  bars: Bar[];
  fills: unknown[];
  account: Account;
}

type Order =
  | {
      side: 'buy';
      client_id: string;
      symbol: string;
      notional_quote_units: U64;
      max_slippage_bps: number;
    }
  | {
      side: 'sell';
      client_id: string;
      symbol: string;
      qty: U64;
      max_slippage_bps: number;
    };

// ---- strategy constants -------------------------------------------------
const REBALANCE_EVERY = 8; // scored bars between rotations
const MAX_PICKS = 3; // names held when the trend gate passes some
const TOTAL_EXPOSURE = 0.95; // fraction of equity aimed at picks
const PROBE_WEIGHT = 0.06; // per-name weight when nothing passes
const PROBE_COUNT = 2;
const HYSTERESIS = 0.01; // score bonus for incumbents, damps churn
const BAND_FRACTION = 0.02; // ignore target gaps under 2% of equity
const FINE_BAND_FRACTION = 0.005; // tighter band late, to keep trading
const STOP_LOSS = 0.06; // sell a position down 6% from its cost
const DRAWDOWN_BRAKE = 0.12; // halve exposure past 12% account drawdown
const MAX_SLIPPAGE_BPS = 250; // refuse fills moved more than 2.5%

// ---- state ---------------------------------------------------------------
let hello: Hello | null = null;
const symbolInfo = new Map<string, HelloSymbol>();
const closes = new Map<string, number[]>();
const latestClose = new Map<string, bigint>();
let account: Account | null = null;
let peakEquity = 0n;
let ordersSent = 0;
let orderCounter = 0;
let incumbents: string[] = [];

function priceOf(bar: Bar): number {
  const info = symbolInfo.get(bar.symbol);
  const scale = info === undefined ? 0 : info.price_scale;
  return Number(bar.c) / 10 ** scale;
}

// Value of a held quantity at the latest close, in quote units.
function positionValue(symbol: string, qty: bigint): bigint {
  const info = symbolInfo.get(symbol);
  const close = latestClose.get(symbol);
  if (info === undefined || close === undefined || hello === null) return 0n;
  const numerator = qty * close * 10n ** BigInt(hello.capital.quote_scale);
  const denominator = 10n ** BigInt(info.qty_scale + info.price_scale);
  return numerator / denominator;
}

function heldPositions(): Map<string, Position> {
  const held = new Map<string, Position>();
  if (account !== null) {
    for (const position of account.positions) held.set(position.symbol, position);
  }
  return held;
}

// ---- indicators ----------------------------------------------------------
function ema(values: number[], span: number): number {
  const usable = values.slice(-Math.max(span * 4, span));
  const k = 2 / (Math.min(span, usable.length) + 1);
  let average = usable[0];
  for (const value of usable) average = value * k + average * (1 - k);
  return average;
}

function trailingReturn(values: number[], hours: number): number {
  const back = Math.min(hours, values.length - 1);
  if (back <= 0) return 0;
  const past = values[values.length - 1 - back];
  if (past <= 0) return 0;
  return values[values.length - 1] / past - 1;
}

function hourlyVolatility(values: number[], hours: number): number {
  const returns: number[] = [];
  const start = Math.max(1, values.length - hours);
  for (let i = start; i < values.length; i += 1) {
    if (values[i - 1] > 0 && values[i] > 0) {
      returns.push(Math.log(values[i] / values[i - 1]));
    }
  }
  if (returns.length < 3) return 0.01;
  const mean = returns.reduce((sum, r) => sum + r, 0) / returns.length;
  const variance =
    returns.reduce((sum, r) => sum + (r - mean) * (r - mean), 0) / returns.length;
  return Math.sqrt(variance);
}

interface Scored {
  symbol: string;
  score: number;
  trendOk: boolean;
  volatility: number;
}

function scoreUniverse(): Scored[] {
  const scored: Scored[] = [];
  for (const symbol of symbolInfo.keys()) {
    const values = closes.get(symbol) ?? [];
    if (values.length < 7) continue;
    const volatility = hourlyVolatility(values, 24);
    let score =
      0.45 * trailingReturn(values, 24) +
      0.35 * trailingReturn(values, 12) +
      0.2 * trailingReturn(values, 6) -
      0.5 * volatility;
    if (incumbents.includes(symbol)) score += HYSTERESIS;
    const slow = ema(values, 24);
    const fast = ema(values, 8);
    const last = values[values.length - 1];
    scored.push({ symbol, score, trendOk: last > slow && fast > slow, volatility });
  }
  // Deterministic order: score descending, symbol ascending on a tie.
  scored.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return scored;
}

// Target weights as fractions of equity, before caps and bands.
function targetWeights(): Map<string, number> {
  const targets = new Map<string, number>();
  const scored = scoreUniverse();
  if (scored.length === 0) return targets;
  // Cold start: with under 25 closes the 24h average and 24h return are
  // seeded artefacts, not a trend. Hold probes only until the history
  // can actually support the gate (warm-up bars count toward it).
  const history = Math.max(...[...closes.values()].map((v) => v.length), 0);
  const picks =
    history < 25
      ? []
      : scored.filter((s) => s.score > 0 && s.trendOk).slice(0, MAX_PICKS);
  if (picks.length === 0) {
    incumbents = [];
    for (const probe of scored.slice(0, PROBE_COUNT)) {
      targets.set(probe.symbol, PROBE_WEIGHT);
    }
    return targets;
  }
  incumbents = picks.map((p) => p.symbol);
  const capWeight =
    hello === null ? 0.245 : Math.min(0.245, hello.caps.max_weight_bps / 10000 - 0.005);
  const inverse = picks.map((p) => 1 / Math.max(p.volatility, 0.002));
  const inverseTotal = inverse.reduce((sum, v) => sum + v, 0);
  picks.forEach((pick, i) => {
    targets.set(
      pick.symbol,
      Math.min(capWeight, (TOTAL_EXPOSURE * inverse[i]) / inverseTotal),
    );
  });
  // Hand the weight the cap shaved off back to names still under it.
  let excess = TOTAL_EXPOSURE - [...targets.values()].reduce((sum, w) => sum + w, 0);
  for (const pick of picks) {
    if (excess <= 0) break;
    const current = targets.get(pick.symbol) ?? 0;
    const add = Math.min(capWeight - current, excess / picks.length);
    if (add > 0) {
      targets.set(pick.symbol, current + add);
      excess -= add;
    }
  }
  return targets;
}

// ---- order construction --------------------------------------------------
function nextClientId(): string {
  orderCounter += 1;
  return `r${orderCounter}`;
}

function ordersForTargets(
  targets: Map<string, number>,
  bandFraction: number,
): Order[] {
  if (hello === null || account === null) return [];
  const equity = BigInt(account.equity_quote_units);
  const cash = BigInt(account.cash_quote_units);
  if (equity <= 0n) return [];
  const band = (equity * BigInt(Math.round(bandFraction * 10000))) / 10000n;
  const minNotional = BigInt(hello.fees.min_notional_quote_units);
  const held = heldPositions();
  const orders: Order[] = [];
  const symbols = new Set<string>([...targets.keys(), ...held.keys()]);

  // Sells first: trims and exits. Their proceeds cannot fund buys in the
  // same reply, so buys below are sized against cash alone.
  for (const symbol of [...symbols].sort()) {
    const position = held.get(symbol);
    if (position === undefined) continue;
    const qty = BigInt(position.qty);
    if (qty <= 0n) continue;
    const value = positionValue(symbol, qty);
    const targetValue =
      (equity * BigInt(Math.round((targets.get(symbol) ?? 0) * 10000))) / 10000n;
    if (value <= targetValue + band) continue;
    let sellQty: bigint;
    if (targetValue === 0n || value === 0n) {
      sellQty = qty;
    } else {
      sellQty = (qty * (value - targetValue)) / value;
      if (sellQty <= 0n) sellQty = 1n;
      if (sellQty > qty) sellQty = qty;
    }
    orders.push({
      side: 'sell',
      client_id: nextClientId(),
      symbol,
      qty: sellQty.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
  }

  let cashLeft = (cash * 995n) / 1000n;
  for (const symbol of [...symbols].sort()) {
    const targetWeight = targets.get(symbol) ?? 0;
    if (targetWeight <= 0) continue;
    const position = held.get(symbol);
    const value =
      position === undefined ? 0n : positionValue(symbol, BigInt(position.qty));
    const targetValue =
      (equity * BigInt(Math.round(targetWeight * 10000))) / 10000n;
    if (targetValue <= value + band) continue;
    let spend = targetValue - value;
    if (spend > cashLeft) spend = cashLeft;
    if (spend < minNotional || spend <= band / 2n) continue;
    orders.push({
      side: 'buy',
      client_id: nextClientId(),
      symbol,
      notional_quote_units: spend.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    cashLeft -= spend;
  }

  const cap = hello.caps.max_orders_per_bar;
  const trimmed = orders.slice(0, cap);
  ordersSent += trimmed.length;
  return trimmed;
}

// Positions down past the stop get an immediate full exit, whatever the
// rotation calendar says. Returns true when it sent orders.
function stopLossOrders(): Order[] {
  if (account === null) return [];
  const orders: Order[] = [];
  for (const position of account.positions) {
    const qty = BigInt(position.qty);
    const cost = BigInt(position.cost_quote_units);
    if (qty <= 0n || cost <= 0n) continue;
    const value = positionValue(position.symbol, qty);
    const floor = (cost * BigInt(Math.round((1 - STOP_LOSS) * 10000))) / 10000n;
    if (value < floor) {
      orders.push({
        side: 'sell',
        client_id: nextClientId(),
        symbol: position.symbol,
        qty: qty.toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      incumbents = incumbents.filter((s) => s !== position.symbol);
    }
  }
  ordersSent += orders.length;
  return orders;
}

function decide(batch: Batch): Order[] {
  if (hello === null || account === null) return [];
  const warmup = hello.warmup_bars ?? 0;
  const scoredBar = batch.seq - warmup;
  if (scoredBar < 0) return []; // warm-up: build history, never trade

  const equity = BigInt(account.equity_quote_units);
  if (equity > peakEquity) peakEquity = equity;

  const stops = stopLossOrders();
  if (stops.length > 0) return stops;
  if (scoredBar % REBALANCE_EVERY !== 0) return [];

  const targets = targetWeights();
  if (targets.size === 0) return []; // no usable history yet: stay in cash
  // Drawdown brake: past the brake, aim at half the usual exposure. The
  // brake only scales targets down; the stop-loss above handles exits
  // that cannot wait for the next rotation.
  if (peakEquity > 0n && equity * 10000n < peakEquity * BigInt(Math.round((1 - DRAWDOWN_BRAKE) * 10000))) {
    for (const [symbol, weight] of targets) targets.set(symbol, weight / 2);
  }
  // Late in the window with few orders sent, rebalance on a finer band
  // so the bot keeps participating instead of drifting untouched.
  const band =
    scoredBar >= 40 && ordersSent < 10 ? FINE_BAND_FRACTION : BAND_FRACTION;
  return ordersForTargets(targets, band);
}

// ---- wire loop -------------------------------------------------------------
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });

lines.on('line', (line: string) => {
  const trimmed = line.trim();
  if (trimmed.length === 0) return;
  const message = JSON.parse(trimmed) as { type?: string };
  if (message.type === 'hello') {
    hello = message as unknown as Hello;
    for (const symbol of hello.symbols) {
      symbolInfo.set(symbol.symbol, symbol);
      closes.set(symbol.symbol, []);
    }
    peakEquity = BigInt(hello.capital.quote_units);
    return;
  }
  if (message.type === 'batch') {
    const batch = message as unknown as Batch;
    for (const bar of batch.bars) {
      if (!closes.has(bar.symbol)) closes.set(bar.symbol, []);
      closes.get(bar.symbol)?.push(priceOf(bar));
      latestClose.set(bar.symbol, BigInt(bar.c));
    }
    account = batch.account;
    const orders = decide(batch);
    process.stdout.write(
      `${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`,
    );
    return;
  }
  // 'done' needs no reply; the harness flattens what is left.
});
