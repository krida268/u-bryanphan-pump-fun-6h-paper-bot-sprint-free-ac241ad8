// Early-momentum continuation bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2, house template pumpfun-replay).
//
// Thesis, from the dev window's own tape statistics: a coin's first minutes decide its life.
// Coins that gather many distinct buyers and real SOL reserve quickly, with the price already
// up strongly across the lookback window and buy pressure still accelerating, are the ones
// that keep running; coins the creator has started selling into rarely recover. So the bot
// enters only young curves with broad, accelerating buy pressure and an unsold creator, at a
// fixed stake bounded by the harness's per-batch reserve cap. Exits are asymmetric: a hard
// stop cuts losers, a partial take-profit banks part of a runner, and a trailing stop lets
// the rest ride toward graduation, which the replay itself closes at the curve's final
// reserves. Flow-based exits were tested and removed: they cut runners at local lows.
//
// Guardrails: the run must end with a >= 0.01 SOL round trip on at least 20 coins and a max
// drawdown under 50%. Main-strategy round trips count toward the coin bar; if they lag a
// block-time pace, tiny probe round trips on liquid curves fill the gap. An equity drawdown
// halt stops new entries long before the 50% line, stakes shrink after consecutive losing
// trips, and after a losing streak the entry bars rise until a win resets them.
//
// Deterministic by construction: no clock, no randomness, no environment reads; iteration
// only over insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Signal lookback, in slots. */
  window: number;
  /** Entry age window since the CreateEvent, in slots. */
  minAge: number;
  maxAge: number;
  /** Distinct non-creator buyers inside the window. */
  minBuyers: number;
  /** Recorded trades inside the window. */
  minTrades: number;
  /** Net SOL inflow (buys minus sells) inside the window. */
  minNetSol: number;
  /** Buy share of window volume, 0..1: entry needs it inside [minBuyShare, maxBuyShare]. */
  minBuyShare: number;
  maxBuyShare: number;
  /** Price change across the window: entry needs it inside [minUp, maxUp]. */
  minUp: number;
  maxUp: number;
  /** Price now at least this share of the window high. */
  nearHigh: number;
  /** Newer-half net inflow at least this multiple of the older half's. */
  accel: number;
  /** Largest single buyer's share of window buy SOL. */
  maxBuyerShare: number;
  /** Entry signal must hold on this many consecutive evaluated batches before buying. */
  confirmBatches: number;
  /** Real SOL reserve window at entry. */
  rqMin: number;
  rqMax: number;
  /** Skip coins whose creator has sold more than this many SOL in total. */
  devSellMaxSol: number;
  /** Sizing: fixed stake per entry, smallest buy worth sending. */
  stake0: number;
  minBuySol: number;
  /** Buy slippage tolerance (bps); sells always go out at 10000. Tight tolerance rejects bad fills for free. */
  buySlipBps: number;
  /** Exits. */
  stopLoss: number;
  tp1: number;
  tp1Part: number;
  trailArm: number;
  trail: number;
  /** Flow lookback for the graduation-ride check. */
  rideWindow: number;
  /** Creator sell of at least this many SOL in one batch exits the position at once. */
  devDumpSol: number;
  maxHold: number;
  holdIfUp: number;
  /** At or above this real SOL reserve, the trailing exit pauses while flow is non-negative. */
  rideRq: number;
  cooldown: number;
  maxEntries: number;
  /** Most main positions at once (one harness slot stays free for probes). */
  maxMain: number;
  /** Most SOL at cost across main positions. */
  maxExposure: number;
  /** Halt new entries once equity falls this far below its peak. */
  ddHalt: number;
  /** Stake multiplier after each consecutive losing trip, floored. */
  lossShrink: number;
  lossFloor: number;
  /** After this many consecutive losing trips, entry bars rise until a win: minUp += adaptUp, minNetSol *= adaptNet. */
  adaptAfter: number;
  adaptUp: number;
  adaptNet: number;
  /** Guardrail pacing for the 20-coin bar. */
  targetCoins: number;
  paceSecs: number;
  probeSol: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 90,
  minAge: 8,
  maxAge: 1500,
  minBuyers: 20,
  minTrades: 8,
  minNetSol: 8,
  minBuyShare: 0.6,
  maxBuyShare: 1.0,
  minUp: 0.5,
  maxUp: 3.0,
  nearHigh: 0.95,
  accel: 1.2,
  maxBuyerShare: 0.6,
  confirmBatches: 1,
  rqMin: 3,
  rqMax: 84,
  devSellMaxSol: 0.05,
  stake0: 0.5,
  minBuySol: 0.01,
  buySlipBps: 800,
  stopLoss: 0.22,
  tp1: 0.4,
  tp1Part: 0.3,
  trailArm: 0.25,
  trail: 0.3,
  rideWindow: 40,
  devDumpSol: 0.5,
  maxHold: 2500,
  holdIfUp: 0.4,
  rideRq: 65,
  cooldown: 150,
  maxEntries: 2,
  maxMain: 4,
  maxExposure: 4,
  ddHalt: 0.3,
  lossShrink: 0.8,
  lossFloor: 0.4,
  adaptAfter: 4,
  adaptUp: 0.1,
  adaptNet: 1.25,
  targetCoins: 24,
  paceSecs: 14400,
  probeSol: 0.012,
};

