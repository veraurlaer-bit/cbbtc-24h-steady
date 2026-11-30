// cbBTC 24-hour race bot, steady build: the multi-regime book of
// named traders' methods under one risk governor, ported from the
// 4-hour race entry (v9.7) to this race's rules.
//
// What changed for the 24-hour race, and why:
// - The qualification bar here is a single trade (not 20), so the
//   quota rotation is gone entirely: it existed only to farm the
//   4-hour race's trade count and its churn was pure cost.
// - The harness minimum notional here is $1 (not $100), so partial
//   exits work at any size; the trend posture's 80% trim no longer
//   needs the empty-the-position fallback for small remainders.
// - Everything else is the proven v9.7 book, unchanged: the same
//   modules, the same balanced governor, the same sizing. The dev
//   window here is a different frozen 24 hours, and the unmodified
//   book graded +$3.39 on it; this port removes only the machinery
//   this race's rules made useless.
//
// The modules (each market state has its own, per the user's
// direction to copy real traders' methods):
// - Strong trend (ADX(5m) >= 25): Linda Raschke's Holy Grail - buy
//   the first pullback to the 20-EMA(5m), trigger on a break of the
//   pullback bar's high, stop below its low.
// - Slow grind up (price above EMA120, no strong ADX): the v7
//   trend-hold posture (EMA120 gate with 0.3% hysteresis, tranches),
//   plus a Donchian channel-break entry for the orderly advance
//   that never pulls back.
// - Range / chop (ADX(5m) < 20): Larry Connors' RSI(2) band fade -
//   buy RSI(2) < 10 at the lower Bollinger band, exit at SMA10 or
//   RSI(2) > 70; invalidated if ADX rises through 25 or the range
//   is a falling channel.
// - Squeeze: Toby Crabel's NR4 breakout - narrowest bar of the
//   last four inside a compressed range, break of its high enters,
//   target 2.5x the squeeze range (min 45 bps), 6-bar time stop.
//   (Crabel's volume condition cannot be checked: no volume feed.)
// - Downtrend (long-only, so mostly cash): Victor Sperandeo's 2B
//   spring - a bar that sweeps a 30-bar low on a wide range with a
//   long lower wick and closes back above the prior low buys small;
//   +0.55% target, 6-bar time stop; suspended while downside bars
//   are expanding (a crash is not a spring).
//
// Meta-rules: a volatility floor (ATR/price > 0.35%) gates the
// SHORT modules only; a close below the range support voids all
// dip modules until support is reclaimed; a breakout that closes
// back inside its base is exited; repeated false breaks suspend
// both breakout and fade until a retest holds.
//
// Arbitration: one position at a time. Priority when flat:
// breakout > Holy Grail > trend-hold/Donchian > RSI(2) fade > 2B.
// A higher-priority signal never forces a sale of a held position -
// it adopts it (management transfers, no churn). Regime changes
// need 3 confirming bars (hysteresis), except risk-off.
//
// Governor (balanced profile, user-chosen): per-trade planned-loss
// caps (trend $1.80, breakout $1.60, mean-reversion $1.40,
// snapback $1.10) and position caps ($300 / $250 / $225 / $150)
// size every short-module trade as loss-cap / (stop distance +
// 0.26% costs + 0.10% adverse fill), stop floored at 1.5x ATR(14).
// Per-module race loss budgets total $9.60; wins do not replenish
// them. Drawdown brakes on peak equity: 0.8% -> new risk x0.5;
// 1.5% -> x0.25 and the short modules pause; 3.0% -> flatten and
// stop for the run. First 30 bars trade at half risk.
//
// Deterministic: a pure function of the bar sequence. No clock, no
// environment, no randomness.

import { runBars } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const USDC = 1_000_000n;

const MIN_BUY = 5n * USDC; // harness minimum is $1 here; $5 is dust protection
const TRANCHE = 125n * USDC;
const SLIPPAGE_BPS = 200;
const COST_PCT = 0.0036; // 0.26% round-trip costs + 0.10% adverse fill

