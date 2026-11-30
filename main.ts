// cbBTC bot for the 24-hour live race on make.fun.
//
// Design: five named traders' methods, one per market regime,
// sharing a single position and a single risk governor. The book
// is a port of the 4-hour race entry to this race's rule sheet:
// the entry bar here is one filled trade (not twenty), so the
// trade-count rotation the 4-hour rules forced on us is deleted
// outright, and the $1 minimum notional lets partial exits run
// at any size instead of only when they empty the position.
//
// Who trades, and when:
// - Linda Raschke's Holy Grail, in a confirmed strong trend: the
//   first pullback that touches the 20-period EMA of the 5-minute
//   series arms a trigger; a break of that bar's high buys, with
//   the stop under its low.
// - A plain trend-hold posture for the slow grind upward: while
//   price holds above the 120-period EMA (with a 0.3% exit band),
//   build toward a $300 cap in $125 tranches and keep holding.
// - A Donchian break for the advance that never pulls back: a
//   close through the prior 20-bar high while the posture is on.
// - Larry Connors' RSI(2) fade in a sideways market: buy an
//   RSI(2) under 10 stretched below the lower Bollinger band,
//   but only when the run back to the 10-period mean is worth
//   more than twice the round-trip cost, and never inside a
//   falling channel.
// - Toby Crabel's NR4 break: the narrowest bar of four inside a
//   compressed range, bought on a break of its high, aimed at
//   two and a half times the squeeze range.
// - Victor Sperandeo's 2B spring in a downtrend: a wide bar that
//   sweeps the 30-bar low on a long lower wick and closes back
//   above it buys small, into a quick +0.55% target; suspended
//   while downside ranges are expanding, because a crash is not
//   a spring.
//
// Cross-cutting rules: the short-horizon modules (fade, NR4,
// spring) trade only when volatility clears a floor of 0.35%
// ATR-to-price; a close under the 60-bar low suspends every dip
// module until the level is reclaimed; a breakout that closes
// back inside its base is abandoned at once, and two such false
// breaks suspend the breakout and the fade for 60 bars. When
// several entries compete, the order is NR4, Grail, Donchian or
// posture, fade, spring. A held position is never sold just
// because a better signal appeared elsewhere: the new module
// adopts it and manages it from there.
//
// The governor: every short-horizon trade is sized from a
// planned-loss cap (trend family $1.80, breakout $1.60,
// mean-reversion $1.40, snapback $1.10) divided by its stop
// distance plus 0.36% for costs and adverse fills, the stop
// floored at one and a half times ATR; position caps are $300,
// $250, $225 and $150. Realised losses are charged against
// per-family budgets ($3.00 / $2.40 / $2.20 / $2.00) that profits
// do not refill. Two losses in a row in one family cool that
// family off for 15 bars. Drawdown from peak equity brakes new
// risk: at 0.8% it halves, at 1.5% it quarters and the short
// modules pause, at 3.0% the book flattens and stops for the
// run. The first 90 bars trade at half risk.
//
// The bot is a pure function of the bars it is fed: no clock,
// no environment, no randomness, so two runs on the same data
// place the same orders.

import { runBars } from './vendor/makefun-bars.ts';

const SYM = 'CBBTC';
const MICRO = 1_000_000n;
const SLIP_BPS = 200;
const ROUND_TRIP = 0.0036; // fees + slippage + adverse fill allowance
const FLOOR_BUY = 5n * MICRO; // the harness floor is $1; $5 keeps dust out
const STEP = 125; // trend tranche, dollars

const GOV = {
  brakeSoft: 0.008,
  brakeHard: 0.015,
  brakeStop: 0.03,
  capTrend: 300,
  capBreak: 250,
  capFade: 225,
  capSnap: 150,
  lossTrend: 1.8,
  lossBreak: 1.6,
  lossFade: 1.4,
  lossSnap: 1.1,
  budgetTrend: 3.0,
  budgetBreak: 2.4,
  budgetFade: 2.2,
  budgetSnap: 2.0,
};

