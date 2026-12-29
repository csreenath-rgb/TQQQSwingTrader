// Signal + scheduling helpers for the Worker's daily auto-rebalance (Cloudflare cron).
// Uses the SAME engine code as the dashboard backtest (src/engine.js), which is parity-tested against the
// Python live checker — so the scheduled trade, the backtest and the alerts all compute identical targets.
// Pure functions only (no network), so they are unit-tested in test/test_paper.mjs.
import "../src/engine.js";
const E = globalThis.Engine;

// Fallbacks for any parameter a saved strategy does not carry (mirrors the dashboard DEFAULTS).
export const ENGINE_DEFAULTS = {
  enginePct: 70, anchorKey: "jepq", smaWindow: 50, volWindow: 20, volThresh: 60,
  rsiWindow: 14, rsiOverheat: 75, rsiOversold: 30, wTrend: 0.4, wVol: 0.3, wRsiHot: 0.3, wRsiCold: -0.3, vixThresh: 40,
  lookup: [{ h: 0, f: 0 }, { h: 0.3, f: 0.2143 }, { h: 0.4, f: 0.4 }, { h: 0.7, f: 0.7143 }, { h: 1, f: 1 }],
  vetoRsiOversold: true, safetySwitch: true, whipsaw: false, whipsawDetector: "both",
  adxWindow: 14, adxThresh: 20, erWindow: 10, erThresh: 0.30, rebalance: "weekly", rebalanceBand: 5,
  trendBuffer: 0, bearShortOnly: false
};

// Calendar date (YYYY-MM-DD) in US Eastern time for a millisecond timestamp.
export const etDate = ms => new Date(ms).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
const dow = ds => new Date(ds + "T00:00:00Z").getUTCDay();

// Yahoo chart JSON -> { adj, high, low, close } maps keyed by trading date.
export function parseYahoo(j) {
  const r = j && j.chart && j.chart.result && j.chart.result[0];
  if (!r || !r.timestamp) throw new Error("Yahoo: empty chart");
  const q = r.indicators.quote[0];
  const adj = (r.indicators.adjclose && r.indicators.adjclose[0] && r.indicators.adjclose[0].adjclose) || q.close;
  const out = { adj: {}, high: {}, low: {}, close: {} };
  r.timestamp.forEach((t, i) => {
    const d = etDate(t * 1000);
    if (adj[i] != null) out.adj[d] = adj[i];
    if (q.high[i] != null) out.high[d] = q.high[i];
    if (q.low[i] != null) out.low[d] = q.low[i];
    if (q.close[i] != null) out.close[d] = q.close[i];
  });
  return out;
}

// Sessions strictly before `today`, keyed by TQQQ's adjusted close. Yahoo occasionally returns a bar with a
// missing field (this skipped the 2026-12-23 trade): a missing high/low/close is filled from the close / adjusted
// close, and a missing VIX carries the previous value forward. `filled` counts repairs; `lastVixFilled` lets the
// caller refuse to act when the LATEST VIX is a carried-forward value. QQQ (Q) is only passed for strategies that
// short in bear markets only; a missing LATEST QQQ price stays null, so computeTarget refuses to act on it.
export function buildSeries(T, V, today, Q) {
  const all = Object.keys(T.adj).filter(d => d < today && T.adj[d] != null).sort();
  const out = { dates: [], tqqq: [], tqqq_high: [], tqqq_low: [], tqqq_close: [], vix: [], filled: 0, repairedDates: [], lastVixFilled: false };
  let ratio = null, vix = null;   // ratio = close / adjusted close from the last complete bar
  let qqq = null; if (Q) out.qqq = [];
  for (const d of all) {
    const adj = T.adj[d];
    let close = T.close[d], fill = T.missingRange===d;
    if (close != null && adj) ratio = close / adj; else { close = adj * (ratio || 1); fill = true; }
    const high = T.high[d] != null ? T.high[d] : (fill = true, close), low = T.low[d] != null ? T.low[d] : (fill = true, close);
    if(!fill && (low>close||high<close))throw Error("Invalid TQQQ range on "+d);
    let vixFilled = false;
    if (V.adj[d] != null) vix = V.adj[d]; else if (vix != null) { vixFilled = true; fill = true; } else continue;   // no VIX yet
    if (Q) { if (Q.adj[d] != null) qqq = Q.adj[d]; else fill = true; out.qqq.push(Q.adj[d] == null && d === all[all.length - 1] ? null : qqq); }
    out.dates.push(d); out.tqqq.push(adj); out.tqqq_close.push(close); out.tqqq_high.push(Math.max(high, close)); out.tqqq_low.push(Math.min(low, close)); out.vix.push(vix);
    if (fill) {out.filled++;out.repairedDates.push(d);}
    out.lastVixFilled = vixFilled;
  }
  return out;
}

// Same shape from the dashboard dataset (data/strategy_data.json or the compact data/signal_tail.json).
export function seriesFromDataset(d, today) {
  const idx = []; d.dates.forEach((x, i) => { if (x < today) idx.push(i); });
  const pick = a => idx.map(i => a[i]);
  return { dates: pick(d.dates), tqqq: pick(d.tqqq), tqqq_high: pick(d.tqqq_high), tqqq_low: pick(d.tqqq_low),
           tqqq_close: pick(d.tqqq_close), vix: pick(d.vix), ...(d.qqq ? { qqq: pick(d.qqq) } : {}) };
}