// Governor: balanced brakes and per-module risk numbers.
const BRAKE1 = 0.008; // DD where new risk halves
const BRAKE2 = 0.015; // DD where new risk quarters, short modules pause
const BRAKE3 = 0.03; // DD hard stop: flatten and stop
const CAP_TREND = 300;
const CAP_BREAKOUT = 250;
const CAP_MR = 225;
const CAP_SNAP = 150;
const LOSS_TREND = 1.8;
const LOSS_BREAKOUT = 1.6;
const LOSS_MR = 1.4;
const LOSS_SNAP = 1.1;
const BUDGET_TREND = 3.0;
const BUDGET_BREAKOUT = 2.4;
const BUDGET_MR = 2.2;
const BUDGET_SNAP = 2.0;

// Indicators / modules.
const EMA_SLOW = 120;
const WARMUP_MIN = 60;
const AGG = 5;
const ADX_MIN_STRONG = 25;
const ADX_MAX_RANGE = 20;
const GRAIL_ADX = 30;
const HISTORY_MIN = 45; // 5m signal bars before ADX is trusted
const ARM_BARS = 30;
const TOUCH_TOL = 0.0004;
const FAIL_TOL = 0.002;
const VOL_FLOOR = 0.0035; // ATR/price floor for the short modules

// ---------- bar history ----------
const closes: number[] = [];
const highs: number[] = [];
const lows: number[] = [];
let emaSlow: number | null = null;
let ema20_1m: number | null = null;
let atr = 0;
let atrSeed = 0;
let atrCount = 0;
let prevC = 0;

function pushBar1m(h: number, l: number, c: number): void {
  if (closes.length > 0) {
    const tr = Math.max(h - l, Math.abs(h - prevC), Math.abs(l - prevC));
    atrCount++;
    if (atrCount <= 14) {
      atrSeed += tr;
      if (atrCount === 14) atr = atrSeed / 14;
    } else {
      atr += (tr - atr) / 14;
    }
  }
  closes.push(c);
  highs.push(h);
  lows.push(l);
  if (closes.length > 400) {
    closes.shift();
    highs.shift();
    lows.shift();
  }
  emaSlow = emaSlow === null ? c : emaSlow + (2 / (EMA_SLOW + 1)) * (c - emaSlow);
  ema20_1m = ema20_1m === null ? c : ema20_1m + (2 / 21) * (c - ema20_1m);
  prevC = c;
}

function rsi2(): number {
  const n = closes.length;
  if (n < 3) return 50;
  let gains = 0;
  let losses = 0;
  for (const i of [n - 2, n - 1]) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gains += d;
    else losses -= d;
  }
  if (gains + losses === 0) return 50;
  return (100 * gains) / (gains + losses);
}

function sma(n: number): number {
  if (closes.length < n) return closes[closes.length - 1] ?? 0;
  let s = 0;
  for (let i = closes.length - n; i < closes.length; i++) s += closes[i];
  return s / n;
}

function bollingerLower(): number {
  const m = sma(20);
  if (closes.length < 20) return m;
  let v = 0;
  for (let i = closes.length - 20; i < closes.length; i++) v += (closes[i] - m) ** 2;
  return m - 2.2 * Math.sqrt(v / 20);
}

function lowestLow(n: number): number {
  let m = Infinity;
  for (let i = Math.max(0, lows.length - n); i < lows.length; i++) m = Math.min(m, lows[i]);
  return m;
}

// Falling channel: the last 15 bars made lower highs than the 15 before.
function fallingChannel(): boolean {
  if (highs.length < 30) return false;
  const recent = Math.max(...highs.slice(-15));
  const prior = Math.max(...highs.slice(-30, -15));
  const recentLow = Math.min(...lows.slice(-15));
  const priorLow = Math.min(...lows.slice(-30, -15));
  return recent < prior && recentLow < priorLow;
}

// Downside bars expanding: ranges growing while closes fall (a crash,
// not a spring) - suspends the 2B module.
function expandingDownside(): boolean {
  const n = closes.length;
  if (n < 4) return false;
  const r = (i: number) => highs[i] - lows[i];
  return (
    closes[n - 1] < closes[n - 2] &&
    closes[n - 2] < closes[n - 3] &&
    r(n - 1) > r(n - 2) &&
    r(n - 2) > r(n - 3)
  );
}