const P = {
  slowLen: 120, // EMA that defines the trend posture
  warm: 60, // bars before any entry is considered
  agg: 5, // 1-minute bars per signal bar
  adxStrong: 25,
  adxRange: 20,
  adxGrail: 30,
  sigWarm: 45, // signal bars before ADX is believed
  armLife: 30, // bars a Grail trigger stays live
  touch: 0.0004,
  failBand: 0.002,
  volFloor: 0.0035,
  exitBand: 0.003, // posture exit band below the slow EMA
};

// ---------------- recorded bars and indicators ----------------
const px: number[] = []; // closes, oldest first
const hi: number[] = [];
const lo: number[] = [];
let slowEma: number | null = null;
let atrNow = 0;
let atrAcc = 0;
let atrN = 0;
let lastClose = 0;

function recordBar(h: number, l: number, c: number): void {
  if (px.length > 0) {
    const range = Math.max(h - l, Math.abs(h - lastClose), Math.abs(l - lastClose));
    atrN += 1;
    if (atrN <= 14) {
      atrAcc += range;
      if (atrN === 14) atrNow = atrAcc / 14;
    } else {
      atrNow += (range - atrNow) / 14;
    }
  }
  px.push(c);
  hi.push(h);
  lo.push(l);
  if (px.length > 400) {
    px.shift();
    hi.shift();
    lo.shift();
  }
  slowEma = slowEma === null ? c : slowEma + (2 / (P.slowLen + 1)) * (c - slowEma);
  lastClose = c;
}

// Two-period RSI over the last two close-to-close changes.
function rsiFast(): number {
  const n = px.length;
  if (n < 3) return 50;
  let up = 0;
  let down = 0;
  for (const i of [n - 2, n - 1]) {
    const d = px[i] - px[i - 1];
    if (d > 0) up += d;
    else down -= d;
  }
  return up + down === 0 ? 50 : (100 * up) / (up + down);
}

function meanOf(n: number): number {
  if (px.length < n) return px[px.length - 1] ?? 0;
  let total = 0;
  for (let i = px.length - n; i < px.length; i++) total += px[i];
  return total / n;
}

// Lower Bollinger band: 20-period mean minus 2.2 standard deviations.
function bandLow(): number {
  const m = meanOf(20);
  if (px.length < 20) return m;
  let sq = 0;
  for (let i = px.length - 20; i < px.length; i++) sq += (px[i] - m) ** 2;
  return m - 2.2 * Math.sqrt(sq / 20);
}

function minLow(n: number): number {
  let m = Infinity;
  for (let i = Math.max(0, lo.length - n); i < lo.length; i++) if (lo[i] < m) m = lo[i];
  return m;
}

// A falling channel: both the highs and the lows of the last 15
// bars sit below those of the 15 before them.
function fallingChannel(): boolean {
  if (hi.length < 30) return false;
  const newHigh = Math.max(...hi.slice(-15));
  const oldHigh = Math.max(...hi.slice(-30, -15));
  const newLow = Math.min(...lo.slice(-15));
  const oldLow = Math.min(...lo.slice(-30, -15));
  return newHigh < oldHigh && newLow < oldLow;
}

// Three straight falling closes on widening ranges: a crash in
// progress, during which the spring module stands aside.
function downsideExpanding(): boolean {
  const n = px.length;
  if (n < 4) return false;
  const span = (i: number) => hi[i] - lo[i];
  return (
    px[n - 1] < px[n - 2] &&
    px[n - 2] < px[n - 3] &&
    span(n - 1) > span(n - 2) &&
    span(n - 2) > span(n - 3)
  );
}

