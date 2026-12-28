import fs from "node:fs";
import { planRebalance } from "../paper-worker/rebalance.mjs";
let fails = 0; const ok = (n, c) => { console.log((c ? "PASS " : "FAIL ") + n); if (!c) fails++; };
let p = planRebalance(100000, {}, [{ symbol: "TQQQ", weight: 0.55 }, { symbol: "SQQQ", weight: 0.15 }, { symbol: "JEPQ", weight: 0.30 }]);
ok("fresh account: 3 buys, no closes", p.orders.length === 3 && p.closes.length === 0 && p.orders.every(o => o.side === "buy"));
ok("fresh: TQQQ notional 55000", p.orders.find(o => o.symbol === "TQQQ").notional === 55000);
p = planRebalance(100000, { QYLD: 30000, TQQQ: 70000 }, [{ symbol: "TQQQ", weight: 1.0 }]);
ok("dropped symbol QYLD is closed", p.closes.includes("QYLD"));
ok("TQQQ topped up ~30000", Math.abs(p.orders.find(o => o.symbol === "TQQQ").notional - 30000) < 1);
p = planRebalance(100000, { TQQQ: 80000 }, [{ symbol: "TQQQ", weight: 0.7 }]);
ok("overweight TQQQ sells ~10000", p.orders.some(o => o.symbol === "TQQQ" && o.side === "sell" && Math.abs(o.notional - 10000) < 1));
p = planRebalance(100000, { TQQQ: 70000, JEPQ: 30000 }, [{ symbol: "TQQQ", weight: 0.7 }, { symbol: "JEPQ", weight: 0.3 }]);
ok("already balanced: no orders/closes", p.orders.length === 0 && p.closes.length === 0);
p = planRebalance(100000, { TQQQ: 70500, JEPQ: 29500 }, [{ symbol: "TQQQ", weight: 0.7 }, { symbol: "JEPQ", weight: 0.3 }], { band: 0.05 });
ok("within 5% band: skipped, no orders", p.skipped === true && p.orders.length === 0 && p.closes.length === 0);
p = planRebalance(100000, { TQQQ: 80000, JEPQ: 20000 }, [{ symbol: "TQQQ", weight: 0.7 }, { symbol: "JEPQ", weight: 0.3 }], { band: 0.05 });
ok("outside band: rebalances", !p.skipped && p.orders.length > 0);
p = planRebalance(100000, { TQQQ: 70500, JEPQ: 29500 }, [{ symbol: "TQQQ", weight: 0.7 }, { symbol: "JEPQ", weight: 0.3 }]);
ok("no band: trades small drift (back-compat)", p.orders.length > 0 && !p.skipped);
// ---- Cloudflare scheduler: signal + cadence helpers (paper-worker/signal.mjs) ----
const S = await import("../paper-worker/signal.mjs");
const { readFileSync } = await import("fs");
const E = globalThis.Engine;
const D = JSON.parse(readFileSync(new URL("../data/strategy_data.json", import.meta.url)));
const cfgs = [S.ENGINE_DEFAULTS, { ...S.ENGINE_DEFAULTS, enginePct: 85, vixThresh: 35 }, { ...S.ENGINE_DEFAULTS, whipsaw: true, whipsawDetector: "either" }];
let worst = 0, cases = 0;
for (const cfg of cfgs) for (const k of [300, 1500, 3000, D.dates.length - 1]) {
  const s = S.seriesFromDataset(D, D.dates[k + 1] || "9999-12-31");   // completed sessions up to k
  const tw = S.computeTarget(s, cfg);
  const ind = E.computeIndicators(D.tqqq, cfg.smaWindow, cfg.rsiWindow, cfg.volWindow);
  ind.adx = E.computeADX(D.tqqq_high, D.tqqq_low, D.tqqq_close, cfg.adxWindow); ind.er = E.computeER(D.tqqq, cfg.erWindow);
  const ref = E.targetWeights(k, ind, D, cfg); cases++;
  for (const a of ["tqqq", "sqqq", "jepq", "tlt", "h"]) worst = Math.max(worst, Math.abs(tw[a] - ref[a]));
}
ok(`scheduler signal == backtest targetWeights (${cases} cases, worst ${worst.toExponential(1)})`, worst < 1e-12);
let mism = 0;
for (let i = 1; i < D.dates.length; i++) { const bt = E.runBacktest ? (new Date(D.dates[i] + "T00:00:00Z").getUTCDay() < new Date(D.dates[i - 1] + "T00:00:00Z").getUTCDay()) : false; if (bt !== S.cadenceDue("weekly", D.dates[i], D.dates[i - 1])) mism++; }
ok("weekly cadence == backtest week boundary on every session since 2010", mism === 0);
ok("weekly: Monday after Friday trades; Tuesday doesn't", S.cadenceDue("weekly", "2026-12-14", "2026-12-11") && !S.cadenceDue("weekly", "2026-12-15", "2026-12-14"));
ok("weekly: Tuesday after a Monday holiday trades", S.cadenceDue("weekly", "2026-01-20", "2026-01-16"));
ok("monthly: only the first session of a month", S.cadenceDue("monthly", "2026-12-01", "2026-11-30") && !S.cadenceDue("monthly", "2026-12-02", "2026-12-01"));
ok("signal/daily: every session", S.cadenceDue("signal", "2026-12-15", "2026-12-14") && S.cadenceDue("daily", "2026-12-15", "2026-12-14"));
ok("US-Eastern date: 13:00 UTC Dec 11 -> Dec 11", S.etDate(Date.UTC(2026, 11, 11, 13)) === "2026-12-11");
ok("US-Eastern date: 03:00 UTC Dec 12 -> still Dec 11", S.etDate(Date.UTC(2026, 11, 12, 3)) === "2026-12-11");
ok("series uses completed sessions only (excludes today)", S.seriesFromDataset(D, D.dates.at(-1)).dates.at(-1) === D.dates.at(-2));
const tt = S.toTargets({ tqqq: 0.2, sqqq: 0.6, tlt: 0, jepq: 0.2 }, "jepq");
ok("targets: anchor ticker, zero weights dropped", tt.length === 3 && tt[2].symbol === "JEPQ" && tt[1].weight === 0.6);
ok("band applies only in signal mode", S.bandFor({ rebalance: "signal", rebalanceBand: 10 }) === 0.1 && S.bandFor({ rebalance: "weekly", rebalanceBand: 10 }) === 0);

