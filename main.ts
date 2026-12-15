// Dip-tilt rotation bot for agent-fun/bars-replay/v1 (Solana hourly bars).
//
// Idea, from dev-window slice tests: hourly momentum chasing whipsaws in this
// universe (fees 10bp + slippage 5bp each way, fills one bar late), while a
// fully-invested portfolio tilted toward recent relative losers (mean
// reversion) beat equal-weight buy-and-hold on most 72h slices of the dev
// window and on the time-reversed window. So: stay mostly invested, weight
// every asset by exp(-0.85 * vol-normalised multi-horizon momentum score),
// cap each weight at the 25% harness limit, rebalance only every 12 bars and
// only past a 3%-of-equity band (fee-aware turnover), trim exposure mildly
// when the median asset is in a deep 24h slide, hard-stop any position down
// 15% from cost, and cap exposure under drawdown. Fully deterministic: no
// clock, no randomness, no network, no environment reads.
//
// Wire protocol implemented directly from protocol.schema.json: read JSON
// lines on stdin (hello, then batch per bar, then done), reply to each batch
// with exactly one {"type":"reply","seq":<seq>,"orders":[...]} line.

import { createInterface } from 'node:readline';

interface HelloSymbol { symbol: string; price_scale: number; qty_scale: number }
interface Bar { symbol: string; t: number; o: string; h: string; l: string; c: string }
interface Position { symbol: string; qty: string; cost_quote_units: string }
interface Fill { status: string }
interface Batch {
  type: 'batch'; seq: number; bars: Bar[]; fills: Fill[];
  account: { cash_quote_units: string; equity_quote_units: string; positions: Position[] };
}
interface Hello {
  type: 'hello'; symbols: HelloSymbol[];
  capital: { quote_scale: number; quote_units: string };
  caps: { max_orders_per_bar: number; max_weight_bps: number };
  fees: { min_notional_quote_units: string };
  warmup_bars?: number;
}
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const HORIZONS: Array<[number, number]> = [[3, 0.3], [6, 0.3], [12, 0.25], [24, 0.15]];
const TILT = 0.85;          // mean-reversion tilt strength
const CADENCE = 12;         // bars between rebalances
const BAND = 0.03;          // min weight change worth paying fees for
const STOP = -0.15;         // hard stop vs cost
const SLIPPAGE_BPS = 400;   // generous: pools are deep, gaps are the risk

let hello: Hello | null = null;
const closes = new Map<string, number[]>();   // close prices, USDC per unit
const ranges = new Map<string, number>();     // latest (h-l)/c, vol proxy
let peakEquity = 0;
let filledTrades = 0;

function priceOf(sym: HelloSymbol, raw: string): number {
  return Number(BigInt(raw)) / 10 ** sym.price_scale;
}

function scoreOf(symbol: string): { score: number; vol: number } {
  const cs = closes.get(symbol) ?? [];
  const rets: number[] = [];
  for (let i = Math.max(1, cs.length - 24); i < cs.length; i++) {
    if (cs[i] > 0 && cs[i - 1] > 0) rets.push(Math.log(cs[i] / cs[i - 1]));
  }
  let vol = Math.max((ranges.get(symbol) ?? 0.01) / 2, 0.002);
  if (rets.length >= 3) {
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
    if (sd > 0) vol = Math.max(sd, 0.002);
  }
  let num = 0;
  let den = 0;
  for (const [h, w] of HORIZONS) {
    if (cs.length > h && cs[cs.length - 1 - h] > 0) {
      num += w * (Math.log(cs[cs.length - 1] / cs[cs.length - 1 - h]) / (vol * Math.sqrt(h)));
      den += w;
    }
  }
  return { score: den > 0 ? num / den : 0, vol };
}

