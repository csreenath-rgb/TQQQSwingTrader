import { marketSnapshot } from "../owner/market.ts";
import { checkpoint, enqueue, queuedAlerts } from "../owner/alertQueue.ts";
import { dispatch } from "../backup/worker.ts";
import { owner, session } from "../owner/worker.ts";
import { record, receipts } from "../owner/delivery.ts";
import { readConfig, updateConfig } from "../owner/config.ts";
import { start, resume, tracking } from "../owner/recovery.ts";
import { validTargets, reconcile } from "../owner/execution.ts";
import { planRebalance } from "./rebalance.mjs";
import { ENGINE_DEFAULTS, etDate, extendHistory, validateSessions, parseYahoo, buildSeries, seriesFromDataset, computeTarget, toTargets, cadenceDue, bandFor, closeWindow, isSameDay, patchToday } from "./signal.mjs";
const cors = o => ({ "Access-Control-Allow-Origin": o, "Access-Control-Allow-Methods": "GET,POST,OPTIONS", "Access-Control-Allow-Headers": "content-type,x-access-token,x-dashboard-session", "Access-Control-Max-Age": "86400" });
const json = (obj, status, o) => new Response(JSON.stringify(obj), { status: status || 200, headers: { "content-type": "application/json", ...cors(o) } });
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36";
async function alpaca(env, path, method = "GET", body) {
  const base = (env.ALPACA_BASE || "https://paper-api.alpaca.markets").replace(/\/$/, "");
  const headers = { "APCA-API-KEY-ID": (env.ALPACA_KEY || "").trim(), "APCA-API-SECRET-KEY": (env.ALPACA_SECRET || "").trim() };
  if (body) headers["content-type"] = "application/json";
  const r = await fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const txt = await r.text(); let j; try { j = txt ? JSON.parse(txt) : {}; } catch (e) { j = { raw: txt }; }
  if (!r.ok) { const d = (j && j.message) ? j.message : (typeof j === "string" ? j : JSON.stringify(j)); throw new Error("Alpaca " + r.status + " on " + path.split("?")[0] + ": " + String(d).slice(0, 240)); }
  return j;
}
async function kvGet(env, key, dflt) { if (!env.CONFIG) return dflt; try { const v = JSON.parse(await env.CONFIG.get(key)); return v == null ? dflt : v; } catch (e) { return dflt; } }
async function kvPut(env, key, val) { if (env.CONFIG) await env.CONFIG.put(key, JSON.stringify(val)); }

const readRuns = env => kvGet(env, "runs", []);
const writeRuns = (env, runs) => kvPut(env, "runs", runs.slice(0, 30));
const readAlerts = env => kvGet(env, "alerts", []);
const writeAlerts = (env, a) => kvPut(env, "alerts", a.slice(0, 50));
async function tradingDays(env, now) {
  const today = etDate(now.getTime());
  const cal = await alpaca(env, "/v2/calendar?start=" + etDate(now.getTime() - 500 * 864e5) + "&end=" + today);
  return { today, calendar:cal, days: (Array.isArray(cal) ? cal : []).map(c => c.date) };
}

const brokerFor = env => (path,method,body) => alpaca(env,path,method,body);
function services(env) {
  return {waitForFill:()=>new Promise(resolve=>setTimeout(resolve,1200)),db:env.OWNER,broker:brokerFor(env),planner:planRebalance,notify:async job=>{
    await telegram(env,describeRun(job),job.id);
    await kickEmailNotifier(env);
  }};
}
async function executeRebalance(env, targets, band, dry, day, revision, entry={}, executionRevision=revision) {
  if(!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(day)) throw Error("Invalid session");
  return start(services(env),{session:day,revision,executionRevision,strategy:entry.strategy,trigger:entry.trigger,
    signalDate:entry.signalDate},targets,band,dry);
}
async function verifyRecent(env, list) {
  // Only broker reads. Retain the original record if the broker cannot confirm a later status.
  for (const entry of list.filter(r => ["partial","submitted"].includes(r.status)).slice(0,3)) {
    try {
      const count = entry.plan.orders.length + entry.plan.closes.length;
      const status = await reconcile(brokerFor(env),entry.results,count);
      if(status==="filled") {
        const snapshot=await executeRebalance(env,entry.targets,Math.max(.005,entry.band||0),true,entry.session,0);
        entry.status=snapshot.skipped?"filled":"review";
      } else entry.status=status;
    } catch { entry.status="review"; }
  }
}
// Price history: Yahoo first (TQQQ OHLC + VIX), then the dashboard's compact dataset as a fallback.
// Only sessions before `cutoff` are used, and the series must end exactly on `expectedLast` — never stale data.
async function yahooJSON(ticker) {
  const p2 = Math.floor(Date.now() / 1000), p1 = p2 - 900 * 86400;   // about 620 sessions: the trend buffer needs a long run-up to settle
  let last = "";
  for (const host of ["query1", "query2"]) {
    try {
      const r = await fetch(`https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?period1=${p1}&period2=${p2}&interval=1d`, { headers: { "User-Agent": UA, "Accept": "application/json" } });
      if (r.ok) return await r.json();
      last = host + " HTTP " + r.status;
    } catch (e) { last = host + " " + (e.message || e); }
  }
  throw new Error("Yahoo unavailable for " + ticker + " (" + last + ")");
}
async function historySeed(env,cutoff) {
  const response=await fetch(env.DATA_URL,{headers:{"User-Agent":UA}});
  if(!response.ok)throw Error("Cannot verify dashboard signal history");
  const seed=seriesFromDataset(await response.json(),cutoff);
  if(seed.dates[0]!=="2010-02-11"||seed.dates.some((x,i)=>i&&x<=seed.dates[i-1]))throw Error("Incomplete indicator seed");
  return seed;
}
async function loadSeries(env, cutoff, expectedLast, strategies, calendar, needQqq = strategies.some(p => p.bearShortOnly)) {
  function ready(series,source){
    validateSessions(series,calendar,expectedLast);
    for(const p of strategies)computeTarget(series,p);
    return {...series,source};
  }
  const base=await historySeed(env,cutoff);
  if(base.dates.at(-1)===expectedLast)return ready(base,'dataset');
  const notes = [];
  try {
    const Q = needQqq ? parseYahoo(await yahooJSON("QQQ")) : null;
    const s = buildSeries(parseYahoo(await yahooJSON("TQQQ")), parseYahoo(await yahooJSON("^VIX")), cutoff, Q);
    if (s.dates.length > 150 && s.dates[s.dates.length - 1] === expectedLast && !s.lastVixFilled) {
      validateSessions(s,calendar,expectedLast);
      return ready(extendHistory(base,s),"yahoo");
    }
    notes.push("yahoo ends " + s.dates[s.dates.length - 1]);
  } catch (e) { notes.push(String(e.message || e)); }
  throw new Error("No price data through " + expectedLast + " — not acting on stale data (" + notes.join("; ") + ")");
}

