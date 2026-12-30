(function (root) {
  "use strict";
  const mean = a => a.reduce((s, x) => s + x, 0) / a.length;
  const std = (a, ddof = 0) => {
    if (a.length - ddof <= 0) return 0;
    const m = mean(a);
    return Math.sqrt(a.reduce((s, x) => s + (x - m) * (x - m), 0) / (a.length - ddof));
  };
  const clip = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
  function percentile(sorted, p) {
    if (!sorted.length) return NaN;
    const idx = clip(p, 0, 1) * (sorted.length - 1);
    const lo = Math.floor(idx), hi = Math.ceil(idx);
    if (lo === hi) return sorted[lo];
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
  }
  function dow(ds) { return new Date(ds + "T00:00:00Z").getUTCDay(); }
  function yearOf(ds) { return +ds.slice(0, 4); }
  function monthOf(ds) { return ds.slice(0, 7); }

  function computeIndicators(prices, smaWindow, rsiWindow, volWindow) {
    const n = prices.length;
    const sma = new Array(n).fill(null), rsi = new Array(n).fill(null), vol = new Array(n).fill(null);
    const gains = new Array(n).fill(null), losses = new Array(n).fill(null);   // RSI running averages, reused by provisional()
    let run = 0;
    for (let i = 0; i < n; i++) {
      run += prices[i];
      if (i >= smaWindow) run -= prices[i - smaWindow];
      if (i >= smaWindow - 1) sma[i] = run / smaWindow;
    }
    let avgGain = 0, avgLoss = 0;
    for (let i = 1; i < n; i++) {
      const ch = prices[i] - prices[i - 1], g = Math.max(ch, 0), l = Math.max(-ch, 0);
      if (i <= rsiWindow) {
        avgGain += g; avgLoss += l;
        if (i === rsiWindow) { avgGain /= rsiWindow; avgLoss /= rsiWindow; rsi[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss); }
      } else {
        avgGain = (avgGain * (rsiWindow - 1) + g) / rsiWindow;
        avgLoss = (avgLoss * (rsiWindow - 1) + l) / rsiWindow;
        rsi[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
      }
      if (i >= rsiWindow) { gains[i] = avgGain; losses[i] = avgLoss; }
    }
    const ret = new Array(n).fill(0);
    for (let i = 1; i < n; i++) ret[i] = prices[i] / prices[i - 1] - 1;
    for (let i = volWindow; i < n; i++) vol[i] = std(ret.slice(i - volWindow + 1, i + 1)) * Math.sqrt(252) * 100;
    return { sma, rsi, vol, gains, losses };
  }

  function computeADX(high, low, close, period) {
    const n = (high && high.length) || 0;
    const adx = new Array(n).fill(null);
    if (!(high && low && close) || n < 2 * period + 1) return adx;
    const tr = new Array(n).fill(0), pDM = new Array(n).fill(0), mDM = new Array(n).fill(0);
    for (let i = 1; i < n; i++) {
      const up = high[i] - high[i - 1], dn = low[i - 1] - low[i];
      pDM[i] = (up > dn && up > 0) ? up : 0;
      mDM[i] = (dn > up && dn > 0) ? dn : 0;
      tr[i] = Math.max(high[i] - low[i], Math.abs(high[i] - close[i - 1]), Math.abs(low[i] - close[i - 1]));
    }
    let atr = 0, pd = 0, md = 0;
    for (let i = 1; i <= period; i++) { atr += tr[i]; pd += pDM[i]; md += mDM[i]; }
    const dx = new Array(n).fill(null);
    const setDX = i => {
      const pDI = atr === 0 ? 0 : 100 * pd / atr, mDI = atr === 0 ? 0 : 100 * md / atr, s = pDI + mDI;
      dx[i] = s === 0 ? 0 : 100 * Math.abs(pDI - mDI) / s;
    };
    setDX(period);
    for (let i = period + 1; i < n; i++) {
      atr = atr - atr / period + tr[i]; pd = pd - pd / period + pDM[i]; md = md - md / period + mDM[i];
      setDX(i);
    }
    let s = 0; for (let i = period; i < 2 * period; i++) s += dx[i];
    adx[2 * period - 1] = s / period;
    for (let i = 2 * period; i < n; i++) adx[i] = (adx[i - 1] * (period - 1) + dx[i]) / period;
    return adx;
  }

  function computeER(prices, period) {
    const n = prices.length, er = new Array(n).fill(null);
    for (let i = period; i < n; i++) {
      const change = Math.abs(prices[i] - prices[i - period]);
      let v = 0; for (let k = i - period + 1; k <= i; k++) v += Math.abs(prices[k] - prices[k - 1]);
      er[i] = v === 0 ? 0 : change / v;
    }
    return er;
  }

  function lookupSqqqFrac(h, table) {
    const t = table.slice().sort((a, b) => a.h - b.h);
    if (h <= t[0].h) return t[0].f;
    if (h >= t[t.length - 1].h) return t[t.length - 1].f;
    for (let i = 1; i < t.length; i++) {
      if (h <= t[i].h) { const a = t[i - 1], b = t[i]; return a.f + (b.f - a.f) * (h - a.h) / (b.h - a.h); }
    }
    return t[t.length - 1].f;
  }

  function whipsawActive(adx, er, p) {
    if (!p.whipsaw) return false;
    const adxLow = adx != null && adx < p.adxThresh;
    const erLow = er != null && er < p.erThresh;
    switch (p.whipsawDetector) {
      case "adx": return adxLow;
      case "er": return erLow;
      case "either": return adxLow || erLow;
      case "both": return adxLow && erLow;
      default: return false;
    }
  }

  // Trend rule with an optional buffer: once price is on one side of its average, the state only flips when it
  // closes more than `buffer` percent past the average on the other side. 0 = the plain price-below-average rule.
  const isBelow = (price, sma, prev, buffer) => {
    if (sma == null) return false;
    if (!(buffer > 0) || prev == null) return price < sma;
    return prev ? !(price > sma * (1 + buffer / 100)) : price < sma * (1 - buffer / 100);
  };
  function trendState(prices, sma, buffer) {
    let prev = null;
    return prices.map((x, i) => sma[i] == null ? null : (prev = isBelow(x, sma[i], prev, buffer)));
  }
  const BEAR_WINDOW = 200;   // "short only in bear markets": QQQ below its 200-day average
  function movingAverage(prices, w) {
    let run = 0;
    return prices.map((x, i) => { run += x; if (i >= w) run -= prices[i - w]; return i >= w - 1 ? run / w : null; });
  }
  // Every indicator targetWeights needs, for the backtest and the live Worker alike.
  function signalIndicators(data, p) {
    const ind = computeIndicators(data.tqqq, p.smaWindow, p.rsiWindow, p.volWindow);
    ind.adx = computeADX(data.tqqq_high, data.tqqq_low, data.tqqq_close, p.adxWindow || 14);
    ind.er = computeER(data.tqqq, p.erWindow || 10);
    ind.below = trendState(data.tqqq, ind.sma, p.trendBuffer);
    if (p.bearShortOnly) {
      ind.qqqSma = movingAverage(data.qqq, BEAR_WINDOW);
      ind.bear = data.qqq.map((x, i) => ind.qqqSma[i] == null ? null : x < ind.qqqSma[i]);
    }
    return ind;
  }

  function targetWeights(s, ind, data, p) {
    const price = data.tqqq[s], sma = ind.sma[s], rsi = ind.rsi[s], vol = ind.vol[s], vix = data.vix[s];
    const adx = ind.adx ? ind.adx[s] : null, er = ind.er ? ind.er[s] : null;
    const below = ind.below ? !!ind.below[s] : (sma != null && price < sma);
    const trend = below ? p.wTrend : 0;
    const volt = (vol != null && vol > p.volThresh) ? p.wVol : 0;
    let rsiTerm = 0;
    if (rsi != null) { if (rsi > p.rsiOverheat) rsiTerm = p.wRsiHot; else if (rsi < p.rsiOversold) rsiTerm = p.wRsiCold; }
    let h = clip(trend + volt + rsiTerm, 0, 1);
    const vetoed = p.vetoRsiOversold && rsi != null && rsi < p.rsiOversold;
    if (vetoed) h = 0;
    const engine = p.enginePct / 100, anchor = 1 - engine;
    const sFrac = lookupSqqqFrac(h, p.lookup);
    let wT = engine * (1 - sFrac), wS = engine * sFrac, wJ = anchor, wTLT = 0, wB = 0;
    const whip = whipsawActive(adx, er, p);
    let safety = false, cashHedge = false;
    if (whip) { wTLT = engine; wT = 0; wS = 0; }
    else if (p.bearShortOnly && !(ind.bear && ind.bear[s])) {   // QQQ above its 200-day average: hedge in T-bills, never short
      cashHedge = wS > 0;
      if (p.anchorKey === "bil") wJ += wS; else wB = wS;
      wS = 0;
    }
    else { safety = wS > 0 && p.safetySwitch && vix != null && vix > p.vixThresh; if (safety) { wTLT = wS; wS = 0; } }
    return { tqqq: wT, sqqq: wS, jepq: wJ, tlt: wTLT, bil: wB, anchorW: anchor, h, rsi, vol, vix, adx, er, price, sma, vetoed, safety, whip, cashHedge, below, sFrac };
  }

  // Same-day trades are decided and filled about 15 minutes before the close, so the last leg of the day is unknown.
  // With daily bars that leg has to be simulated: LATE is its size as a share of a normal day's move, measured on
  // TQQQ bars (hourly Jan 2024-Dec 2026 and 5-minute Oct-Dec 2026; see PROJECT_NOTES.md).
  const LATE = 0.19, LATE_PATHS = 15;
  // Reproducible fat-tailed draw (Student t, 5 degrees of freedom, unit variance) for one date and path. Seeding by
  // date keeps past results unchanged when new sessions are added or the chart window moves.
  function lateDraw(date, path) {
    let x = Math.imul(+date.replace(/-/g, "") ^ Math.imul(path + 1, 0x9E3779B1), 0x85EBCA6B);
    const uniform = () => { x = (x + 0x6D2B79F5) | 0; let t = Math.imul(x ^ (x >>> 15), 1 | x); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    let u, w;
    do { u = 2 * uniform() - 1; const v = 2 * uniform() - 1; w = u * u + v * v; } while (w >= 1 || w === 0);
    return u * Math.sqrt(3 * (Math.pow(w, -0.4) - 1) / w);
  }
  // TQQQ's move from the decision to the close, per session. Historical bounds constrain simulated fills only.
  // Live targets do not use a session's final high or low to estimate the decision price.
  function lateMoves(data, path) {
    const px = data.tqqq, ret = px.map((x, i) => i ? x / px[i - 1] - 1 : 0);
    return ret.map((day,i)=>{
      if(i<21)return 0;
      const sigma=std(ret.slice(i-20,i)), draw=lateDraw(data.dates[i],path);
      const c=data.tqqq_close?.[i], low=data.tqqq_low?.[i], high=data.tqqq_high?.[i];
      if(!(low>0 && low<=c && c<=high))
        return clip(LATE*LATE*day+LATE*Math.sqrt(1-LATE*LATE)*sigma*draw,-0.12,0.12);
      // Fixed historical calibration for range truncation (scale, drift and day loading).
      const move=0.01*day+sigma*(0.24*draw-0.01);
      return clip(move,Math.max(-0.12,c/high-1),Math.min(0.12,c/low-1));
    });
  }
  // Target as the Worker sees it: today's close replaced by the price before a late move of `e`. Use prior completed
  // ADX and VIX because historical intraday readings are unavailable.
  function provisionalTarget(i, e, ind, data, p) {
    const px = data.tqqq, price = px[i] / (1 + e), ch = price - px[i - 1], w = p.rsiWindow, ew = p.erWindow || 10;
    const sma = ind.sma[i] + (price - px[i]) / p.smaWindow;
    const g = (ind.gains[i - 1] * (w - 1) + Math.max(ch, 0)) / w, l = (ind.losses[i - 1] * (w - 1) + Math.max(-ch, 0)) / w;
    const rets = []; for (let k = i - p.volWindow + 1; k < i; k++) rets.push(px[k] / px[k - 1] - 1);
    rets.push(price / px[i - 1] - 1);
    let path = Math.abs(ch); for (let k = i - ew + 1; k < i; k++) path += Math.abs(px[k] - px[k - 1]);
    const one = { sma: [sma], rsi: [l === 0 ? 100 : 100 - 100 / (1 + g / l)], vol: [std(rets) * Math.sqrt(252) * 100],
      adx: [ind.adx[i-1]], er: [path === 0 ? 0 : Math.abs(price - px[i - ew]) / path], below: [isBelow(price, sma, ind.below[i - 1], p.trendBuffer)] };
    if (p.bearShortOnly) { const q = data.qqq[i] / (1 + e / 3); one.bear = [q < ind.qqqSma[i] + (q - data.qqq[i]) / BEAR_WINDOW]; }
    return targetWeights(0, one, { tqqq: [price], vix: [data.vix[i-1]] }, p);
  }

  function weightDrift(actual, target) {
    return [...new Set([...Object.keys(actual), ...Object.keys(target)])]
      .reduce((sum,key)=>sum+Math.abs((actual[key] ?? 0)-(target[key] ?? 0)),0);
  }
  function sleeveDrift(a,b) {
    const pick = x => ({tqqq:x.tqqq,sqqq:x.sqqq,tlt:x.tlt,jepq:x.jepq,bil:x.bil});
    return weightDrift(pick(a),pick(b));
  }
  function exceedsBand(drift, band) { return drift > band + 1e-10; }
  function targetChange(a,b,p,priorAnchor=p.anchorKey) {
    // The legacy jepq slot represents the selected anchor, which can change between saves.
    const bySymbol=(w,key)=>{
      const weights={tqqq:w.tqqq,sqqq:w.sqqq,tlt:w.tlt,bil:w.bil};
      weights[key]=(weights[key]??0)+(w.jepq??0);
      return weights;
    };
    const drift=priorAnchor===p.anchorKey?sleeveDrift(a,b):
      weightDrift(bySymbol(a,priorAnchor),bySymbol(b,p.anchorKey));
    const threshold=p.rebalance==="signal" ? (p.rebalanceBand ?? 5)/100 : .005;
    return {drift, threshold, changed:exceedsBand(drift,threshold)};
  }
  function weeklyBoundary(i, dates) { return dow(dates[i]) < dow(dates[i - 1]); }
  function anchorSeriesFor(data, key) {
    if (data.anchors && data.anchors[key]) return data.anchors[key];
    return data.jepq || (data.anchors && data.anchors.jepq);
  }

  const warmup=p=>Math.max(p.smaWindow, p.rsiWindow, p.volWindow, 2 * (p.adxWindow || 14), p.erWindow || 10, p.bearShortOnly ? BEAR_WINDOW : 0) + 1;
  // closeFill "realistic" (same-day strategies only) replays the window over LATE_PATHS simulated late moves and
  // plots the same date-seeded path regardless of the end date; `lateRange` holds the lowest and highest. Otherwise exact closes.
  // Research only. Live targets never read the comparison flag.
  function volatilityAllocation(t, enginePct) {
    const cap=t.vol<40?85:t.vol<60?70:t.vol<=80?55:35;
    if(enginePct<=cap)return t;
    const scale=cap/enginePct;
    // BIL from the bear filter belongs to the engine sleeve. Scale it
    // before adding the capital released by the volatility cap.
    return {...t,tqqq:t.tqqq*scale,sqqq:t.sqqq*scale,tlt:t.tlt*scale,
      bil:t.bil*scale+(enginePct-cap)/100};
  }
  function runBacktest(data, p, dynamic=false, pathOnly=null) {
    if(dynamic && (p.anchorKey!=="jepq"||!data.anchors?.bil))return {error:"Volatility comparison needs JEPQ and BIL."};
    if (p.bearShortOnly && !(data.qqq && data.anchors && data.anchors.bil)) return { error: "Bear-market-only shorting needs QQQ and BIL prices." };
    const ind = signalIndicators(data, p);
    if (p.executeTiming !== "sameClose" || p.closeFill !== "realistic") return simulate(data, p, ind, null, dynamic);
    if(pathOnly!==null)return simulate(data,p,ind,lateFor(data,pathOnly),dynamic);
    const runs = [];
    for (let k = 0; k < LATE_PATHS; k++) { const r = simulate(data, p, ind, lateFor(data, k), dynamic); if (r.error) return r; runs.push(r); }
    const ends=runs.map(r=>r.equity.at(-1));
    return { ...runs[0], lateRange: { paths: LATE_PATHS, path: 0, low: Math.min(...ends), high: Math.max(...ends) } };
  }
  const lateCache = new WeakMap();   // price series -> late moves per path (the dashboard re-runs on every edit)
  function lateFor(data, k) {
    if (!lateCache.has(data.tqqq)) lateCache.set(data.tqqq, []);
    const c = lateCache.get(data.tqqq);
    return c[k] && c[k].length === data.tqqq.length ? c[k] : (c[k] = lateMoves(data, k));
  }
  function simulate(data, p, ind, late, dynamic=false) {
    const N = data.dates.length;
    const anchorSeries = anchorSeriesFor(data, p.anchorKey || "jepq");
    const anchorYield = (p.anchorYield != null ? p.anchorYield : p.jepqYield) || 0;
    const lag = p.executeTiming === 'sameClose' ? 0 : 1;
    const sameClose = (p.executeTiming === "sameClose");
    const band = (p.rebalance === "signal") ? ((p.rebalanceBand != null ? p.rebalanceBand : 5) / 100) : 0;
    const taxOn = (p.accountType === "taxable");
    const stRate = (p.stRate != null ? p.stRate : 35) / 100;
    const ltRate = (p.ltRate != null ? p.ltRate : 15) / 100;
    const incRate = (p.incomeRate != null ? p.incomeRate : 35) / 100;

    let i0 = 0, i1 = N - 1;
    if (p.startDate) while (i0 < N && data.dates[i0] < p.startDate) i0++;
    if (p.endDate) { i1 = N - 1; while (i1 > 0 && data.dates[i1] > p.endDate) i1--; }
    const warm = warmup(p);
    i0 = Math.max(i0, warm, lag + 1);
    if (i0 >= i1) return { error: "Not enough data in the selected window." };

    const dailyFee = p.extraMgmtFeePct / 100 / 252;
    const dailyYield = anchorYield / 100 / 252;
    const bps = p.tradingCostBps / 10000;

    const dates = [], equity = [], wHist = [], hHist = [], rebalEvents = [];
    let evaluations = 0, rebalCount = 0, turnoverSum = 0, costSum = 0;
    let sqqqExpSum = 0, tltExpSum = 0, bilExpSum = 0, hedgedDays = 0, vetoDays = 0, safetyDays = 0, whipDays = 0;

    const ASSETS = ["tqqq", "sqqq", "jepq", "tlt", "bil"];
    const lots=Object.fromEntries(ASSETS.map(a=>[a,[]]));
    const units=Object.fromEntries(ASSETS.map(a=>[a,0]));
    let tradeDay=data.dates[i0], sweepCount=0, sweepCost=0;
    let yrST = 0, yrLT = 0, yrInc = 0, stCarry = 0, ltCarry = 0, totTax = 0, totST = 0, totLT = 0, totInc = 0;
    const equityAT=[];
    let investedScale=1, accrued=0;

    let V = p.initialCapital;
    let tw = late ? provisionalTarget(i0,late[i0],ind,data,p) : targetWeights(Math.max(0, i0 - lag), ind, data, p);
    if(dynamic)tw=volatilityAllocation(tw,p.enginePct);
    let hold = { tqqq: V * tw.tqqq, sqqq: V * tw.sqqq, jepq: V * tw.jepq, tlt: V * tw.tlt, bil: V * tw.bil };
    for (const a of ASSETS) if(hold[a]>0){
      units[a]=hold[a];lots[a].push({date:tradeDay,qty:hold[a],price:1});
    }
    let ptr = i0;

    function record() {
      // Count closing signals once per session regardless of execution timing or turnover.
      const signal=targetWeights(ptr,ind,data,p);
      if(signal.vetoed)vetoDays++;
      if(signal.safety)safetyDays++;
      if(signal.whip)whipDays++;
      dates.push(data.dates[ptr]); equity.push(V);
      const wv = { tqqq: hold.tqqq / V, sqqq: hold.sqqq / V, jepq: hold.jepq / V, tlt: hold.tlt / V, bil: hold.bil / V };
      // One BIL order, two economic allocations. Both portions drift together.
      if(p.anchorKey==="bil" && tw.jepq>0){
        wv.bil=wv.jepq*Math.max(0,tw.jepq-tw.anchorW)/tw.jepq;
        wv.jepq-=wv.bil;
      }
      wHist.push(wv); sqqqExpSum += wv.sqqq; tltExpSum += wv.tlt; bilExpSum += wv.bil;
      if (wv.sqqq > 0.001 || wv.tlt > 0.001 || wv.bil > 0.001) hedgedDays++;
    }
    // Synthetic shares keep each lot's acquisition date while the price
    // follows the sleeve's market value, including overnight moves.
    function buyAsset(a,amt){
      if(!(amt>0))return;
      const price=units[a]>0&&hold[a]>0?hold[a]/units[a]:1;
      const qty=amt/price;
      lots[a].push({date:tradeDay,qty,price});
      units[a]+=qty;hold[a]+=amt;
    }
    function sellAsset(a,amt){
      if(!(hold[a]>0&&units[a]>0))return;
      const price=hold[a]/units[a];
      let left=amt/price;
      while(left>0&&lots[a].length){
        const lot=lots[a][0], qty=Math.min(left,lot.qty), gain=qty*(price-lot.price);
        if(benchmarkLong(lot.date,tradeDay))yrLT+=gain;else yrST+=gain;
        lot.qty-=qty;left-=qty;units[a]-=qty;
        if(!lot.qty)lots[a].shift();
      }
      hold[a]-=amt;
      if(hold[a]<1e-9){hold[a]=units[a]=0;lots[a]=[]}
    }
    function rebalanceTo(t, di) {
      const cw = { tqqq: hold.tqqq / V, sqqq: hold.sqqq / V, jepq: hold.jepq / V, tlt: hold.tlt / V, bil: hold.bil / V };
      const turnover = Math.abs(t.tqqq - cw.tqqq) + Math.abs(t.sqqq - cw.sqqq) + Math.abs(t.jepq - cw.jepq) + Math.abs(t.tlt - cw.tlt) + Math.abs(t.bil - cw.bil);
      if (turnover <= 1e-10) return;
      const cost = V * turnover * bps; V -= cost; turnoverSum += turnover; costSum += cost; rebalCount++;
      for (const a of ASSETS) { const target = V * t[a]; const d = target - hold[a]; if (d > 0) buyAsset(a, d); else if (d < 0) sellAsset(a, -d); }
      tw = t; rebalEvents.push({ date: data.dates[di], ...t }); hHist.push({ date: data.dates[di], h: t.h });
    }
    function maybeRebalance(i, sigIdx) {
      const periodic = (p.rebalance === "daily") ||
        (p.rebalance === "weekly" && weeklyBoundary(i, data.dates)) ||
        (p.rebalance === "monthly" && monthOf(data.dates[i]) !== monthOf(data.dates[i - 1]));
      const signalMode = (p.rebalance === "signal");
      if (!periodic && !signalMode) return;
      evaluations++;
      const t = late ? provisionalTarget(i, late[i], ind, data, p) : targetWeights(Math.max(0, sigIdx), ind, data, p);
      const cw = { tqqq: hold.tqqq / V, sqqq: hold.sqqq / V, jepq: hold.jepq / V, tlt: hold.tlt / V, bil: hold.bil / V };
      if(dynamic)Object.assign(t,volatilityAllocation(t,p.enginePct));
      const drift = sleeveDrift(cw,t);
      if (signalMode && !exceedsBand(drift,band)) return;
      rebalanceTo(t, i);
    }
    // Next-open fills: when opening prices exist, the position held overnight earns close(i-1)->open(i),
    // the rebalance happens at the open, and the new weights earn open(i)->close(i) -- like the live account.
    // Optional return-only overrides (`*_px`): e.g. price-only series for an account that is not credited
    // dividends (Alpaca paper). Signals above still use the dividend-adjusted series, exactly like the live Worker.
    const PX = { tqqq: data.tqqq_px || data.tqqq, sqqq: data.sqqq_px || data.sqqq, tlt: data.tlt_px || data.tlt };
    const OPX = { tqqq: data.tqqq_open_px || data.tqqq_open, sqqq: data.sqqq_open_px || data.sqqq_open, tlt: data.tlt_open_px || data.tlt_open };
    const anchorRet = data.anchor_px || anchorSeries;
    const bilRet = data.bil_px || (data.anchors && data.anchors.bil);
    const validSeries=(series,first)=>{
      if(!Array.isArray(series))return false;
      for(let i=first;i<=i1;i++)if(!Number.isFinite(series[i])||series[i]<=0)return false;
      return true;
    };
    const hasOpen=Object.values(OPX).some(series=>series!=null);
    if(!sameClose&&hasOpen&&!Object.values(OPX).every(series=>validSeries(series,i0+1)))
      return {error:"Incomplete opening prices for next-open simulation."};
    if((p.anchorKey&&p.anchorKey!=="jepq"&&!data.anchors?.[p.anchorKey]&&!data.anchor_px)||
       ![...Object.values(PX),anchorRet,...(p.bearShortOnly||dynamic?[bilRet]:[])].every(series=>validSeries(series,i0)))
      return {error:"Incomplete fund prices in the selected window."};
    const total = () => hold.tqqq + hold.sqqq + hold.jepq + hold.tlt + hold.bil;
    const openRatio=data.anchorOpenRatio?.[p.anchorKey||"jepq"];
    let anchorOpen=null, anchorFallbackDays=0, bilOpen=null, bilFallbackDays=0;
    function overnight(i) {
      const ratio=openRatio?.[data.dates[i]];
      anchorOpen=Number.isFinite(ratio)&&ratio>0 ? anchorRet[i]*ratio : null;
      if(anchorOpen==null)anchorFallbackDays++;
      else hold.jepq*=anchorOpen/anchorRet[i-1];
      const bilRatio=data.anchorOpenRatio?.bil?.[data.dates[i]];
      bilOpen=bilRet && Number.isFinite(bilRatio)&&bilRatio>0 ? bilRet[i]*bilRatio : null;
      // Missing open: assign the day's move to overnight holders only.
      if(hold.bil>0)hold.bil*=(bilOpen??bilRet[i])/bilRet[i-1];
      if(bilOpen==null&&p.bearShortOnly&&p.anchorKey!=="bil")bilFallbackDays++;
      hold.tqqq *= OPX.tqqq[i] / PX.tqqq[i - 1];
      hold.sqqq *= OPX.sqqq[i] / PX.sqqq[i - 1];
      hold.tlt  *= OPX.tlt[i]  / PX.tlt[i - 1];
      V = total();
    }
    function grow(i, fromOpen) {
      hold.tqqq *= PX.tqqq[i] / (fromOpen ? OPX.tqqq[i] : PX.tqqq[i - 1]);
      hold.sqqq *= PX.sqqq[i] / (fromOpen ? OPX.sqqq[i] : PX.sqqq[i - 1]);
      hold.tlt  *= PX.tlt[i]  / (fromOpen ? OPX.tlt[i]  : PX.tlt[i - 1]);
      if (hold.bil > 0) hold.bil *= bilRet[i] / (fromOpen ? (bilOpen??bilRet[i]) : bilRet[i-1]);

      const totR = anchorRet[i] / (fromOpen && anchorOpen!=null ? anchorOpen : anchorRet[i-1]) - 1;
      if (p.jepqRouteIncome) {
        const opening = hold.jepq;
        const priceR = totR - dailyYield; hold.jepq *= (1 + priceR);
        const income = dailyYield * opening; yrInc += income;
        if(income>0){
          const fee=income*bps;
          sweepCount++; sweepCost+=fee; costSum+=fee; turnoverSum+=income/V;
          buyAsset("tqqq",income-fee);
        }
      } else {
        const pre = hold.jepq; hold.jepq *= (1 + totR);
        const income = dailyYield * pre; yrInc += income;
        hold.jepq-=income;buyAsset('jepq',income);
      }
      if (dailyFee > 0) { hold.tqqq *= (1 - dailyFee); hold.sqqq *= (1 - dailyFee); hold.jepq *= (1 - dailyFee); hold.tlt *= (1 - dailyFee); hold.bil *= (1 - dailyFee); }
      V = total();
    }
    // Near-close trade: step the leveraged funds back to the decision price, trade there, then let the new
    // holdings take the late move into the close.
    function nearClose(i) {
      const up = 1 + late[i], dn = 1 - late[i];
      hold.tqqq /= up; hold.sqqq /= dn; V = total();
      maybeRebalance(i, i);
      hold.tqqq *= up; hold.sqqq *= dn; V = total();
    }
    function accountForTax(i) {
      // Loss carryovers are fixed dollars. Only current returns scale with remaining capital.
      let stNet = yrST*investedScale + stCarry, ltNet = yrLT*investedScale + ltCarry;
      if(stNet * ltNet < 0) { const offset = Math.min(Math.abs(stNet), Math.abs(ltNet)); stNet -= Math.sign(stNet)*offset; ltNet -= Math.sign(ltNet)*offset; }
      const liability=taxOn ? (Math.max(0,stNet)*stRate+Math.max(0,ltNet)*ltRate+Math.max(0,yrInc)*incRate*investedScale) : 0;
      accrued=liability;
      equityAT.push(V*investedScale-accrued);
      // A reporting cutoff does not settle tax. Transfer accrued amounts only
      // at a calendar boundary and scale subsequent investments by the payment.
      const date=data.dates[i];
      const settled=date.endsWith("-12-31")||(data.dates[i+1]&&yearOf(data.dates[i+1])!==yearOf(date));
      if(!settled && i!==i1)return;
      totST += Math.max(0, yrST)*investedScale; totLT += Math.max(0, yrLT)*investedScale; totInc += Math.max(0, yrInc)*investedScale;
      if(settled){
        investedScale=V>0?equityAT.at(-1)/V:0;
        totTax+=accrued;accrued=0;
        stCarry=Math.min(0,stNet);ltCarry=Math.min(0,ltNet);
      }
      yrST = 0; yrLT = 0; yrInc = 0;
    }

    accountForTax(i0);record();
    rebalEvents.push({ date: data.dates[i0], ...tw }); hHist.push({ date: data.dates[i0], h: tw.h });

    for (let i = i0 + 1; i <= i1; i++) {
      tradeDay=data.dates[i];
      if (sameClose) { grow(i); if (late) nearClose(i); else maybeRebalance(i, i); }
      else if (hasOpen) { overnight(i); maybeRebalance(i, i - 1); grow(i, true); }
      else { maybeRebalance(i, i - 1); grow(i); }
      accountForTax(i);
      ptr = i; record();
    }

    const days = dates.length;
    return {
      dates, equity, equityAT, wHist, hHist, rebalEvents, ind, i0, i1, anchorFallbackDays, bilFallbackDays, anchorKey: p.anchorKey || "jepq",
      tax: { on: taxOn, total: totTax+accrued, paid:totTax, accrued, stGains: totST, ltGains: totLT, income: totInc,
             afterTaxFinal: equityAT[equityAT.length - 1], pctShortTerm: (totST + totLT) > 0 ? totST / (totST + totLT) : 0 },
      stats: { sweepCount, sweepCost, evaluations, rebalCount, turnoverSum, costSum, avgSqqq: sqqqExpSum / days, avgTlt: tltExpSum / days, avgBil: bilExpSum / days,
               pctHedged: hedgedDays / days, vetoDays, safetyDays, whipDays }
    };
  }

  function buyHold(series, dates, refDates, initial) {
    const start = refDates[0], end = refDates[refDates.length - 1];
    const out = [];
    let i = dates.indexOf(start);
    const j = dates.indexOf(end);
    const base = series[i];
    for (; i <= j; i++) out.push(initial * series[i] / base);
    return out;
  }
  // after-tax buy&hold: value if liquidated at each point. Single lot bought at the start
  // (cost basis = eq[0]); gain-to-date taxed short-term while held < 1yr, long-term after.
  function benchmarkLong(start, end) { return end > String(+start.slice(0,4)+1)+start.slice(4); }
  function benchmarkShortShare(eq, dates) {
    return eq.at(-1) > eq[0] ? (benchmarkLong(dates[0], dates.at(-1)) ? 0 : 1) : null;
  }
  function buyHoldAfterTax(eq, dates, p) {
    if (p.accountType !== "taxable") return eq.slice();
    const ltRate = (p.ltRate != null ? p.ltRate : 15) / 100;
    const stRate = (p.stRate != null ? p.stRate : 35) / 100;
    const basis = eq[0];
    const out = new Array(eq.length);
    for (let i = 0; i < eq.length; i++) {
      const gain = eq[i] - basis;
      const rate = benchmarkLong(dates[0], dates[i]) ? ltRate : stRate;
      out[i] = gain > 0 ? eq[i] - gain * rate : eq[i];
    }
    return out;
  }

  // Estimated tax on an account's REAL fills, matching sells to the oldest shares first (FIFO, the US broker
  // default). fills: [{time, symbol, side, qty, price}]; opts: {stRate, ltRate, incomeRate} in percent and
  // income: [{date, amount}] (credited dividends). Long-term = held more than one year. Per tax year, short- and
  // long-term results are netted against each other and losses carry forward keeping their character (the $3,000
  // ordinary-income offset, wash sales and state tax are not modelled). Returns per-year totals and a running
  // "tax owed so far" series (points: [{date, cum}]) for an after-tax equity line.
  function fifoTax(fills, opts = {}) {
    const rS = (opts.stRate != null ? opts.stRate : 35) / 100, rL = (opts.ltRate != null ? opts.ltRate : 15) / 100, rI = (opts.incomeRate != null ? opts.incomeRate : 35) / 100;
    const day = t => String(t).slice(0, 10);
    const lots = {}, evs = [];
    let unmatched = 0;
    const sorted = (fills || []).slice().sort((a, b) => String(a.time).localeCompare(String(b.time)));
    for (const f of sorted) {
      const d = day(f.time), q = +f.qty, px = +f.price;
      if (!(q > 0) || !(px > 0) || !f.symbol) continue;
      const L = lots[f.symbol] = lots[f.symbol] || [];
      if (f.side === "buy") { L.push({ qty: q, price: px, date: d }); continue; }
      let left = q, s = 0, l = 0;
      while (left > 1e-9 && L.length) {
        const lot = L[0], take = Math.min(left, lot.qty), g = (px - lot.price) * take;
        if (benchmarkLong(lot.date,d)) l += g; else s += g;
        lot.qty -= take; left -= take; if (lot.qty <= 1e-9) L.shift();
      }
      if (left > 1e-6) unmatched += left * px;   // sold more than the recorded buys (fills before the window)
      evs.push({ date: d, st: s, lt: l, inc: 0 });
    }
    for (const x of (opts.income || [])) evs.push({ date: day(x.date), st: 0, lt: 0, inc: +x.amount || 0 });
    evs.sort((a, b) => a.date.localeCompare(b.date));
    const taxOf = (r, cS, cL) => {
      let s = r.st + cS, l = r.lt + cL;
      if (s < 0 && l > 0) { l += s; s = 0; if (l < 0) { s = l; l = 0; } }
      else if (l < 0 && s > 0) { s += l; l = 0; if (s < 0) { l = s; s = 0; } }
      return { tax: Math.max(s, 0) * rS + Math.max(l, 0) * rL + Math.max(r.inc, 0) * rI, cS: Math.min(s, 0), cL: Math.min(l, 0) };
    };
    const years = {}, points = [];
    let cS = 0, cL = 0, paid = 0, cur = null, run = null;
    const close = () => { const t = taxOf(run, cS, cL); years[cur] = { st: run.st, lt: run.lt, income: run.inc, tax: t.tax }; paid += t.tax; cS = t.cS; cL = t.cL; };
    for (const e of evs) {
      const y = e.date.slice(0, 4);
      if (y !== cur) { if (cur) close(); cur = y; run = { st: 0, lt: 0, inc: 0 }; }
      run.st += e.st; run.lt += e.lt; run.inc += e.inc;
      points.push({ date: e.date, cum: paid + taxOf(run, cS, cL).tax });
    }
    if (cur) close();
    return { years, total: paid, points, carryForward: { st: cS, lt: cL }, unmatched,
             openLots: Object.fromEntries(Object.entries(lots).map(([k, v]) => [k, v.reduce((a, x) => a + x.qty, 0)])) };
  }

  function metrics(equity, dates, benchRet, p) {
    const n = equity.length;
    const r = new Array(n - 1);
    for (let i = 1; i < n; i++) r[i - 1] = equity[i] / equity[i - 1] - 1;
    const d0 = new Date(dates[0] + "T00:00:00Z"), d1 = new Date(dates[n - 1] + "T00:00:00Z");
    const years = (d1 - d0) / (365.25 * 24 * 3600 * 1000);
    const totalReturn = equity[n - 1] / equity[0] - 1;
    const cagr = Math.pow(equity[n - 1] / equity[0], 1 / years) - 1;
    const rfDaily = p.riskFreePct / 100 / 252;
    const volA = std(r) * Math.sqrt(252);
    const mR = mean(r);
    const sharpe = std(r) === 0 ? 0 : (mR - rfDaily) / std(r) * Math.sqrt(252);
    const downs = Math.sqrt(mean(r.map(x => { const d = Math.min(x - rfDaily, 0); return d * d; })));
    const sortino = downs === 0 ? 0 : (mR - rfDaily) / downs * Math.sqrt(252);
    let peak = equity[0], maxDD = 0, worstEnd = -1, worstPeak = 0;
    for (let i = 0; i < n; i++) { if (equity[i] > peak) peak = equity[i]; const dd = equity[i] / peak - 1; if (dd < maxDD) { maxDD = dd; worstEnd = i; worstPeak = peak; } }
    const calmar = maxDD === 0 ? 0 : cagr / Math.abs(maxDD);
    const sorted = r.slice().sort((a, b) => a - b);
    const var95 = percentile(sorted, 0.05);
    const cvar95 = mean(sorted.filter(x => x <= var95));
    const posDays = r.filter(x => x > 0).length / r.length;
    let beta = NaN, alpha = NaN, corr = NaN, upCap = NaN, dnCap = NaN;
    if (benchRet && benchRet.length === r.length) {
      const mb = mean(benchRet);
      const cov = mean(r.map((x, i) => (x - mR) * (benchRet[i] - mb)));
      const vb = mean(benchRet.map(x => (x - mb) * (x - mb)));
      beta = vb === 0 ? 0 : cov / vb;
      alpha = ((mR - rfDaily) - beta * (mb - rfDaily)) * 252;
      corr = (std(r) * std(benchRet)) === 0 ? 0 : cov / (std(r) * std(benchRet));
      const up = [], upb = [], dn = [], dnb = [];
      benchRet.forEach((b, i) => { if (b > 0) { up.push(r[i]); upb.push(b); } else if (b < 0) { dn.push(r[i]); dnb.push(b); } });
      upCap = upb.length ? (mean(up) / mean(upb)) * 100 : NaN;
      dnCap = dnb.length ? (mean(dn) / mean(dnb)) * 100 : NaN;
    }
    const yrs = {};
    let prevYear = yearOf(dates[0]), startVal = equity[0];
    for (let i = 1; i < n; i++) {
      const y = yearOf(dates[i]);
      if (y !== prevYear) { yrs[prevYear] = equity[i - 1] / startVal - 1; startVal = equity[i - 1]; prevYear = y; }
    }
    yrs[prevYear] = equity[n - 1] / startVal - 1;
    const yearVals = Object.values(yrs);
    return {
      finalValue: equity[n - 1], totalReturn, cagr, volA, sharpe, sortino, maxDD, calmar,
      var95, cvar95, posDays, beta, alpha, corr, upCap, dnCap,
      bestDay: Math.max(...r), worstDay: Math.min(...r), bestYear: Math.max(...yearVals), worstYear: Math.min(...yearVals),
      years, nDays: n, yearReturns: yrs, ddTroughDate: dates[worstEnd] ?? null,
      ddRecoveryDate: worstEnd < 0 ? null : dates[equity.findIndex((v,i) => i > worstEnd && v >= worstPeak)] ?? null
    };
  }

  function drawdownSeries(equity) {
    let peak = equity[0]; const dd = [];
    for (let i = 0; i < equity.length; i++) { if (equity[i] > peak) peak = equity[i]; dd.push(equity[i] / peak - 1); }
    return dd;
  }
  function seriesReturns(equity) { const r = []; for (let i = 1; i < equity.length; i++) r.push(equity[i] / equity[i - 1] - 1); return r; }

  const API = { volatilityAllocation, warmup, weightDrift, sleeveDrift, exceedsBand, targetChange, mean, std, clip, percentile, dow, computeIndicators, computeADX, computeER,
    signalIndicators, trendState, lateMoves, provisionalTarget,
    lookupSqqqFrac, whipsawActive, targetWeights, anchorSeriesFor, runBacktest, buyHold, buyHoldAfterTax, benchmarkShortShare, fifoTax, metrics, drawdownSeries, seriesReturns };
  if (typeof module !== "undefined" && module.exports) module.exports = API;
  root.Engine = API;
})(typeof window !== "undefined" ? window : globalThis);