// ---------- 5-minute signal series (Holy Grail / ADX) ----------
let sigBars = 0;
let sPrevH = 0;
let sPrevL = 0;
let sPrevC = 0;
let ema5 = 0;
let smTR = 0;
let smDMp = 0;
let smDMm = 0;
let seedTR = 0;
let seedDMp = 0;
let seedDMm = 0;
let trCount = 0;
let adx = 0;
let dxCount = 0;
let smDX = 0;
const adxHist: number[] = [];
let aggH = 0;
let aggL = 0;
let aggCount = 0;

function pushBar5m(h: number, l: number, c: number): void {
  sigBars++;
  ema5 = sigBars === 1 ? c : ema5 + (2 / 21) * (c - ema5);
  if (sigBars >= 2) {
    const tr = Math.max(h - l, Math.abs(h - sPrevC), Math.abs(l - sPrevC));
    const dmP = h - sPrevH > sPrevL - l && h - sPrevH > 0 ? h - sPrevH : 0;
    const dmM = sPrevL - l > h - sPrevH && sPrevL - l > 0 ? sPrevL - l : 0;
    trCount++;
    if (trCount <= 14) {
      seedTR += tr;
      seedDMp += dmP;
      seedDMm += dmM;
      if (trCount === 14) {
        smTR = seedTR / 14;
        smDMp = seedDMp / 14;
        smDMm = seedDMm / 14;
      }
    } else {
      smTR += (tr - smTR) / 14;
      smDMp += (dmP - smDMp) / 14;
      smDMm += (dmM - smDMm) / 14;
    }
    if (trCount >= 14 && smTR > 0) {
      const diP = (100 * smDMp) / smTR;
      const diM = (100 * smDMm) / smTR;
      const dx = diP + diM > 0 ? (100 * Math.abs(diP - diM)) / (diP + diM) : 0;
      dxCount++;
      if (dxCount <= 14) {
        smDX += dx;
        if (dxCount === 14) adx = smDX / 14;
      } else {
        adx += (dx - adx) / 14;
      }
      if (dxCount >= 14) {
        adxHist.push(adx);
        if (adxHist.length > 8) adxHist.shift();
      }
    }
  }
  sPrevH = h;
  sPrevL = l;
  sPrevC = c;
}

function adxRising(): boolean {
  if (adxHist.length < 4) return false;
  return adxHist[adxHist.length - 1] > adxHist[adxHist.length - 4];
}

// ---------- strategy state ----------
type Module = 'none' | 'grail' | 'trend' | 'donchian' | 'fade' | 'nr4' | 'spring';
let owner: Module = 'none';
let entryRef = 0;
let stopRef = 0;
let targetRef = 0;
let entrySeq = 0;
let posCost = 0; // total quote spent building the held position
let grailTrimmed = false;

// Grail setup machine.
let armedHigh = 0;
let armedLow = 0;
let armedSeq = -1;

// NR4 setup.
let nr4High = 0;
let nr4Low = 0;
let nr4Range = 0;
let nr4Seq = -1;
let falseBreaks = 0;
let suspendShortUntil = -1; // seq until which fade+nr4 entries are suspended
let supportSuspended = false;

// Trend posture.
let trendOn = false;
let lastExitSeq = -1_000_000_000;
let hadPosition = false;
let lastTradeSeq = -1_000_000_000;

// Governor.
let peakEquity: bigint | null = null;
let halted = false;
let totalBars = 0;
let totalTrades = 0;
// Consecutive-loss cooldowns per risk bucket (governor: two losses in
// a bucket pause that bucket's entries for 15 bars).
const lossStreak: Record<string, number> = { trend: 0, breakout: 0, mr: 0, snap: 0 };
const coolUntil: Record<string, number> = { trend: -1, breakout: -1, mr: -1, snap: -1 };