// ---- notifications --------------------------------------------------------------------------------------
async function telegram(env, text, id) {
  let ok = false, detail = "configuration";
  try {
    if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return false;
    const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text }) });
    const reply = await r.json();
    ok = r.ok && reply.ok === true && !!reply.result?.message_id;
    detail = ok ? "accepted" : "rejected";
    return ok;
  } catch (e) { detail = "connection"; return false; }
  finally {
    await record(env.OWNER,{id,channel:"telegram",ok,detail}).catch(()=>console.error("Telegram receipt unavailable"));
  }
}
// Optional: start the GitHub email notifier immediately (manually-dispatched runs aren't subject to the
// scheduler's delays). Needs secret GH_DISPATCH_TOKEN (fine-grained token, Actions: read & write) + var GH_REPO.
async function kickEmailNotifier(env, test = false) {
  if (!env.GH_DISPATCH_TOKEN || !env.GH_REPO) return false;
  try {
    const r = await fetch(`https://api.github.com/repos/${env.GH_REPO}/actions/workflows/paper-rebalance.yml/dispatches`, {
      method: "POST", headers: { "Authorization": "Bearer " + env.GH_DISPATCH_TOKEN, "Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "tqqq-paper-trader", "content-type": "application/json" },
      body: JSON.stringify({ ref: "main", inputs:{mode:test?"test":"scheduled"} }) });
    return r.ok;
  } catch (e) { return false; }
}
const fmtTargets = t => (t || []).map(x => x.symbol + " " + Math.round(x.weight * 100) + "%").join(", ");
function describeRun(e) {
  const head = "PAPER REBALANCE " + e.status.toUpperCase() + " — " + (e.strategy || "?");
  const lines = [head, "Session: " + e.session + (e.signalDate ? " (signal " + e.signalDate + ")" : "")];
  if (e.targets) lines.push("Target: " + fmtTargets(e.targets));
  if (e.equity) lines.push("Equity: $" + Math.round(e.equity).toLocaleString("en-US"));
  for (const r of e.results || []) lines.push("  " + r.symbol + " " + (r.side || r.action || "") + (r.notional ? " $" + Math.round(r.notional).toLocaleString("en-US") : "") + " — " + (r.status || (r.ok ? "submitted" : "failed")));
  if (e.error) lines.push("Error: " + e.error);
  lines.push("Alpaca paper account. Educational tool, not investment advice.");
  return lines.join("\n");
}

// ---- scheduled job 1: pre-market auto-rebalance --------------------------------------------------------
// Runs before the open; trades at most once per session; logs every outcome to KV ("runs").
export async function autoRebalance(env, opts = {}) {
  const now = opts.now ? new Date(opts.now) : new Date();
  const today = etDate(now.getTime());
  const entry = { id: now.toISOString(), session: today, trigger: opts.trigger || "manual", dry: !!opts.dry, notified: false };
  const runs = await readRuns(env);
  try {
    if (!opts.dry && await env.OWNER.prepare("SELECT 1 FROM recovery WHERE session=?").bind(today).first())
      return {...entry,status:"already-ran"};
    if (!opts.dry && !opts.force && runs.some(r => r.session === today && !r.dry && r.status !== "error")) return { ...entry, status: "already-ran" };
    const { days } = await tradingDays(env, now);
    let executionDay=today;
    if(entry.dry){
      const clock=await alpaca(env,"/v2/clock");
      if(clock.is_open===false){
        const next=Date.parse(clock.next_open);
        if(!Number.isFinite(next)||next<=now.getTime())throw Error("No verified next market open");
        executionDay=etDate(next);
        entry.session=executionDay;
      }else if(clock.is_open!==true)throw Error("Invalid market clock");
    }
    if(executionDay===today&&!days.includes(today))return {...entry,status:"not-a-trading-day"};
    const prev=days.filter(d=>d<executionDay).at(-1);
    if(!prev)throw Error("Missing prior session");
    const cfg = await readConfig(env), act = cfg.activeStrategy;
    if (!act || !act.params) throw new Error("No active strategy saved on the Worker — choose one in the dashboard's Paper panel.");
    if (isSameDay(act.params)) return { ...entry, status: "same-day-strategy" };   // traded by closeRebalance instead
    const p = { ...ENGINE_DEFAULTS, ...act.params };
    entry.strategy = act.name || "Active";
    const s = await loadSeries(env, executionDay, prev,[p],days);
    entry.signalDate = s.dates[s.dates.length - 1]; entry.source = s.source;
    const tw = computeTarget(s, p);
    entry.h = Math.round(tw.h * 1000) / 1000; entry.flags = { safety: !!tw.safety, whipsaw: !!tw.whip, vetoed: !!tw.vetoed };
    entry.targets = toTargets(tw, p.anchorKey);
    if (!cadenceDue(p.rebalance, executionDay, entry.signalDate)) entry.status = "skipped-cadence";
    else {
      const r = await executeRebalance(env, entry.targets, bandFor(p), entry.dry, today, cfg.revision, entry,cfg.executionRevision);
      if(r.managed)return {...entry,...r};
      Object.assign(entry, { equity: r.equity, drift: r.drift, band: r.band, plan: r.plan, results: r.results, canceled: r.canceled });
      entry.status = r.status;
    }
  } catch (e) { entry.status = "error"; entry.error = String(e.message || e); }
  if (!entry.dry) {
    const notify = ["submitted","partial","filled","failed","error","review"].includes(entry.status);
    if (notify) entry.telegramSent = await telegram(env, describeRun(entry), entry.id);
    runs.unshift(entry); await writeRuns(env, runs);
    if (notify) await kickEmailNotifier(env);
  }
  return entry;
}

// ---- scheduled job 1b: same-day strategies, ~15 minutes before the close --------------------------------
// Only acts when the active strategy is set to "sameClose" (cheap exit otherwise, no API calls). Uses today's
// live price as the provisional close (must be <= 20 min old), the same signal/cadence/band rules as the
// backtest's same-day mode, and market orders that fill immediately. Fires on several ticks; trades once.
async function loadSeriesIntraday(env, today, prev, nowMs, days, p) {
  const tj = await yahooJSON("TQQQ"), vj = await yahooJSON("^VIX"), qj = p.bearShortOnly ? await yahooJSON("QQQ") : null;
  const T = patchToday(parseYahoo(tj), tj.chart.result[0].meta, today, prev);
  const V = patchToday(parseYahoo(vj), vj.chart.result[0].meta, today, prev);
  const Q = qj && patchToday(parseYahoo(qj), qj.chart.result[0].meta, today, prev);
  const s = buildSeries(T, V, today + "~", Q);
  const n = s.dates.length;
  if (n < 150 || s.dates[n - 1] !== today || s.dates[n - 2] !== prev) throw new Error("Intraday series incomplete (ends " + s.dates[n - 1] + ", expected " + prev + " then " + today + ")");
  if (s.lastVixFilled) throw new Error("No live VIX value for today — not trading on a stale VIX");
  validateSessions(s,days,today);
  if (s.filled) console.log("[closeRebalance] repaired " + s.filled + " Yahoo bar(s) with missing fields");
  for (const [name,quote] of [["TQQQ",tj],["VIX",vj],...(qj?[["QQQ",qj]]:[])]) {
    const stamp=Number(quote.chart.result[0].meta?.regularMarketTime)*1000;
    if(!Number.isFinite(stamp)||etDate(stamp)!==today||stamp>nowMs+60000||nowMs-stamp>1200000)
      throw Error("Missing or stale "+name+" quote");
  }
  const age = (nowMs / 1000 - ((tj.chart.result[0].meta || {}).regularMarketTime || 0)) / 60;
  if (age > 20) throw new Error("Live TQQQ price is " + Math.round(age) + " min old — not trading on stale intraday data");
  const base=await historySeed(env,today);
  const live=extendHistory(base,s);
  validateSessions(live,days,today);
  return { ...live, source: "yahoo-intraday", priceAgeMin: Math.round(age) };
}
export async function closeRebalance(env, opts = {}) {
  const now = opts.now ? new Date(opts.now) : new Date();
  const cfg = await readConfig(env), act = cfg.activeStrategy;
  if (!act || !act.params || !isSameDay(act.params)) return { status: "not-same-day-strategy" };
  const today = etDate(now.getTime());
  const entry = { id: now.toISOString(), session: today, trigger: opts.trigger || "manual", dry: !!opts.dry, notified: false, timing: "sameClose", strategy: act.name || "Active" };
  const runs = await readRuns(env);
  let lastChance = true;
  try {
    if (!opts.dry && await env.OWNER.prepare("SELECT 1 FROM recovery WHERE session=?").bind(today).first())
      return {...entry,status:"already-ran"};

    if (!opts.dry && !opts.force && runs.some(r => r.session === today && !r.dry && r.status !== "error")) return { ...entry, status: "already-ran" };
    const clock = await alpaca(env, "/v2/clock");
    const w = closeWindow(clock, now.getTime());
    entry.minutesToClose = Math.round(w.mins);
    if (!opts.force && !w.inWindow && !(entry.dry && clock.is_open===false)) return { ...entry, status: "outside-window" };
    lastChance = w.mins <= 11 || !!opts.force;
    const { days } = await tradingDays(env, now);
    const prev = days.filter(d => d < today).pop();
    const p = { ...ENGINE_DEFAULTS, ...act.params };
    let s, executionDay=today, prior=prev;
    if(clock.is_open===false){
      if(!entry.dry)return {...entry,status:"outside-window"};
      const next=Date.parse(clock.next_open);
      if(!Number.isFinite(next)||next<=now.getTime())throw Error("No verified next market open");
      executionDay=etDate(next);
      prior=days.filter(day=>day<executionDay).at(-1);
      if(!prior)throw Error("Missing prior session");
      s=await loadSeries(env,prior+"~",prior,[p],days);
      s.source+=" (validated completed session)";
      entry.session=executionDay;
      delete entry.minutesToClose;
    }else{
      if(clock.is_open!==true)throw Error("Invalid market clock");
      s=await loadSeriesIntraday(env,today,prev,now.getTime(),days,p);
    }
    entry.signalDate = s.source === "yahoo-intraday" ? today + " (live, ~" + entry.minutesToClose + " min before close)" : s.dates[s.dates.length - 1];
    entry.source = s.source;
    const tw = computeTarget(s, p);
    entry.h = Math.round(tw.h * 1000) / 1000; entry.flags = { safety: !!tw.safety, whipsaw: !!tw.whip, vetoed: !!tw.vetoed };
    entry.targets = toTargets(tw, p.anchorKey);
    if (!cadenceDue(p.rebalance, executionDay, prior)) entry.status = "skipped-cadence";
    else {
      const r = await executeRebalance(env, entry.targets, bandFor(p), entry.dry, today, cfg.revision, entry,cfg.executionRevision);
      if(r.managed)return {...entry,...r};
      Object.assign(entry, { equity: r.equity, drift: r.drift, band: r.band, plan: r.plan, results: r.results, canceled: r.canceled });
      entry.status = r.status;
    }
  } catch (e) {
    entry.status = "error"; entry.error = String(e.message || e);
    if (!lastChance && !entry.dry) return entry;   // a later tick before the close will retry; don't log/notify yet
  }
  if (!entry.dry) {
    const notify = ["submitted","partial","filled","failed","error","review"].includes(entry.status);
    if (notify) entry.telegramSent = await telegram(env, describeRun(entry), entry.id);
    runs.unshift(entry); await writeRuns(env, runs);
    if (notify) await kickEmailNotifier(env);
  }
  return entry;
}

// ---- scheduled job 2: after-close signal alerts --------------------------------------------------------
// Mirrors alerts/check_signal.py: per alert strategy, alert only when its target moves by more than its band
// (signal mode) or 0.5% (other modes); "settings changed" note when the alert selection changes.
const stateLabel = h => h <= 0.001 ? "Bull Run" : h < 0.35 ? "Weakness" : h < 0.55 ? "Bear Entry" : h < 0.85 ? "Full Crash" : "Panic";
const pctw = (w, alab) => [["TQQQ", w.tqqq], ["SQQQ", w.sqqq], ["TLT", w.tlt], ["BIL", w.bil], [alab, w.jepq]].filter(x => x[1] > 0.001).map(x => x[0] + " " + Math.round(x[1] * 100) + "%").join(" | ");
function breakdown(tw, p) {
  const f = (v, d) => v == null ? "?" : (+v).toFixed(d);
  return `trend ${tw.below ? "BELOW" : "above"} ${p.smaWindow}d SMA${p.trendBuffer > 0 ? " (" + p.trendBuffer + "% buffer)" : ""} · vol ${f(tw.vol, 0)}% · RSI ${f(tw.rsi, 0)} · ADX ${f(tw.adx, 0)} · ER ${f(tw.er, 2)} · VIX ${f(tw.vix, 0)}`
    + (tw.whip ? " · WHIPSAW→TLT" : "") + (tw.safety ? " · VIX-safety→TLT" : "") + (tw.cashHedge ? " · QQQ above 200d→hedge in T-bills" : "") + (tw.vetoed ? " · OVERSOLD-VETO" : "");
}
function cadenceText(p) {
  if (isSameDay(p)) return "Closing target only. The earlier near-close decision uses provisional prices and actual holdings. Check the run log for execution.";
  const m = p.rebalance || "weekly";
  if (m === "signal") return `Evaluated every trading day; rebalances at the next open (9:30 ET) when drift exceeds the ${p.rebalanceBand != null ? p.rebalanceBand : 5}% band.`;
  if (m === "daily") return "Rebalances at the next open (9:30 ET).";
  if (m === "monthly") return "Rebalances at the first open of each month.";
  return "Rebalances at the first open of each week (signal from the prior week's last close).";
}
const hash = s => { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0; return h.toString(16); };
async function alertStrategies(env,failures) {
  const cfg = await readConfig(env,failures);
  let list = (cfg.alertStrategies || []).filter(it => it && it.alert !== false)
    .map(it => ({id:it.id,name:it.name||"Strategy",params:it.params||it})).filter(s => s.params && s.params.enginePct != null);
  if (!failures.length && !list.length && cfg.activeStrategy && cfg.activeStrategy.params) list = [{ id:cfg.activeStrategy.id,name: cfg.activeStrategy.name || "Active", params: cfg.activeStrategy.params }];
  return { list, activeId:cfg.activeStrategy?.id, activeName: cfg.activeStrategy && cfg.activeStrategy.name };
}
async function readAlertState(env) {
  let st=JSON.parse(await env.CONFIG.get("alertState")||"null");
  if (!st) {   // first run on the Worker: carry over the last state from the GitHub checker (no spurious alerts)
    st = { strategies: {} };
    if (env.STATE_URL) { try { const g = await (await fetch(env.STATE_URL, { headers: { "User-Agent": UA } })).json(); if (g && g.strategies) st.strategies = g.strategies; st.seeded = true; } catch (e) {} }
  }
  return st;
}
export async function signalAlerts(env, opts = {}) {
  const now = opts.now ? new Date(opts.now) : new Date();
  const today = etDate(now.getTime());
  const result = { id: now.toISOString(), session: today, trigger: opts.trigger || "manual", dry: !!opts.dry, messages: [] };
  const stored=await checkpoint(env.OWNER);
  const st=stored?JSON.parse(stored.body):await readAlertState(env);
  const original=structuredClone(st);
  const out = [];   // new log entries
  try {
    if (!opts.dry && !opts.force && st.lastSession === today) return { ...result, status: "already-ran" };
    const { days,calendar } = await tradingDays(env, now);
    if (!days.includes(today)) return { ...result, status: "not-a-trading-day" };
    if(!opts.dry){
      const close=calendar.find(day=>day.date===today)?.close;
      if(!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(close))throw Error("Missing session close");
      const local=now.toLocaleTimeString("en-GB",{timeZone:"America/New_York",hourCycle:"h23",hour:"2-digit",minute:"2-digit"});
      if(local<close)return {...result,status:"before-close"};
    }
    const failures=[];
    const { list, activeName, activeId } = await alertStrategies(env,failures);
    if (!list.length&&!failures.length) return { ...result, status: "no-strategies" };
    // An unavailable QQQ feed must not block strategies that only need TQQQ and VIX.
    const needsBear=list.some(x=>x.params.bearShortOnly);
    let s, bearError;
    try{s=await loadSeries(env,today+"~",today,[],days,needsBear)}
    catch(error){
      if(!needsBear||list.every(x=>x.params.bearShortOnly))throw error;
      bearError=error;
      s=await loadSeries(env,today+"~",today,[],days,false);
    }
    result.asof = today; result.source = s.source;
    const sig = hash(JSON.stringify(list.map(x => [x.id||null,x.name, x.params])));
    if (st.sig && st.sig !== sig) {
      const body = ["ALERT SETTINGS CHANGED", "Now monitoring " + list.length + " strategy(ies):", "  " + list.map(x => x.name).join(", "), "", "Detected at the after-close check.", "Educational tool, not investment advice."].join("\n");
      out.push({ kind: "settings", subject: "[Strategy] Alert settings changed", body });
    }
    st.sig = sig;
    for (const x of list) {
      const duplicates=list.filter(y=>y.name===x.name).length>1;
      const key=x.id?"id:"+x.id:"name:"+x.name;
      const label=duplicates?x.name+" ["+(x.id||"missing ID")+"]":x.name;
      try {
      if((duplicates&&!x.id)||(x.id&&list.filter(y=>y.id===x.id).length>1))throw Error("Ambiguous strategy identity");
      const p = { ...ENGINE_DEFAULTS, ...x.params }, alab = String(p.anchorKey || "jepq").toUpperCase();
      if(p.bearShortOnly&&bearError)throw bearError;
      const tw = computeTarget(s, p);
      const tgt = {tqqq:tw.tqqq,sqqq:tw.sqqq,jepq:tw.jepq,tlt:tw.tlt,bil:tw.bil};
      const priorKey="name:"+x.name;
      const prev=st.strategies[key]||(!duplicates&&(st.strategies[priorKey]||Object.hasOwn(st.strategies,x.name)&&st.strategies[x.name]));
      const pt=prev?.target||{};
      if(!duplicates){
        if(key!==priorKey)delete st.strategies[priorKey];
        if(!x.name.startsWith("id:")&&!x.name.startsWith("name:"))delete st.strategies[x.name];
      }
      const {drift,threshold:thr,changed} = globalThis.Engine.targetChange(pt,tgt,p,prev?.anchorKey);
      const head = tw.whip ? "Whipsaw → TLT" : stateLabel(tw.h), bd = breakdown(tw, p);
      if (prev && (changed || opts.force)) {
        const tag = `${label}  [${p.enginePct}% engine / ${alab} anchor]` + (activeName && (activeId&&x.id?activeId!==x.id:x.name!==activeName) ? "  (alerts only — not the active paper strategy)" : "");
        const prevStr = pt.tqqq != null ? pctw(pt, (prev.anchorKey||alab).toUpperCase()) : "n/a";
        const body = `LEVERAGED ROTATION — TARGET CHANGE\nStrategy: ${tag}\nAs of ${today} close\n\nState : ${head}  (hedge score ${tw.h.toFixed(2)} / 1.0)\nTarget: ${pctw(tw, alab)}\nPrev  : ${prevStr}\n\nSignals: ${bd}\n\nAnchor sleeve = ${alab}. ${cadenceText(p)}\nEducational tool, not investment advice.`;
        out.push({ kind: "signal", strategy: label, subject: `[Strategy] ${label}: TARGET → ${head} (${pctw(tw, alab)})`, body });
      }
      result.messages.push({ id:x.id,strategy: label, state: head, h: +tw.h.toFixed(3), target: pctw(tw, alab), drift: +drift.toFixed(4), threshold: thr, alert: !!(prev && (changed || opts.force)), initialized: !prev });
      st.strategies[key] = { anchorKey:p.anchorKey, asof: today, state: head, score: +tw.h.toFixed(4), target: tgt, breakdown: bd, updated: now.toISOString() };
      }catch(error){
        failures.push(label+" — "+error.message);
      }
    }
    if(failures.length){
      result.failures=failures;
      if(opts.final||opts.dry||!opts.trigger?.startsWith("cron "))out.push({kind:"error",subject:"[Strategy] Incomplete alert coverage "+today,
        body:"Unable to evaluate these strategies\n"+failures.join("\n")});
    }
    // Keep the scheduled retry eligible while retaining successful per-strategy checkpoints.
    if(!failures.length)st.lastSession = today;
    result.status = failures.length?"partial":out.length ? "alerted" : "no-change";
  } catch (e) {
    out.length=0;
    result.status = "error"; result.error = String(e.message || e);
    if (opts.final) out.push({ kind: "error", subject: "[Strategy] Signal check ERROR (" + today + ")", body: "SIGNAL ALERT CHECK FAILED\nSession: " + today + "\nError: " + result.error + "\n\nNo alert could be computed today. Check the Worker logs (npx wrangler tail)." });
  }
  if (opts.dry) { result.wouldSend = out.map(m => m.subject); return result; }
  if(result.status==="error"&&!opts.final)return result;
  const token=crypto.randomUUID();
  out.forEach((m,i)=>Object.assign(m,{id:now.toISOString()+"#"+token+"-"+i,session:today,notified:false}));
  if(!await enqueue(env.OWNER,stored?.revision??0,result.status==="error"?original:st,out))
    return {...result,status:"already-ran"};
  for(const m of out)m.telegramSent=await telegram(env,m.body,m.id);
  if(out.length)await kickEmailNotifier(env);
  result.sent = out.map(m => ({ subject: m.subject, telegram: m.telegramSent }));
  return result;
}

export default {
  async fetch(req, env) {
    const o = env.ALLOW_ORIGIN || "*";
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(o) });
    const url = new URL(req.url);
    if (url.pathname.startsWith("/owner/")) return owner(req, env);
    const signedIn = await session(req, env).catch(() => false);
    if (req.headers.has("x-dashboard-session") && !signedIn) return json({ error: "Sign in again with your passkey." }, 403, o);
    if (url.pathname === "/strategy-backup") {
      const status = await dispatch(req, env, signedIn).catch(() => 502);
      return json(status === 202 ? { queued: true } : { error: "Backup request failed (" + status + ")" }, status, o);
    }
    if (!signedIn) { const t = req.headers.get("x-access-token") || url.searchParams.get("token"); if (!env.ACCESS_TOKEN || t !== env.ACCESS_TOKEN) return json({ error: "unauthorized" }, 403, o); }
    try {
      if (url.pathname === "/market-session" && req.method==="GET") {
        const clock=await alpaca(env,"/v2/clock");
        const ms=Date.parse(clock.timestamp);
        if(!Number.isFinite(ms)||Math.abs(Date.now()-ms)>90000)return json({error:"Broker clock unavailable."},503,o);
        const rows=await alpaca(env,"/v2/calendar?start="+etDate(ms-14*864e5)+"&end="+etDate(ms+14*864e5));
        const response=json(marketSnapshot(clock,rows,etDate(ms)),200,o);
        response.headers.set("Cache-Control","private, no-store");
        return response;
      }
      if (url.pathname === "/health") return json({ ok: true, kv: !!env.CONFIG, scheduler: "cloudflare-cron", telegram: !!(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID), instantEmail: !!(env.GH_DISPATCH_TOKEN && env.GH_REPO) }, 200, o);
      if (url.pathname === "/config") {
        if(req.method==="POST"){
          const body=await req.json();
          if(!Number.isInteger(body.revision)) return json({error:"Reload Worker configuration before saving."},409,o);
          const cfg=await updateConfig(env,body);
          return cfg?json({ok:true,cfg},200,o):json({error:"Configuration changed elsewhere. Refresh before saving."},409,o);
        }
        return json(await readConfig(env), 200, o);
      }
      if (url.pathname === "/runs" || url.pathname === "/alerts") {   // logs; POST {ack:[ids]} marks entries emailed
        const isRuns = url.pathname === "/runs";
        const list = JSON.parse(await env.CONFIG.get(isRuns ? "runs" : "alerts") || "[]");
        if (req.method === "POST") {
          const ids = new Set(((await req.json()) || {}).ack || []);
          list.forEach(r => { if (ids.has(r.id)) r.notified = true; });
          await (isRuns ? writeRuns(env, list) : writeAlerts(env, list));
          return json({ ok: true }, 200, o);
        }
        let recovery=null;
        if(isRuns){
          await verifyRecent(env,list);
          const history=await tracking(env.OWNER);
          recovery=history.latest;
          list.push(...history.events);
          list.sort((a,b)=>b.id.localeCompare(a.id));
        }
        if(!isRuns)list.unshift(...await queuedAlerts(env.OWNER));
        for(let i=0;i<list.length;i+=80)await receipts(env.OWNER,list.slice(i,i+80));
        return json(isRuns ? { runs: list, recovery } : { alerts: list }, 200, o);
      }
      if (url.pathname === "/run-now" && req.method === "POST") {   // defaults to a DRY run (computes, places nothing)
        const b = await req.json().catch(() => ({}));
        const act = (await readConfig(env)).activeStrategy;
        const job = (act && act.params && isSameDay(act.params)) ? closeRebalance : autoRebalance;
        return json(await job(env, { dry: b.dry !== false, force: job === closeRebalance ? true : !!b.force, trigger: "manual" }), 200, o);
      }
      if (url.pathname === "/alerts-now" && req.method === "POST") {   // defaults to a DRY run (computes, sends nothing)
        const b = await req.json().catch(() => ({}));
        return json(await signalAlerts(env, { dry: b.dry !== false, force: !!b.force, trigger: "manual" }), 200, o);
      }
      if (url.pathname === "/notification-receipt" && req.method === "POST") {
        if (!env.ACCESS_TOKEN || req.headers.get("x-access-token") !== env.ACCESS_TOKEN) return json({error:"Forbidden"},403,o);
        await record(env.OWNER,await req.json());
        return json({ok:true},200,o);
      }
      if (url.pathname === "/notify-test" && req.method === "POST") {
        return await kickEmailNotifier(env,true) ? json({queued:true},202,o) : json({error:"Test dispatch failed"},502,o);
      }
      if (url.pathname === "/fills") {   // every fill since `since` (oldest first), for the FIFO tax estimate
        const since="1970-01-01";
        const fills = []; let complete=false; const seen=new Set(); let token = "";
        for (let page = 0; page < 40; page++) {
          const a = await alpaca(env, "/v2/account/activities/FILL?direction=asc&page_size=100&after=" + since + (token ? "&page_token=" + encodeURIComponent(token) : ""));
          if(!Array.isArray(a)||a.some(x=>!x.id||!x.symbol||!['buy','sell'].includes(x.side)||!(+x.qty>0)||!(+x.price>0)||!Number.isFinite(Date.parse(x.transaction_time))))break;
          if(a.some(x=>seen.has(x.id))||new Set(a.map(x=>x.id)).size!==a.length)break;
          const arr=a;
          for(const x of arr)seen.add(x.id);
          for (const x of arr) fills.push({ time: x.transaction_time, symbol: x.symbol, side: x.side, qty: +x.qty, price: +x.price });
          if (arr.length < 100){complete=true;break}
          token = arr[arr.length - 1].id;
        }
        return json({ since, complete, fills:complete?fills:[] }, 200, o);
      }
      if (url.pathname === "/dividends") {   // distributions paid (Yahoo) vs dividends credited to the account (Alpaca)
        const since = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get("since") || "") ? url.searchParams.get("since") : etDate(Date.now() - 365 * 864e5);
        const syms = (url.searchParams.get("symbols") || "TQQQ,SQQQ,TLT,QQQ,JEPQ").split(",").map(s => s.trim().toUpperCase()).filter(s => /^[A-Z.^]{1,8}$/.test(s)).slice(0, 8);
        const p1 = Math.floor(Date.parse(since + "T00:00:00Z") / 1000) - 10 * 86400, p2 = Math.floor(Date.now() / 1000);
        const distributions = [];
        for (const s of syms) {
          try {
            const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(s)}?period1=${p1}&period2=${p2}&interval=1d&events=div`, { headers: { "User-Agent": UA, "Accept": "application/json" } });
            if(!r.ok)throw Error("Distribution source unavailable");
            const res = (await r.json()).chart.result[0];
            const ts = res.timestamp || [], close = res.indicators.quote[0].close, divs = (res.events && res.events.dividends) || {};
            for (const k in divs) {
              const ex = etDate(divs[k].date * 1000); if (ex < since) continue;
              let prev = null; for (let i = ts.length - 1; i >= 0; i--) { if (etDate(ts[i] * 1000) < ex && close[i] != null) { prev = close[i]; break; } }
              distributions.push({ symbol: s, exDate: ex, amount: +divs[k].amount, prevClose: prev, factor: prev ? 1 - divs[k].amount / prev : null });
            }
          } catch (e) { distributions.push({ symbol: s, error: String(e.message || e) }); }
        }
        let credited;
        try {
          const a = await alpaca(env, "/v2/account/activities?activity_types=DIV,DIVCGL,DIVCGS,DIVFEE,DIVFT,DIVNRA,DIVROC,DIVTW,DIVTXEX&after=" + since + "&page_size=100");
          if(!Array.isArray(a)||a.length>=100||a.some(x=>!x.date||!x.symbol||x.net_amount==null||!Number.isFinite(+x.net_amount)))throw Error("Incomplete credit history");
          credited = a.map(x => ({ date: x.date, symbol: x.symbol, amount: +x.net_amount, type: x.activity_type }));
        } catch (e) { credited = { error: String(e.message || e) }; }
        distributions.sort((a, b) => String(a.exDate).localeCompare(String(b.exDate)));
        return json({ since, distributions, credited }, 200, o);
      }
      if (url.pathname === "/orders") {
        const oo=await alpaca(env,"/v2/orders?status=all&limit=50&direction=desc");
        if(!Array.isArray(oo))throw Error("Order history unavailable");
        return json({ orders: (Array.isArray(oo) ? oo : []).map(z => ({ symbol: z.symbol, side: z.side, qty: +z.filled_qty || +z.qty || 0, notional: z.notional != null ? +z.notional : null, price: +z.filled_avg_price || null, status: z.status, submitted: z.submitted_at, filled: z.filled_at })) }, 200, o);
      }
      if (url.pathname === "/account") {
        const acct = await alpaca(env, "/v2/account");
        const positions = await alpaca(env, "/v2/positions");
        let history = null;
        try { const h = await alpaca(env, "/v2/account/portfolio/history?period=1A&timeframe=1D"); history = { timestamp: h.timestamp, equity: h.equity }; } catch (e) { history = { error: String(e.message || e) }; }
        if(history?.timestamp?.length){
          try{
            const from=etDate(history.timestamp[0]*1000);
            history.calendar=await alpaca(env,"/v2/calendar?start="+from+"&end="+etDate(Date.now()));
          }catch{history.calendar=[]}
        }
        return json({ equity: +acct.equity, last_equity: +acct.last_equity, cash: +acct.cash, buying_power: +acct.buying_power, status: acct.status,
          positions: positions.map(p => ({ symbol: p.symbol, qty: +p.qty, market_value: +p.market_value, avg_entry: +p.avg_entry_price, price: +p.current_price, unrealized_pl: +p.unrealized_pl, unrealized_plpc: +p.unrealized_plpc })), history }, 200, o);
      }
      if (url.pathname === "/rebalance" && req.method === "POST") {
        const body = await req.json();
        const cfg=await readConfig(env), act=cfg.activeStrategy;
        if(!act||cfg.revision!==body.revision) return json({error:"Worker strategy changed. Reload before submitting."},409,o);
        const requested=validTargets(body.targets);
        const now=new Date(), {today,days}=await tradingDays(env,now);
        const previous=days.filter(d=>d<today).pop();
        const clock=await alpaca(env,"/v2/clock");
        if(!days.includes(today))return json({error:"No exchange session today. Manual orders are unavailable."},409,o);
        if(clock.is_open!==true)return json({error:"Market closed. Manual orders require an open session."},409,o);
        if(!previous)return json({error:"Cannot verify the prior trading session. Try again later."},409,o);
        if(body.asOf!==previous)return json({error:"Dashboard data is out of date. Refresh to the "+previous+" close."},409,o);
        const p=act.params;
        const series=await loadSeries(env,today,previous,[p],days);
        const expected=validTargets(toTargets(computeTarget(series,p),p.anchorKey));
        if(requested.length!==expected.length||expected.some(x=>!requested.some(t=>t.symbol===x.symbol&&Math.abs(x.weight-t.weight)<1e-7)))
          return json({error:"Local target differs from the Worker. Refresh before submitting."},409,o);
        const r=await executeRebalance(env,expected,bandFor(p),false,today,cfg.revision,{strategy:act.name,trigger:"manual",signalDate:previous},cfg.executionRevision);
        if(!r.managed && !r.skipped && r.status!=="balanced"){
          const runs=await readRuns(env);
          runs.unshift({...r,session:today,id:now.toISOString(),trigger:"manual",strategy:act.name,targets:expected,signalDate:previous});
          await writeRuns(env,runs);
        }
        return json({ok:r.status==="filled"||r.skipped||r.status==="balanced",...r},200,o);
      }
      return json({ error: "not found" }, 404, o);
    } catch (e) { return json({ error: e.message || String(e) }, 500, o); }
  },
  // Cloudflare Cron Triggers (wrangler.toml), UTC weekdays:
  //   "0,15 13"   pre-market rebalance for next-open strategies (+retry)
  //   "*/5 16-20" near-close rebalance for same-day strategies (no-op unless the active strategy is same-day)
  //   "15,45 21"  after-close signal alerts (+retry at :45, which reports errors)
  async scheduled(event, env, ctx) {
    const c = event.cron || "", min = new Date(event.scheduledTime || Date.now()).getUTCMinutes();
    // Reads and dry runs never advance existing plans.
    ctx.waitUntil(resume(services(env)).catch(e=>console.error("Recovery check failed",e.message)));
    // Earlier five-minute ticks only reconcile previously reserved plans.
    if(c.startsWith("*/5")&&new Date(event.scheduledTime||Date.now()).getUTCHours()<16)return;
    const job = c.includes(" 21 ") ? ["signalAlerts", signalAlerts(env, { trigger: "cron " + c, final: min >= 45 })]
      : c.startsWith("*/5") ? ["closeRebalance", closeRebalance(env, { trigger: "cron " + c })]
      : ["autoRebalance", autoRebalance(env, { trigger: "cron " + c })];
    // One line per tick in Workers Logs (wrangler.toml [observability]) so missed or killed runs can be traced.
    ctx.waitUntil(job[1].then(r => console.log(`[${job[0]}] ${c} -> ${r.status}${r.minutesToClose != null ? " (" + r.minutesToClose + " min to close)" : ""}${r.error ? " | " + r.error : ""}`),
                              e => console.log(`[${job[0]}] ${c} -> CRASH ${e && e.message}`)));
  }
};