// ---------------- the 5-minute signal series ----------------
// Wilder-smoothed ADX and a 20-period EMA over aggregated bars.
// The Grail reads both; nothing else does.
const sig = {
  bars: 0,
  ema: 0,
  adx: 0,
  prevH: 0,
  prevL: 0,
  prevC: 0,
  smTr: 0,
  smUp: 0,
  smDn: 0,
  seedTr: 0,
  seedUp: 0,
  seedDn: 0,
  trN: 0,
  dxAcc: 0,
  dxN: 0,
  trail: [] as number[],
  partH: 0,
  partL: 0,
  partN: 0,

  feed(h: number, l: number, c: number): void {
    if (this.partN === 0) {
      this.partH = h;
      this.partL = l;
    } else {
      if (h > this.partH) this.partH = h;
      if (l < this.partL) this.partL = l;
    }
    this.partN += 1;
    if (this.partN < P.agg) return;
    this.partN = 0;
    this.push(this.partH, this.partL, c);
  },

  push(h: number, l: number, c: number): void {
    this.bars += 1;
    this.ema = this.bars === 1 ? c : this.ema + (2 / 21) * (c - this.ema);
    if (this.bars >= 2) {
      const tr = Math.max(h - l, Math.abs(h - this.prevC), Math.abs(l - this.prevC));
      const upMove = h - this.prevH;
      const dnMove = this.prevL - l;
      const dmUp = upMove > dnMove && upMove > 0 ? upMove : 0;
      const dmDn = dnMove > upMove && dnMove > 0 ? dnMove : 0;
      this.trN += 1;
      if (this.trN <= 14) {
        this.seedTr += tr;
        this.seedUp += dmUp;
        this.seedDn += dmDn;
        if (this.trN === 14) {
          this.smTr = this.seedTr / 14;
          this.smUp = this.seedUp / 14;
          this.smDn = this.seedDn / 14;
        }
      } else {
        this.smTr += (tr - this.smTr) / 14;
        this.smUp += (dmUp - this.smUp) / 14;
        this.smDn += (dmDn - this.smDn) / 14;
      }
      if (this.trN >= 14 && this.smTr > 0) {
        const diUp = (100 * this.smUp) / this.smTr;
        const diDn = (100 * this.smDn) / this.smTr;
        const dx =
          diUp + diDn > 0 ? (100 * Math.abs(diUp - diDn)) / (diUp + diDn) : 0;
        this.dxN += 1;
        if (this.dxN <= 14) {
          this.dxAcc += dx;
          if (this.dxN === 14) this.adx = this.dxAcc / 14;
        } else {
          this.adx += (dx - this.adx) / 14;
        }
        if (this.dxN >= 14) {
          this.trail.push(this.adx);
          if (this.trail.length > 8) this.trail.shift();
        }
      }
    }
    this.prevH = h;
    this.prevL = l;
    this.prevC = c;
  },

  rising(): boolean {
    const t = this.trail;
    return t.length >= 4 && t[t.length - 1] > t[t.length - 4];
  },
};

// ---------------- book state ----------------
type Owner = 'none' | 'grail' | 'posture' | 'donchian' | 'fade' | 'nr4' | 'spring';
let owner: Owner = 'none';
let inPrice = 0; // reference close at entry
let stopAt = 0;
let aimAt = 0; // target price for the modules that carry one
let inSeq = 0;
let basis = 0; // dollars spent building the position
let trimmed = false; // the Grail's one partial profit-take is spent

// Grail trigger waiting to fire.
let trigHigh = 0;
let trigLow = 0;
let trigSeq = -1;

// NR4 squeeze waiting for its break.
let sqHigh = 0;
let sqLow = 0;
let sqSpan = 0;
let sqSeq = -1;
let falseAlarms = 0;
let shortsOffUntil = -1;
let supportLost = false;

let postureOn = false;
let exitedSeq = -1_000_000_000;
let wasHolding = false;
let tradedSeq = -1_000_000_000;

// Governor ledgers.
let peakEq: bigint | null = null;
let stopped = false;
let barsSeen = 0;
let ordersPlaced = 0;
const FAMILIES = ['trend', 'break', 'fade', 'snap'] as const;
type Family = (typeof FAMILIES)[number];
const famSpent: Record<Family, number> = { trend: 0, break: 0, fade: 0, snap: 0 };
const famStreak: Record<Family, number> = { trend: 0, break: 0, fade: 0, snap: 0 };
const famCool: Record<Family, number> = { trend: -1, break: -1, fade: -1, snap: -1 };