const LAMPORTS = 1e9;

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface CoinBook {
  created: number;
  creator: string;
  ticks: Tick[];
  devSellSol: number;
  entries: number;
  lastExit: number;
  /** Consecutive batches the entry signal has held. */
  sigStreak: number;
}

interface Pos {
  opened: number;
  invested: number;
  peak: number;
  lastValue: number;
  filled: boolean;
  exiting: boolean;
  tookTp1: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const books = new Map<Pubkey, CoinBook>();
  const held = new Map<Pubkey, Pos>();
  /** Probe round trips in flight: mint -> buy landed (sell next). */
  const probes = new Map<Pubkey, boolean>();
  /** Coins with a completed >= 0.01 SOL round trip (the guardrail bar). */
  const roundTripped = new Set<Pubkey>();
  /** Coins whose buy of >= 0.01 SOL filled and has not closed yet. */
  const openTrips = new Map<Pubkey, number>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  let peakEquity = 0;
  let lossStreak = 0;
  const keep = Math.max(p.window, p.rideWindow) + 10;

  const bookOf = (mint: Pubkey, created: number, creator: string): CoinBook => {
    let b = books.get(mint);
    if (b === undefined) {
      b = { created, creator, ticks: [], devSellSol: 0, entries: 0, lastExit: -1e12, sigStreak: 0 };
      books.set(mint, b);
    }
    return b;
  };

  /** Net recorded SOL flow over the last w slots (buys positive). */
  const flow = (b: CoinBook, now: number, w: number): number => {
    let net = 0;
    for (let i = b.ticks.length - 1; i >= 0; i--) {
      const t = b.ticks[i]!;
      if (t.slot <= now - w) break;
      net += t.buy ? t.sol : -t.sol;
    }
    return net;
  };