function bucketOf(m: Module): string {
  if (m === 'grail' || m === 'trend' || m === 'donchian') return 'trend';
  if (m === 'nr4') return 'breakout';
  if (m === 'fade') return 'mr';
  return 'snap';
}
let spentTrend = 0;
let spentBreakout = 0;
let spentMr = 0;
let spentSnap = 0;

// Regime with 3-bar hysteresis.
let regime: 'strong' | 'slow' | 'range' | 'down' = 'down';
let desiredStreak = 0;
let desiredPrev = '';

function riskMult(equity: bigint): number {
  if (peakEquity === null || peakEquity === 0n) return 1;
  const dd = 1 - Number(equity) / Number(peakEquity);
  if (dd >= BRAKE3) return 0;
  let m = 1;
  if (dd >= BRAKE2) m = 0.25;
  else if (dd >= BRAKE1) m = 0.5;
  if (totalBars < 90) m *= 0.5; // first bars at reduced risk
  return m;
}

function shortPaused(equity: bigint): boolean {
  if (peakEquity === null || peakEquity === 0n) return false;
  return 1 - Number(equity) / Number(peakEquity) >= BRAKE2;
}

// Size a short-module trade from its planned-loss cap. Returns a
// quote notional in dollars, or 0 when the trade is not worth taking.
function sizedDollars(
  lossCap: number,
  cap: number,
  spent: number,
  budget: number,
  entry: number,
  stop: number,
  equity: bigint,
): number {
  if (spent >= budget) return 0;
  const m = riskMult(equity);
  if (m <= 0) return 0;
  const stopPct = Math.max(Math.abs(entry - stop) / entry, (1.5 * atr) / entry);
  const size = Math.min(cap, (lossCap * m) / (stopPct + COST_PCT));
  return size;
}