function familyOf(o: Owner): Family {
  if (o === 'nr4') return 'break';
  if (o === 'fade') return 'fade';
  if (o === 'spring') return 'snap';
  return 'trend';
}

// Market regime, switched only after three agreeing bars so a
// single noisy bar cannot flip the book's posture.
let regime: 'strong' | 'slow' | 'range' | 'down' = 'down';
let wantPrev = '';
let wantStreak = 0;

function riskScale(equity: bigint): number {
  if (peakEq === null || peakEq === 0n) return 1;
  const dd = 1 - Number(equity) / Number(peakEq);
  if (dd >= GOV.brakeStop) return 0;
  let m = 1;
  if (dd >= GOV.brakeHard) m = 0.25;
  else if (dd >= GOV.brakeSoft) m = 0.5;
  if (barsSeen < 90) m *= 0.5;
  return m;
}

function shortsPaused(equity: bigint): boolean {
  if (peakEq === null || peakEq === 0n) return false;
  return 1 - Number(equity) / Number(peakEq) >= GOV.brakeHard;
}

// Planned-loss sizing for the short-horizon modules: the loss
// cap divided by the stop distance (floored at 1.5x ATR) plus
// the round-trip cost allowance, capped, and refused outright
// once the family's loss budget is spent.
function sizeFor(
  fam: Family,
  lossCap: number,
  cap: number,
  budget: number,
  entry: number,
  stop: number,
  equity: bigint,
): number {
  if (famSpent[fam] >= budget) return 0;
  const m = riskScale(equity);
  if (m <= 0) return 0;
  const stopPct = Math.max(Math.abs(entry - stop) / entry, (1.5 * atrNow) / entry);
  return Math.min(cap, (lossCap * m) / (stopPct + ROUND_TRIP));
}