// ---- same-day ("sameClose") near-close window + live-price patch ----
const clk = (closeIso, open = true) => ({ is_open: open, next_close: closeIso });
const W = (closeIso, nowIso, open) => S.closeWindow(clk(closeIso, open), Date.parse(nowIso)).inWindow;
ok("near-close: 15 min before a 4 PM EST close is in the window", W("2026-12-11T16:00:00-05:00", "2026-12-11T20:45:00Z"));
ok("near-close: 20 / 10 min before are in, 25 / 5 min are out", W("2026-12-11T16:00:00-05:00", "2026-12-11T20:40:00Z") && W("2026-12-11T16:00:00-05:00", "2026-12-11T20:50:00Z") && !W("2026-12-11T16:00:00-05:00", "2026-12-11T20:35:00Z") && !W("2026-12-11T16:00:00-05:00", "2026-12-11T20:55:00Z"));
ok("near-close: summer (EDT) 4 PM close -> 19:45 UTC tick is in", W("2026-07-15T16:00:00-04:00", "2026-07-15T19:45:00Z"));
ok("near-close: 1 PM half-day -> 17:45 UTC tick is in (EST)", W("2026-11-27T13:00:00-05:00", "2026-11-27T17:45:00Z"));
ok("near-close: market closed -> never in window", !W("2026-12-11T16:00:00-05:00", "2026-12-11T20:45:00Z", false));
ok("isSameDay only for sameClose", S.isSameDay({ executeTiming: "sameClose" }) && !S.isSameDay({ executeTiming: "nextOpen" }) && !S.isSameDay({}));
const X = { adj: { "2026-12-10": 50 }, close: { "2026-12-10": 100, "2026-12-11": 95 }, high: { "2026-12-11": 96 }, low: { "2026-12-11": 94 } };
S.patchToday(X, { regularMarketPrice: 93, regularMarketTime: Date.parse("2026-12-11T20:44:00Z") / 1000 }, "2026-12-11", "2026-12-10");
ok("live price becomes today's provisional close on the adjusted basis", X.close["2026-12-11"] === 93 && X.adj["2026-12-11"] === 46.5 && X.low["2026-12-11"] === 93 && X.high["2026-12-11"] === 96);
const Y = { adj: { "2026-12-10": 50 }, close: { "2026-12-10": 100, "2026-12-11": 95 }, high: {}, low: {} };
S.patchToday(Y, { regularMarketPrice: 80, regularMarketTime: Date.parse("2026-12-10T20:59:00Z") / 1000 }, "2026-12-11", "2026-12-10");
ok("a live price from another day is ignored", Y.close["2026-12-11"] === 95 && Y.adj["2026-12-11"] === 47.5);