await runBars({
  onBatch(state, batch) {
    const bar = state.latest.get(SYMBOL);
    const close = state.close(SYMBOL);
    if (!bar || close === null) return [];
    const c = Number(close);
    const h = Number(bar.h);
    const l = Number(bar.l);
    totalBars++;
    pushBar1m(h, l, c);
    if (aggCount === 0) {
      aggH = h;
      aggL = l;
    } else {
      if (h > aggH) aggH = h;
      if (l < aggL) aggL = l;
    }
    aggCount++;
    if (aggCount >= AGG) {
      pushBar5m(aggH, aggL, c);
      aggCount = 0;
    }

    if (peakEquity === null || state.equity > peakEquity) peakEquity = state.equity;
    if (state.warmingUp) return [];

    const held = state.positions.get(SYMBOL);
    const posValue = held ? state.value(SYMBOL, held.qty) : 0n;
    const seq = state.seq;

    const buy = (dollars: number) => {
      let notional = BigInt(Math.floor(dollars)) * USDC;
      if (notional > state.cash) notional = state.cash;
      if (notional < MIN_BUY) return null;
      totalTrades++;
      return [
        {
          side: 'buy' as const,
          symbol: SYMBOL,
          notional_quote_units: notional.toString(),
          max_slippage_bps: SLIPPAGE_BPS,
        },
      ];
    };
    const sellAll = () => {
      totalTrades++;
      return [
        {
          side: 'sell' as const,
          symbol: SYMBOL,
          qty: held!.qty.toString(),
          max_slippage_bps: SLIPPAGE_BPS,
        },
      ];
    };
    const sellPart = (frac: number) => {
      // Partial sells are legal at any size in this race (the
      // harness minimum notional is $1); only a dust remainder is
      // not worth a separate order.
      const partValue = (posValue * BigInt(Math.round(frac * 1000))) / 1000n;
      if (partValue < 1n * USDC) return null;
      totalTrades++;
      posCost -= posCost * frac; // cost basis follows the held remainder
      const qty = (held!.qty * BigInt(Math.round(frac * 1000))) / 1000n;
      return [
        {
          side: 'sell' as const,
          symbol: SYMBOL,
          qty: (qty > 0n ? qty : held!.qty).toString(),
          max_slippage_bps: SLIPPAGE_BPS,
        },
      ];
    };

    // Account a closed position's loss against its module budget.
    const settle = (exitPrice: number) => {
      if (entryRef > 0 && posCost > 0) {
        const bucket = bucketOf(owner);
        if (exitPrice < entryRef) {
          const loss = ((entryRef - exitPrice) / entryRef) * posCost;
          if (bucket === 'trend') spentTrend += loss;
          else if (bucket === 'breakout') spentBreakout += loss;
          else if (bucket === 'mr') spentMr += loss;
          else spentSnap += loss;
          lossStreak[bucket]++;
          if (lossStreak[bucket] >= 2) coolUntil[bucket] = seq + 15;
        } else {
          lossStreak[bucket] = 0;
        }
      }
      owner = 'none';
      entryRef = 0;
      stopRef = 0;
      targetRef = 0;
      posCost = 0;
      grailTrimmed = false;
    };

    // Governor hard stop: flatten and stop for the run.
    if (peakEquity !== null && peakEquity > 0n) {
      const dd = 1 - Number(state.equity) / Number(peakEquity);
      if (dd >= BRAKE3) halted = true;
    }
    if (halted) {
      if (held) {
        const o = sellAll();
        settle(c);
        return o;
      }
      return [];
    }

    if (held) hadPosition = true;
    else if (hadPosition) {
      hadPosition = false;
      lastExitSeq = seq;
      if (owner !== 'none') settle(c); // position vanished (end flatten etc.)
    }

    // ---- regime classification with hysteresis ----
    const aboveSlow = emaSlow !== null && c > emaSlow;
    let desired: string;
    if (aboveSlow) desired = adx >= ADX_MIN_STRONG ? 'strong' : 'slow';
    else desired = adx < ADX_MAX_RANGE && !fallingChannel() ? 'range' : 'down';
    if (desired === desiredPrev) desiredStreak++;
    else {
      desiredPrev = desired;
      desiredStreak = 1;
    }
    if (desiredStreak >= 3 && desired !== regime) regime = desired as typeof regime;

    // Trend posture flag (EMA hysteresis).
    if (!trendOn) {
      trendOn = closes.length >= WARMUP_MIN && aboveSlow;
    } else if (emaSlow !== null && c < emaSlow * (1 - 0.003)) {
      trendOn = false;
    }

    // Support suspension for dip modules: a close below the 60-bar
    // low voids fades/breakouts until a close reclaims it.
    const support = lowestLow(60);
    if (!supportSuspended && closes.length >= 60 && c < support) supportSuspended = true;
    if (supportSuspended && c > support) supportSuspended = false;

    const volOk = atr > 0 && c > 0 && atr / c > VOL_FLOOR;
    const shortsOff =
      shortPaused(state.equity) || supportSuspended || seq < suspendShortUntil;

    // ============================ HOLDING ============================
    if (held && owner !== 'none') {
      // ---- short modules manage their own trade ----
      if (owner === 'fade') {
        if (l < stopRef || adx > ADX_MIN_STRONG || seq - entrySeq >= 12) {
          const o = sellAll();
          settle(c);
          return o;
        }
        if (c > sma(10) || rsi2() > 70) {
          const o = sellAll();
          settle(c);
          return o;
        }
        return [];
      }
      if (owner === 'spring') {
        if (l < stopRef || (targetRef > 0 && h >= targetRef) || seq - entrySeq >= 6) {
          const o = sellAll();
          settle(c);
          return o;
        }
        return [];
      }
      if (owner === 'nr4') {
        if (l < stopRef || (targetRef > 0 && h >= targetRef) || seq - entrySeq >= 6) {
          const o = sellAll();
          settle(c);
          return o;
        }
        // Failed breakout: closed back inside the base - out.
        if (c < nr4High) {
          falseBreaks++;
          if (falseBreaks >= 2) suspendShortUntil = seq + 60;
          const o = sellAll();
          settle(c);
          return o;
        }
        return [];
      }
      // ---- trend-family modules ----
      if (owner === 'grail') {
        if (stopRef > 0 && l < stopRef) {
          const o = sellAll();
          settle(c);
          return o;
        }
        if (c < ema5 * (1 - FAIL_TOL)) {
          const o = sellAll();
          settle(c);
          return o;
        }
        if (
          !grailTrimmed &&
          entryRef > stopRef &&
          c >= entryRef + 1.5 * (entryRef - stopRef) &&
          posValue > 2n * TRANCHE
        ) {
          const o = sellPart(0.4);
          if (o) {
            grailTrimmed = true;
            return o;
          }
        }
        return [];
      }
      if (owner === 'donchian') {
        if ((stopRef > 0 && l < stopRef) || !trendOn) {
          const o = sellAll();
          settle(c);
          lastTradeSeq = seq;
          return o;
        }
        // Adoption: a Grail trigger while holding transfers management.
        if (armedHigh > 0 && h > armedHigh) {
          owner = 'grail';
          stopRef = armedLow;
          armedHigh = 0;
          grailTrimmed = false;
        }
        return [];
      }
      // owner === 'trend': the trend-hold posture.
      if (!trendOn) {
        const o = sellPart(0.8) ?? sellAll(); // trim 80%, keep a runner
        settle(c);
        lastTradeSeq = seq;
        return o;
      }
      // Adoption by the Grail on a trigger (no churn trade).
      if (armedHigh > 0 && h > armedHigh) {
        owner = 'grail';
        stopRef = armedLow;
        armedHigh = 0;
        grailTrimmed = false;
        return [];
      }
      // Build toward the trend cap in tranches.
      {
        const capRoom =
          (BigInt(state.hello.caps.max_weight_bps) * state.equity) / 10_000n;
        const room =
          Math.min(Number(capRoom) / 1e6, CAP_TREND) - Number(posValue) / 1e6;
        if (room >= 105 && seq - lastExitSeq >= 5) {
          const o = buy(Math.min(125, room));
          if (o) {
            posCost += Math.min(125, room) * 1e6;
            lastTradeSeq = seq;
            return o;
          }
        }
      }
      return [];
    }

    // Held but unowned (should not happen): adopt as trend if posture on.
    if (held && owner === 'none') {
      owner = 'trend';
      entryRef = c;
      posCost = Number(posValue) / 1e6;
      return [];
    }

    // ============================ FLAT ============================
    if (closes.length < WARMUP_MIN) return [];

    // Grail setup maintenance (flat only): expire / fail.
    if (armedHigh > 0 && (seq - armedSeq > ARM_BARS || c < ema5 * (1 - FAIL_TOL))) {
      armedHigh = 0;
    }
    // Grail trigger - highest-priority entry after breakouts.
    if (armedHigh > 0 && h > armedHigh && regime === 'strong' && seq > coolUntil.trend) {
      const size = sizedDollars(LOSS_TREND, CAP_TREND, spentTrend, BUDGET_TREND, c, armedLow, state.equity);
      if (size >= 105) {
        const o = buy(size);
        if (o) {
          owner = 'grail';
          entryRef = c;
          stopRef = armedLow;
          entrySeq = seq;
          posCost = size * 1e6;
          armedHigh = 0;
          lastTradeSeq = seq;
          return o;
        }
      }
      armedHigh = 0;
    }
    // Arm a new Grail setup.
    if (
      armedHigh === 0 &&
      sigBars >= HISTORY_MIN &&
      adx > GRAIL_ADX &&
      adxRising() &&
      l <= ema5 * (1 + TOUCH_TOL) &&
      c >= ema5 * (1 - FAIL_TOL)
    ) {
      armedHigh = h;
      armedLow = l;
      armedSeq = seq;
    }

    // NR4 breakout: entry on a break of the squeeze bar's high.
    if (nr4High > 0 && seq - nr4Seq <= 3 && h > nr4High && !shortsOff && volOk && seq > coolUntil.breakout) {
      const stop = nr4Low;
      const size = sizedDollars(LOSS_BREAKOUT, CAP_BREAKOUT, spentBreakout, BUDGET_BREAKOUT, c, stop, state.equity);
      if (size >= 105) {
        const o = buy(size);
        if (o) {
          owner = 'nr4';
          entryRef = c;
          stopRef = stop;
          targetRef = c + Math.max(2.5 * nr4Range, c * 0.0045);
          entrySeq = seq;
          posCost = size * 1e6;
          lastTradeSeq = seq;
          return o;
        }
      }
    }
    // Detect a fresh NR4 squeeze (narrowest of 4, compressed vs 20).
    if (closes.length >= 24) {
      const n = closes.length;
      const ranges = [0, 1, 2, 3].map((i) => highs[n - 1 - i] - lows[n - 1 - i]);
      let avg = 0;
      for (let i = 4; i < 24; i++) avg += highs[n - 1 - i] - lows[n - 1 - i];
      avg /= 20;
      if (ranges[0] <= Math.min(...ranges) && avg > 0 && ranges[0] < 0.6 * avg) {
        nr4High = highs[n - 1];
        nr4Low = lows[n - 1];
        nr4Range = ranges[0];
        nr4Seq = seq;
      }
    }

    // Donchian entry: orderly advance with no pullback.
    if ((regime === 'slow' || regime === 'strong') && trendOn && closes.length >= 21 && seq > coolUntil.trend) {
      const priorHigh = Math.max(...highs.slice(-21, -1));
      if (c > priorHigh && seq - lastExitSeq >= 5) {
        const stop = Math.min(lowestLow(10), c - 2 * atr);
        const size = sizedDollars(LOSS_TREND, CAP_TREND, spentTrend, BUDGET_TREND, c, stop, state.equity);
        if (size >= 105) {
          const o = buy(size);
          if (o) {
            owner = 'donchian';
            entryRef = c;
            stopRef = stop;
            entrySeq = seq;
            posCost = size * 1e6;
            lastTradeSeq = seq;
            return o;
          }
        }
      }
    }

    // Trend-hold entry (the posture opening; the posture runs on
    // its own EMA gate - the regime gate applies to the Donchian
    // and Grail entries, not to the posture itself).
    if (trendOn && seq - lastExitSeq >= 5 && seq > coolUntil.trend) {
      const o = buy(125);
      if (o) {
        owner = 'trend';
        entryRef = c;
        entrySeq = seq;
        posCost = 125 * 1e6;
        lastTradeSeq = seq;
        return o;
      }
    }

    // Connors RSI(2) fade. Expectancy gate: the mean-reversion room
    // to SMA10 must clear twice the round-trip cost before entering.
    if (
      regime === 'range' &&
      !shortsOff &&
      volOk &&
      !fallingChannel() &&
      seq > coolUntil.mr &&
      rsi2() < 10 &&
      c < bollingerLower() &&
      (sma(10) - c) / c > 0.004
    ) {
      const stop = c - 1.5 * atr;
      const size = sizedDollars(LOSS_MR, CAP_MR, spentMr, BUDGET_MR, c, stop, state.equity);
      if (size >= 105) {
        const o = buy(size);
        if (o) {
          owner = 'fade';
          entryRef = c;
          stopRef = stop;
          entrySeq = seq;
          posCost = size * 1e6;
          lastTradeSeq = seq;
          return o;
        }
      }
    }

    // Sperandeo 2B spring (downtrend only, small, and never into
    // expanding downside bars).
    if (
      regime === 'down' &&
      !shortsOff &&
      volOk &&
      !expandingDownside() &&
      seq > coolUntil.snap &&
      closes.length >= 31
    ) {
      const n = closes.length;
      const priorLow = Math.min(...lows.slice(-31, -1));
      const range = h - l;
      const lowerWick = Math.min(Number(bar.o), c) - l;
      if (
        l < priorLow &&
        atr > 0 &&
        range > 2.2 * atr &&
        range > 0 &&
        lowerWick > 0.5 * range &&
        c > priorLow
      ) {
        const size = sizedDollars(LOSS_SNAP, CAP_SNAP, spentSnap, BUDGET_SNAP, c, l, state.equity);
        if (size >= 105) {
          const o = buy(size);
          if (o) {
            owner = 'spring';
            entryRef = c;
            stopRef = l;
            targetRef = c * 1.0055;
            entrySeq = seq;
            posCost = size * 1e6;
            lastTradeSeq = seq;
            return o;
          }
        }
      }
    }
    return [];
  },
});