// Target weights for the latest completed session — identical call to the backtest's targetWeights.
export function validateSessions(series,calendar,last) {
  const expected=calendar.filter(x=>x<=last);
  if(expected.length<151||expected.at(-1)!==last||expected.some((x,i)=>i&&x<=expected[i-1]))
    throw Error("Invalid trading calendar through "+last);
  // Validate every session the calendar covers (about 340), including the recursive indicator seed. Older Yahoo and
  // fallback rows (about 620 sessions in total) are only run-up for the trend buffer.
  const required=expected.slice(-Math.max(280,series.dates.length));
  const observed=series.dates.filter(x=>x>=required[0]);
  const bad=required.find((x,i)=>x!==observed[i]);
  const repaired=series.repairedDates?.find(x=>x>=required[0]);
  if(bad||observed.length!==required.length||repaired)
    throw Error("Missing, unexpected or repaired market session "+(bad||repaired||observed.at(-1)));
}
// Use exactly the dashboard's recursive history. Only append newer observations,
// translated to its adjusted-price and split-adjusted OHLC scales.
export function extendHistory(base, fresh) {
  const last=base.dates.at(-1), j=fresh.dates.indexOf(last);
  if(j<0)throw Error("No common signal session");
  if(j===fresh.dates.length-1)return base;
  const out={dates:base.dates.concat(fresh.dates.slice(j+1))};
  for(const k of ["tqqq","tqqq_close","tqqq_high","tqqq_low","vix","qqq"]){
    if(k==="qqq"&&!fresh.qqq)continue;
    const ref=k.startsWith("tqqq_")?"tqqq_close":k;
    const scale=k==="vix"?1:base[ref].at(-1)/fresh[ref][j];
    out[k]=base[k].concat(fresh[k].slice(j+1).map(x=>Math.round(x*scale*1e6)/1e6));
  }
  return out;
}
export function computeTarget(series, p) {
  const n=series.dates.length;
  const windows=[p.smaWindow,p.volWindow,p.rsiWindow,p.adxWindow??14,p.erWindow??10];
  if(windows.some(w=>!Number.isInteger(w)||w<1)||n<E.warmup(p))
    throw Error("Insufficient indicator history or invalid window");
  for(const key of ["tqqq","tqqq_high","tqqq_low","tqqq_close","vix",...(p.bearShortOnly?["qqq"]:[])]){
    const values=series[key];
    if(values?.length!==n||values.some(x=>!Number.isFinite(x)||x<=0))throw Error("Invalid signal data for "+key);
  }
  if(p.smaWindow>250||series.tqqq_close.some((x,i)=>series.tqqq_low[i]>x||x>series.tqqq_high[i]))
    throw Error("Invalid signal window or price range");
  const ind = E.signalIndicators(series, p);
  const required=[ind.sma,ind.vol,ind.rsi];
  if(p.whipsaw&&p.whipsawDetector!=="er")required.push(ind.adx);
  if(p.whipsaw&&p.whipsawDetector!=="adx")required.push(ind.er);
  if(required.some(values=>!Number.isFinite(values[n-1])))throw Error("Signal indicators unavailable");
  return E.targetWeights(n-1,ind,series,p);
}

export function toTargets(tw, anchorKey) {
  return [["TQQQ", tw.tqqq], ["SQQQ", tw.sqqq], ["TLT", tw.tlt], ["BIL", tw.bil], [String(anchorKey || "jepq").toUpperCase(), tw.jepq]]
    .filter(x => x[1] > 0).map(x => ({ symbol: x[0], weight: x[1] }));
}

// Next-open cadence, matching the backtest: the trade happens at today's open using the last completed close.
// weekly = today is the first session of a new week; monthly = first session of a new month; daily/signal = every day.
export function cadenceDue(mode, today, lastSession) {
  if (mode === "weekly") return dow(today) < dow(lastSession);
  if (mode === "monthly") return today.slice(0, 7) !== lastSession.slice(0, 7);
  return true;
}

// Same-day ("sameClose") strategies trade near the close: true while the market is open and the close is
// more than `lo` and at most `hi` minutes away (Alpaca clock => handles DST and early-close half days).
export function closeWindow(clock, nowMs, lo = 9, hi = 20) {
  const mins = (Date.parse(clock.next_close) - nowMs) / 60000;
  return { mins, inWindow: !!clock.is_open && mins > lo && mins <= hi };
}
export const isSameDay = p => (p && p.executeTiming) === "sameClose";

// Intraday: make today's bar use the freshest live price (Yahoo meta.regularMarketPrice) as a provisional close,
// using today's adjustment factor when available, with high/low widened to it.
export function patchToday(X, meta, today, prev) {
  const m = meta || {};
  if(m.regularMarketTime!=null&&(!Number.isFinite(m.regularMarketPrice)||m.regularMarketPrice<=0))
    throw Error("Missing live quote for current session");
  // Preserve the absence of a daily range even if the live quote is valid.
  if(![X.high[today],X.low[today]].every(x=>Number.isFinite(x)&&x>0))X.missingRange=today;
  const ratio=X.adj[today]>0&&X.close[today]>0?X.adj[today]/X.close[today]:1;
  if(X.close[today]!=null&&(X.low[today]>X.close[today]||X.high[today]<X.close[today]))throw Error('Invalid intraday price range');
  if (m.regularMarketPrice != null && m.regularMarketTime && etDate(m.regularMarketTime * 1000) === today) {
    const px = +m.regularMarketPrice;
    X.close[today] = px;
    X.high[today] = Math.max(X.high[today] != null ? X.high[today] : px, px);
    X.low[today] = Math.min(X.low[today] != null ? X.low[today] : px, px);
  }
  if (X.close[today] != null) {
    X.adj[today] = X.close[today] * ratio;
  }
  return X;
}

export const bandFor = p =>(p.rebalance === "signal") ? ((p.rebalanceBand != null ? +p.rebalanceBand : 5) / 100) : 0;