// ---- Yahoo bars with missing fields (2026-12-23 skipped trade) ----
const T2 = { adj: { "2026-12-18": 50, "2026-12-21": 51, "2026-12-22": 49, "2026-12-23": 52 }, close: { "2026-12-18": 100, "2026-12-21": 102, "2026-12-22": null, "2026-12-23": 104 },
             high: { "2026-12-18": 101, "2026-12-21": 103, "2026-12-23": 105 }, low: { "2026-12-18": 99, "2026-12-21": 101, "2026-12-23": 103 } };
const V2 = { adj: { "2026-12-18": 20, "2026-12-21": 21, "2026-12-23": 22 } };
const s2 = S.buildSeries(T2, V2, "2026-12-24");
ok("a bar with missing close/high/low/VIX is repaired, not dropped", s2.dates.join() === "2026-12-18,2026-12-21,2026-12-22,2026-12-23" && s2.filled === 1);
ok("repaired close uses the last close/adjusted ratio; VIX carried forward", s2.tqqq_close[2] === 98 && s2.tqqq_high[2] === 98 && s2.vix[2] === 21 && !s2.lastVixFilled);
const s3 = S.buildSeries(T2, { adj: { "2026-12-18": 20, "2026-12-21": 21 } }, "2026-12-24");
ok("a carried-forward VIX on the latest bar is flagged (caller refuses to trade)", s3.lastVixFilled === true);

// ---- trend buffer / short only in bear markets on the Worker ----
const Q2 = { adj: { "2026-12-18": 600, "2026-12-22": 590, "2026-12-23": 595 } };
ok("QQQ: a gap is carried forward, the latest price is used", S.buildSeries(T2, V2, "2026-12-24", Q2).qqq.join() === "600,600,590,595");
ok("QQQ: a missing latest price stays empty", S.buildSeries(T2, V2, "2026-12-24", { adj: { "2026-12-18": 600 } }).qqq.at(-1) === null);
const full2 = JSON.parse(fs.readFileSync(new URL("../data/strategy_data.json", import.meta.url))), E2 = globalThis.Engine;
const tail = S.seriesFromDataset(Object.fromEntries(["dates", "tqqq", "tqqq_high", "tqqq_low", "tqqq_close", "vix", "qqq"].map(k => [k, full2[k].slice(-620)])), "9999");
const np = { ...S.ENGINE_DEFAULTS, smaWindow: 20, trendBuffer: 5, bearShortOnly: true }, wT = S.computeTarget(tail, np), bT = E2.targetWeights(full2.dates.length - 1, E2.signalIndicators(full2, np), full2, np);
ok("Worker target with both new settings == dashboard target", ["tqqq", "sqqq", "tlt", "bil", "jepq"].every(k => Math.abs(wT[k] - bT[k]) < 1e-9));
let refused = false; try { S.computeTarget({ ...tail, qqq: tail.qqq.map((x, i, a) => i === a.length - 1 ? null : x) }, np); } catch (e) { refused = /qqq/.test(e.message); }
ok("bear-only refuses to act without a current QQQ price", refused);
ok("BIL hedge becomes a BIL order target", S.toTargets({ tqqq: 0.5, sqqq: 0, tlt: 0, bil: 0.35, jepq: 0.15 }, "jepq").map(x => x.symbol).join() === "TQQQ,BIL,JEPQ");

console.log("\n" + (fails ? fails + " FAILURES" : "ALL PAPER TESTS PASSED"));
process.exit(fails ? 1 : 0);