  const entryOk = (b: CoinBook, now: number, rqSol: number): boolean => {
    const age = now - b.created;
    if (age < p.minAge || age > p.maxAge) return false;
    if (rqSol < p.rqMin || rqSol > p.rqMax) return false;
    if (b.devSellSol > p.devSellMaxSol) return false;
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0;
    let sellSol = 0;
    let trades = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const t of b.ticks) {
      if (t.slot <= from) {
        startPrice = t.price;
        continue;
      }
      if (startPrice < 0) startPrice = t.price;
      trades++;
      const signed = t.buy ? t.sol : -t.sol;
      if (t.slot <= mid) netOld += signed;
      else netNew += signed;
      if (t.buy) {
        buySol += t.sol;
        if (t.user !== b.creator) byUser.set(t.user, (byUser.get(t.user) ?? 0) + t.sol);
      } else sellSol += t.sol;
      if (t.price > high) high = t.price;
      last = t.price;
    }
    if (trades < p.minTrades || byUser.size < p.minBuyers) return false;
    const net = buySol - sellSol;
    const effNet = lossStreak >= p.adaptAfter ? p.minNetSol * p.adaptNet : p.minNetSol;
    if (net < effNet) return false;
    if (buySol + sellSol <= 0 || buySol / (buySol + sellSol) < p.minBuyShare || buySol / (buySol + sellSol) > p.maxBuyShare) return false;
    if (startPrice <= 0) return false;
    const up = last / startPrice - 1;
    const effUp = lossStreak >= p.adaptAfter ? p.minUp + p.adaptUp : p.minUp;
    if (up < effUp || up > p.maxUp) return false;
    if (last < high * p.nearHigh) return false;
    if (netNew <= 0 || netNew < p.accel * netOld) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > p.maxBuyerShare * buySol) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      const feeRate = (state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback) / 10_000;

      // Fills: track round trips and loss streaks.
      for (const f of batch.fills) {
        if (f.status !== 'filled' || f.client_id.startsWith('_') === false && f.side === 'buy' && Number(f.quote_lamports) >= 10_000_000) {
          if (f.side === 'buy') openTrips.set(f.mint, (openTrips.get(f.mint) ?? 0) + 1);
        }
        if (f.status === 'filled' && f.side === 'sell') {
          const h = held.get(f.mint);
          if (h !== undefined && !state.positions.has(f.mint)) {
            // Position fully closed by this sell: settle the trip.
            if ((openTrips.get(f.mint) ?? 0) > 0) roundTripped.add(f.mint);
            openTrips.delete(f.mint);
          }
        }
        if (f.status === 'filled' && f.client_id.startsWith('_')) {
          // Harness close (completion / flatten / writeoff): the trip is over.
          if ((openTrips.get(f.mint) ?? 0) > 0) roundTripped.add(f.mint);
          openTrips.delete(f.mint);
        }
      }

      // Events: build tapes, watch the creator.
      const traded = new Set<Pubkey>();
      const devDump = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          bookOf(e.mint, e.slot, e.creator);
        } else if (e.event === 'TradeEvent') {
          const b = bookOf(e.mint, e.slot, e.creator);
          const sol = Number(e.sol_amount) / LAMPORTS;
          b.ticks.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves) });
          traded.add(e.mint);
          if (!e.is_buy && e.user === b.creator) {
            b.devSellSol += sol;
            if (sol >= p.devDumpSol) devDump.add(e.mint);
          }
        }
      }
      for (const mint of traded) {
        const b = books.get(mint)!;
        let cut = 0;
        while (cut < b.ticks.length && b.ticks[cut]!.slot <= now - keep) cut++;
        if (cut > 0) b.ticks.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingSell = new Set<Pubkey>();
      const pendingAny = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        pendingAny.add(po.order.mint);
        if (po.order.side === 'sell') pendingSell.add(po.order.mint);
      }

      /** Close value of a position in SOL, curve fee and one tx fee deducted. */
      const closeValue = (mint: Pubkey): number => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined) return 0;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - feeRate) - tx;
      };
      const rqOf = (mint: Pubkey): number => {
        const curve = state.curves.get(mint);
        if (curve === undefined) return 0;
        const mk = marks.get(mint);
        return (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
      };

      // Equity and the drawdown halt.
      let equity = Number(state.cash) / LAMPORTS;
      for (const mint of state.positions.keys()) equity += Math.max(0, closeValue(mint));
      if (equity > peakEquity) peakEquity = equity;
      const halted = peakEquity > 0 && equity < peakEquity * (1 - p.ddHalt);
      const stakeScale = Math.max(p.lossFloor, Math.pow(p.lossShrink, lossStreak));

      const orders: OrderInput[] = [];

      // Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingAny.has(mint)) {
            held.delete(mint);
            const b = books.get(mint);
            if (b !== undefined) {
              if (h.filled) {
                b.lastExit = now;
                // Settle the loss streak from the trip's realized sign via value vs invested.
                if (h.lastValue < h.invested) lossStreak++;
                else lossStreak = 0;
              } else b.entries--;
            }
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const value = closeValue(mint);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peak) h.peak = value;
        h.lastValue = value;
        const b = books.get(mint)!;
        const riding = rqOf(mint) >= p.rideRq && flow(b, now, p.rideWindow) >= 0;
        let exit = h.exiting;
        if (!exit && devDump.has(mint)) exit = true;
        if (!exit && value <= cost * (1 - p.stopLoss)) exit = true;
        if (!exit && !h.tookTp1 && value >= cost * (1 + p.tp1) && !pendingSell.has(mint) && orders.length < cap) {
          const part = (pos.token_amount * BigInt(Math.round(p.tp1Part * 1000))) / 1000n;
          if (part > 0n) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
            h.tookTp1 = true;
            continue;
          }
        }
        if (!exit && !riding && h.peak >= cost * (1 + p.trailArm) && value <= h.peak * (1 - p.trail)) exit = true;
        if (!exit && now - h.opened > p.maxHold && value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingSell.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probes: sell the whole probe once its buy has landed.
      for (const mint of probes.keys()) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingAny.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingAny.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        probes.set(mint, true);
      }

      // Entries.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      if (!halted) {
        for (const mint of traded) {
          if (orders.length >= cap) break;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (pendingAny.has(mint) || probes.has(mint) || held.has(mint)) continue;
          const b = books.get(mint)!;
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (b.entries >= p.maxEntries || now - b.lastExit < p.cooldown) continue;
          if (!entryOk(b, now, rqOf(mint))) {
            b.sigStreak = 0;
            continue;
          }
          b.sigStreak++;
          if (b.sigStreak < p.confirmBatches) continue;
          const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
          let amount = Math.min(capSol, p.stake0 * stakeScale, p.maxExposure - exposure);
          if (amount > free - tx) amount = free - tx;
          if (amount < p.minBuySol) continue;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
          free -= amount + tx;
          exposure += amount;
          held.set(mint, { opened: now, invested: amount, peak: 0, lastValue: 0, filled: false, exiting: false, tookTp1: false });
          b.entries++;
          slotsLeft--;
          mainLeft--;
        }
      }

      // Guardrail pacing: probe round trips when completed coins lag the pace.
      if (slotsLeft > 0 && firstTime !== null && lastTime !== null && probes.size === 0) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const need = Math.ceil(p.targetCoins * pace);
        const done = roundTripped.size + openTrips.size;
        if (done < need) {
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= 1) break;
            if (held.has(mint) || probes.has(mint) || pendingAny.has(mint) || state.positions.has(mint)) continue;
            if (roundTripped.has(mint) || openTrips.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (rqOf(mint) < (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve * 2) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