// ---------------- the bar handler ----------------
await runBars({
  onBatch(state, batch) {
    const bar = state.latest.get(SYM);
    const closeNow = state.close(SYM);
    if (!bar || closeNow === null) return [];
    const c = Number(closeNow);
    const h = Number(bar.h);
    const l = Number(bar.l);
    barsSeen += 1;
    recordBar(h, l, c);
    sig.feed(h, l, c);

    if (peakEq === null || state.equity > peakEq) peakEq = state.equity;
    if (state.warmingUp) return [];

    const held = state.positions.get(SYM);
    const heldValue = held ? state.value(SYM, held.qty) : 0n;
    const seq = state.seq;

    const buy = (dollars: number) => {
      let notional = BigInt(Math.floor(dollars)) * MICRO;
      if (notional > state.cash) notional = state.cash;
      if (notional < FLOOR_BUY) return null;
      ordersPlaced += 1;
      return [
        {
          side: 'buy' as const,
          symbol: SYM,
          notional_quote_units: notional.toString(),
          max_slippage_bps: SLIP_BPS,
        },
      ];
    };
    const sellEverything = () => {
      ordersPlaced += 1;
      return [
        {
          side: 'sell' as const,
          symbol: SYM,
          qty: held!.qty.toString(),
          max_slippage_bps: SLIP_BPS,
        },
      ];
    };
    const sellFraction = (frac: number) => {
      const part = (heldValue * BigInt(Math.round(frac * 1000))) / 1000n;
      if (part < MICRO) return null; // under the $1 harness floor
      ordersPlaced += 1;
      basis -= basis * frac; // the remainder keeps its share of the cost
      const qty = (held!.qty * BigInt(Math.round(frac * 1000))) / 1000n;
      return [
        {
          side: 'sell' as const,
          symbol: SYM,
          qty: (qty > 0n ? qty : held!.qty).toString(),
          max_slippage_bps: SLIP_BPS,
        },
      ];
    };

    // Close the books on a finished position: charge a losing
    // exit to its family's budget and start its cooldown after
    // two losses in a row; a winning exit clears the streak.
    const settle = (exitPrice: number) => {
      if (inPrice > 0 && basis > 0) {
        const fam = familyOf(owner);
        if (exitPrice < inPrice) {
          famSpent[fam] += ((inPrice - exitPrice) / inPrice) * basis;
          famStreak[fam] += 1;
          if (famStreak[fam] >= 2) famCool[fam] = seq + 15;
        } else {
          famStreak[fam] = 0;
        }
      }
      owner = 'none';
      inPrice = 0;
      stopAt = 0;
      aimAt = 0;
      basis = 0;
      trimmed = false;
    };

    // The governor's hard brake outranks every module.
    if (peakEq !== null && peakEq > 0n) {
      if (1 - Number(state.equity) / Number(peakEq) >= GOV.brakeStop) stopped = true;
    }
    if (stopped) {
      if (held) {
        const order = sellEverything();
        settle(c);
        return order;
      }
      return [];
    }

    if (held) wasHolding = true;
    else if (wasHolding) {
      wasHolding = false;
      exitedSeq = seq;
      if (owner !== 'none') settle(c); // the harness flattened us at the end
    }

    // Regime, with the three-bar confirmation.
    const aboveSlow = slowEma !== null && c > slowEma;
    let want: string;
    if (aboveSlow) want = sig.adx >= P.adxStrong ? 'strong' : 'slow';
    else want = sig.adx < P.adxRange && !fallingChannel() ? 'range' : 'down';
    if (want === wantPrev) wantStreak += 1;
    else {
      wantPrev = want;
      wantStreak = 1;
    }
    if (wantStreak >= 3 && want !== regime) regime = want as typeof regime;

    // The posture's own gate, with its exit band.
    if (!postureOn) {
      postureOn = px.length >= P.warm && aboveSlow;
    } else if (slowEma !== null && c < slowEma * (1 - P.exitBand)) {
      postureOn = false;
    }

    // Losing the 60-bar low suspends the dip modules until a
    // close takes the level back.
    const floor60 = minLow(60);
    if (!supportLost && px.length >= 60 && c < floor60) supportLost = true;
    if (supportLost && c > floor60) supportLost = false;

    const volClears = atrNow > 0 && c > 0 && atrNow / c > P.volFloor;
    const shortsOff = shortsPaused(state.equity) || supportLost || seq < shortsOffUntil;

    // ==================== holding a position ====================
    if (held && owner !== 'none') {
      if (owner === 'fade') {
        // Out on the stop, on the trend waking up, on time, or
        // when the snap-back to the mean has happened.
        if (l < stopAt || sig.adx > P.adxStrong || seq - inSeq >= 12) {
          const order = sellEverything();
          settle(c);
          return order;
        }
        if (c > meanOf(10) || rsiFast() > 70) {
          const order = sellEverything();
          settle(c);
          return order;
        }
        return [];
      }
      if (owner === 'spring') {
        if (l < stopAt || (aimAt > 0 && h >= aimAt) || seq - inSeq >= 6) {
          const order = sellEverything();
          settle(c);
          return order;
        }
        return [];
      }
      if (owner === 'nr4') {
        if (l < stopAt || (aimAt > 0 && h >= aimAt) || seq - inSeq >= 6) {
          const order = sellEverything();
          settle(c);
          return order;
        }
        if (c < sqHigh) {
          // Closed back inside the base: a false break.
          falseAlarms += 1;
          if (falseAlarms >= 2) shortsOffUntil = seq + 60;
          const order = sellEverything();
          settle(c);
          return order;
        }
        return [];
      }
      if (owner === 'grail') {
        if (stopAt > 0 && l < stopAt) {
          const order = sellEverything();
          settle(c);
          return order;
        }
        if (c < sig.ema * (1 - P.failBand)) {
          const order = sellEverything();
          settle(c);
          return order;
        }
        // One partial profit-take at one and a half times the
        // initial risk, when the position is big enough to split.
        if (
          !trimmed &&
          inPrice > stopAt &&
          c >= inPrice + 1.5 * (inPrice - stopAt) &&
          heldValue > 2n * BigInt(STEP) * MICRO
        ) {
          const order = sellFraction(0.4);
          if (order) {
            trimmed = true;
            return order;
          }
        }
        return [];
      }
      if (owner === 'donchian') {
        if ((stopAt > 0 && l < stopAt) || !postureOn) {
          const order = sellEverything();
          settle(c);
          tradedSeq = seq;
          return order;
        }
        if (trigHigh > 0 && h > trigHigh) {
          // A Grail trigger adopts the position where it stands.
          owner = 'grail';
          stopAt = trigLow;
          trigHigh = 0;
          trimmed = false;
        }
        return [];
      }
      // owner === 'posture'
      if (!postureOn) {
        const order = sellFraction(0.8) ?? sellEverything();
        settle(c);
        tradedSeq = seq;
        return order;
      }
      if (trigHigh > 0 && h > trigHigh) {
        owner = 'grail';
        stopAt = trigLow;
        trigHigh = 0;
        trimmed = false;
        return [];
      }
      // Build toward the cap a tranche at a time.
      const weightRoom =
        (BigInt(state.hello.caps.max_weight_bps) * state.equity) / 10_000n;
      const room =
        Math.min(Number(weightRoom) / 1e6, GOV.capTrend) - Number(heldValue) / 1e6;
      if (room >= 105 && seq - exitedSeq >= 5) {
        const order = buy(Math.min(STEP, room));
        if (order) {
          basis += Math.min(STEP, room) * 1e6;
          tradedSeq = seq;
          return order;
        }
      }
      return [];
    }

    // A position we do not recognise (should not happen): adopt
    // it into the posture and manage it from here.
    if (held && owner === 'none') {
      owner = 'posture';
      inPrice = c;
      basis = Number(heldValue) / 1e6;
      return [];
    }

    // ==================== flat: entries ====================
    if (px.length < P.warm) return [];

    // A waiting Grail trigger dies of old age or of its premise
    // failing (price back under the signal EMA's fail band).
    if (trigHigh > 0 && (seq - trigSeq > P.armLife || c < sig.ema * (1 - P.failBand))) {
      trigHigh = 0;
    }
    if (trigHigh > 0 && h > trigHigh && regime === 'strong' && seq > famCool.trend) {
      const size = sizeFor('trend', GOV.lossTrend, GOV.capTrend, GOV.budgetTrend, c, trigLow, state.equity);
      if (size >= 105) {
        const order = buy(size);
        if (order) {
          owner = 'grail';
          inPrice = c;
          stopAt = trigLow;
          inSeq = seq;
          basis = size * 1e6;
          trigHigh = 0;
          tradedSeq = seq;
          return order;
        }
      }
      trigHigh = 0;
    }
    // Arm the next Grail trigger: strong, rising ADX and a bar
    // that touched the signal EMA and held it.
    if (
      trigHigh === 0 &&
      sig.bars >= P.sigWarm &&
      sig.adx > P.adxGrail &&
      sig.rising() &&
      l <= sig.ema * (1 + P.touch) &&
      c >= sig.ema * (1 - P.failBand)
    ) {
      trigHigh = h;
      trigLow = l;
      trigSeq = seq;
    }

    // The NR4 break, live for three bars after the squeeze bar.
    if (
      sqHigh > 0 &&
      seq - sqSeq <= 3 &&
      h > sqHigh &&
      !shortsOff &&
      volClears &&
      seq > famCool.break
    ) {
      const size = sizeFor('break', GOV.lossBreak, GOV.capBreak, GOV.budgetBreak, c, sqLow, state.equity);
      if (size >= 105) {
        const order = buy(size);
        if (order) {
          owner = 'nr4';
          inPrice = c;
          stopAt = sqLow;
          aimAt = c + Math.max(2.5 * sqSpan, c * 0.0045);
          inSeq = seq;
          basis = size * 1e6;
          tradedSeq = seq;
          return order;
        }
      }
    }
    // Spot a fresh squeeze: the narrowest of the last four bars,
    // under 60% of the twenty-bar average range.
    if (px.length >= 24) {
      const n = px.length;
      const spans = [0, 1, 2, 3].map((i) => hi[n - 1 - i] - lo[n - 1 - i]);
      let avgSpan = 0;
      for (let i = 4; i < 24; i++) avgSpan += hi[n - 1 - i] - lo[n - 1 - i];
      avgSpan /= 20;
      if (spans[0] <= Math.min(...spans) && avgSpan > 0 && spans[0] < 0.6 * avgSpan) {
        sqHigh = hi[n - 1];
        sqLow = lo[n - 1];
        sqSpan = spans[0];
        sqSeq = seq;
      }
    }

    // The Donchian advance: a close through the prior twenty
    // bars' high while the posture regime holds.
    if (
      (regime === 'slow' || regime === 'strong') &&
      postureOn &&
      px.length >= 21 &&
      seq > famCool.trend
    ) {
      const priorHigh = Math.max(...hi.slice(-21, -1));
      if (c > priorHigh && seq - exitedSeq >= 5) {
        const stop = Math.min(minLow(10), c - 2 * atrNow);
        const size = sizeFor('trend', GOV.lossTrend, GOV.capTrend, GOV.budgetTrend, c, stop, state.equity);
        if (size >= 105) {
          const order = buy(size);
          if (order) {
            owner = 'donchian';
            inPrice = c;
            stopAt = stop;
            inSeq = seq;
            basis = size * 1e6;
            tradedSeq = seq;
            return order;
          }
        }
      }
    }

    // Open the posture itself with its first tranche. (The
    // posture answers to its own EMA gate; the regime gate above
    // binds the Donchian and the Grail, not the posture.)
    if (postureOn && seq - exitedSeq >= 5 && seq > famCool.trend) {
      const order = buy(STEP);
      if (order) {
        owner = 'posture';
        inPrice = c;
        inSeq = seq;
        basis = STEP * 1e6;
        tradedSeq = seq;
        return order;
      }
    }

    // The Connors fade, with its expectancy gate: the room back
    // to the ten-period mean must exceed twice the round trip.
    if (
      regime === 'range' &&
      !shortsOff &&
      volClears &&
      !fallingChannel() &&
      seq > famCool.fade &&
      rsiFast() < 10 &&
      c < bandLow() &&
      (meanOf(10) - c) / c > 0.004
    ) {
      const stop = c - 1.5 * atrNow;
      const size = sizeFor('fade', GOV.lossFade, GOV.capFade, GOV.budgetFade, c, stop, state.equity);
      if (size >= 105) {
        const order = buy(size);
        if (order) {
          owner = 'fade';
          inPrice = c;
          stopAt = stop;
          inSeq = seq;
          basis = size * 1e6;
          tradedSeq = seq;
          return order;
        }
      }
    }

    // The Sperandeo spring: this bar swept the prior thirty
    // bars' low on a wide range and a long lower wick, and
    // closed back above that low.
    if (
      regime === 'down' &&
      !shortsOff &&
      volClears &&
      !downsideExpanding() &&
      seq > famCool.snap &&
      px.length >= 31
    ) {
      const priorLow = Math.min(...lo.slice(-31, -1));
      const span = h - l;
      const wick = Math.min(Number(bar.o), c) - l;
      if (
        l < priorLow &&
        atrNow > 0 &&
        span > 2.2 * atrNow &&
        span > 0 &&
        wick > 0.5 * span &&
        c > priorLow
      ) {
        const size = sizeFor('snap', GOV.lossSnap, GOV.capSnap, GOV.budgetSnap, c, l, state.equity);
        if (size >= 105) {
          const order = buy(size);
          if (order) {
            owner = 'spring';
            inPrice = c;
            stopAt = l;
            aimAt = c * 1.0055;
            inSeq = seq;
            basis = size * 1e6;
            tradedSeq = seq;
            return order;
          }
        }
      }
    }
    return [];
  },
});