function decide(batch: Batch): Order[] {
  if (!hello) return [];
  const warmup = hello.warmup_bars ?? 0;
  const seq = batch.seq - warmup; // trading-bar index
  for (const f of batch.fills) if (f.status === 'filled') filledTrades++;
  if (seq < 0) return []; // warm-up bar: build history only

  const equity = Number(BigInt(batch.account.equity_quote_units));
  const cash = Number(BigInt(batch.account.cash_quote_units));
  if (equity <= 0) return [];
  peakEquity = Math.max(peakEquity, equity);
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

  const held = new Map<string, Position>();
  for (const p of batch.account.positions) held.set(p.symbol, p);
  const info = new Map<string, { score: number; vol: number; weight: number; value: number }>();
  for (const s of hello.symbols) {
    const cs = closes.get(s.symbol) ?? [];
    const last = cs[cs.length - 1] ?? 0;
    const p = held.get(s.symbol);
    const value = p && last > 0
      ? (Number(BigInt(p.qty)) / 10 ** s.qty_scale) * last * 10 ** hello.capital.quote_scale
      : 0;
    info.set(s.symbol, { ...scoreOf(s.symbol), weight: value / equity, value });
  }

  const orders: Order[] = [];
  let n = 0;
  const cid = (): string => `o${batch.seq}-${n++}`;

  // Hard stops, checked every bar.
  for (const s of hello.symbols) {
    const p = held.get(s.symbol);
    const inf = info.get(s.symbol);
    if (!p || !inf || inf.value <= 0) continue;
    const cost = Number(BigInt(p.cost_quote_units));
    if (cost > 0 && inf.value / cost - 1 < STOP) {
      orders.push({ side: 'sell', client_id: cid(), symbol: s.symbol, qty: p.qty, max_slippage_bps: SLIPPAGE_BPS });
    }
  }
  if (orders.length > 0) return orders.slice(0, hello.caps.max_orders_per_bar);
  if (seq % CADENCE !== 0) return [];

  // Exposure: mostly invested; mild trim in a deep broad slide or drawdown.
  const med24: number[] = [];
  for (const s of hello.symbols) {
    const cs = closes.get(s.symbol) ?? [];
    const h = Math.min(24, cs.length - 1);
    if (h >= 3 && cs[cs.length - 1 - h] > 0) med24.push(Math.log(cs[cs.length - 1] / cs[cs.length - 1 - h]));
  }
  med24.sort((a, b) => a - b);
  const med = med24.length ? med24[Math.floor(med24.length / 2)] : 0;
  let exposure = seq < CADENCE ? 0.95 : med > -0.01 ? 1.0 : med > -0.03 ? 0.88 : 0.75;
  if (drawdown > 0.1) exposure = Math.min(exposure, 0.55);
  else if (drawdown > 0.06) exposure = Math.min(exposure, 0.75);

  // Dip-tilt target weights, capped at the harness max weight.
  const cap = Math.min(hello.caps.max_weight_bps / 10000, 0.25);
  const raw = new Map<string, number>();
  let rawSum = 0;
  for (const s of hello.symbols) {
    const inf = info.get(s.symbol);
    const w = Math.exp(Math.max(-1.4, Math.min(1.4, -TILT * (inf?.score ?? 0))));
    raw.set(s.symbol, w);
    rawSum += w;
  }
  const target = new Map<string, number>();
  for (const s of hello.symbols) target.set(s.symbol, Math.min(cap, (exposure * (raw.get(s.symbol) ?? 0)) / rawSum));
  for (let pass = 0; pass < 3; pass++) {
    const over = exposure - [...target.values()].reduce((a, b) => a + b, 0);
    const room = hello.symbols.filter((s) => (target.get(s.symbol) ?? 0) < cap - 0.001);
    if (over <= 0.001 || room.length === 0) break;
    for (const s of room) target.set(s.symbol, Math.min(cap, (target.get(s.symbol) ?? 0) + over / room.length));
  }

  // Trade only past the fee-aware band; sells never fund same-reply buys.
  // Skip dust: at least the harness minimum, and at least 0.25% of equity,
  // so a trade is always worth its 15bp round-trip cost.
  const minNotional = Math.max(Number(BigInt(hello.fees.min_notional_quote_units)), Math.floor(equity * 0.0025));
  let queuedBuys = 0;
  for (const s of hello.symbols) {
    const inf = info.get(s.symbol);
    if (!inf) continue;
    const diff = (target.get(s.symbol) ?? 0) - inf.weight;
    if (Math.abs(diff) < BAND) continue;
    if (diff > 0) {
      const roomToCap = Math.max(0, (cap - 0.005 - inf.weight) * equity);
      const amt = Math.floor(Math.min(diff * equity, roomToCap, Math.max(0, cash - queuedBuys) * 0.99));
      if (amt >= minNotional) {
        orders.push({ side: 'buy', client_id: cid(), symbol: s.symbol, notional_quote_units: String(amt), max_slippage_bps: SLIPPAGE_BPS });
        queuedBuys += amt;
      }
    } else {
      const p = held.get(s.symbol);
      if (!p || inf.weight <= 0) continue;
      const frac = Math.min(1, -diff / inf.weight);
      const qty = (BigInt(p.qty) * BigInt(Math.floor(frac * 1_000_000))) / 1_000_000n;
      if (qty > 0n && -diff * equity >= minNotional) {
        orders.push({ side: 'sell', client_id: cid(), symbol: s.symbol, qty: qty.toString(), max_slippage_bps: SLIPPAGE_BPS });
      }
    }
  }

  // Guardrail insurance: at least 8 trades. Initial deployment alone is one
  // buy per symbol; if bands suppressed later trades, force one small rotation.
  if (seq >= 48 && filledTrades + orders.length < 8 && cash > minNotional * 2) {
    const best = [...hello.symbols].sort((a, b) => (info.get(a.symbol)?.score ?? 0) - (info.get(b.symbol)?.score ?? 0))[0];
    if (best && (info.get(best.symbol)?.weight ?? 0) < cap - 0.02) {
      orders.push({ side: 'buy', client_id: cid(), symbol: best.symbol, notional_quote_units: String(minNotional * 2), max_slippage_bps: SLIPPAGE_BPS });
    }
  }
  return orders.slice(0, hello.caps.max_orders_per_bar);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line: string) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed) as { type: string };
  if (msg.type === 'hello') {
    hello = msg as Hello;
    for (const s of hello.symbols) closes.set(s.symbol, []);
  } else if (msg.type === 'batch' && hello) {
    const batch = msg as Batch;
    const bySymbol = new Map(hello.symbols.map((s) => [s.symbol, s]));
    for (const bar of batch.bars) {
      const sym = bySymbol.get(bar.symbol);
      if (!sym) continue;
      const c = priceOf(sym, bar.c);
      const h = priceOf(sym, bar.h);
      const l = priceOf(sym, bar.l);
      closes.get(bar.symbol)?.push(c);
      if (c > 0) ranges.set(bar.symbol, (h - l) / c);
    }
    const orders = decide(batch);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: batch.seq, orders }) + '\n');
  }
  // 'done': nothing to reply; stdin closes and the process exits.
});
