const fs = require("fs");
const path = require("path");
const E = require(path.join(__dirname, "../src/engine.js"));
const DATA = JSON.parse(fs.readFileSync(path.join(__dirname, "../data/strategy_data.json"), "utf8"));
const base = {
  initialCapital: 100000, startDate: DATA.dates[0], endDate: DATA.dates[DATA.dates.length - 1],
  enginePct: 70, smaWindow: 50, volWindow: 20, volThresh: 60,
  rsiWindow: 14, rsiOverheat: 75, rsiOversold: 30,
  wTrend: 0.4, wVol: 0.3, wRsiHot: 0.3, wRsiCold: -0.3, vixThresh: 40,
  lookup: [{h:0,f:0},{h:0.3,f:0.2143},{h:0.4,f:0.4},{h:0.7,f:0.7143},{h:1,f:1}],
  vetoRsiOversold: true, safetySwitch: true, jepqRouteIncome: true,
  anchorKey: "jepq", anchorYield: 9.98,
  whipsaw: false, whipsawDetector: "both", adxWindow: 14, adxThresh: 20, erWindow: 10, erThresh: 0.30,
  rebalance: "weekly", executeTiming: "nextOpen", rebalanceBand: 5, signalLagDays: 1,
  accountType: "taxAdvantaged", stRate: 35, ltRate: 15, incomeRate: 35,
  tradingCostBps: 5, extraMgmtFeePct: 0, riskFreePct: 4.3
};
const pct = x => (x*100).toFixed(2)+"%";
const relerr = (a,b)=>Math.abs(a-b)/Math.max(1e-9,Math.abs(b));
let fails=0; const ok=(n,c)=>{console.log((c?"PASS ":"FAIL ")+n); if(!c)fails++;};

let p={...base, enginePct:100, tradingCostBps:0, jepqRouteIncome:false, lookup:[{h:0,f:0},{h:1,f:0}]};
let bt=E.runBacktest(DATA,p);
let bh=E.buyHold(DATA.tqqq,DATA.dates,bt.dates,base.initialCapital);
ok("100%TQQQ == TQQQ B&H", relerr(bt.equity.at(-1),bh.at(-1))<1e-9);

p={...base, enginePct:0, tradingCostBps:0, jepqRouteIncome:false};
bt=E.runBacktest(DATA,p);
bh=E.buyHold(DATA.anchors.jepq,DATA.dates,bt.dates,base.initialCapital);
ok("100%JEPQ == JEPQ B&H", relerr(bt.equity.at(-1),bh.at(-1))<1e-9);

bt=E.runBacktest(DATA,base);
const m=E.metrics(bt.equity,bt.dates,E.seriesReturns(E.buyHold(DATA.qqq,DATA.dates,bt.dates,1e5)),base);
const r=[];for(let i=1;i<bt.equity.length;i++)r.push(bt.equity[i]/bt.equity[i-1]-1);
const mu=r.reduce((s,x)=>s+x,0)/r.length, sd=Math.sqrt(r.reduce((s,x)=>s+(x-mu)**2,0)/r.length);
let pk=bt.equity[0],mdd=0;for(const v of bt.equity){if(v>pk)pk=v;mdd=Math.min(mdd,v/pk-1);}
ok("vol & maxDD recompute", relerr(m.volA,sd*Math.sqrt(252))<1e-9 && relerr(m.maxDD,mdd)<1e-9);
let wbad=0;for(const w of bt.wHist) if(Math.abs(w.tqqq+w.sqqq+w.jepq+w.tlt-1)>1e-9)wbad++;
ok("weights sum to 1", wbad===0);

// tax: taxAdvantaged -> after-tax == pretax
ok("taxAdvantaged: equityAT == equity", relerr(bt.equityAT.at(-1),bt.equity.at(-1))<1e-9 && bt.tax.total===0);

// tax: taxable -> after-tax < pretax, taxes>0, mostly short-term (weekly)
const tx=E.runBacktest(DATA,{...base,accountType:"taxable"});
const preF=tx.equity.at(-1), atF=tx.tax.afterTaxFinal;
ok("taxable: after-tax < pretax & taxes>0", atF<preF && tx.tax.total>0);
ok("taxable: gains mostly short-term (weekly)", tx.tax.pctShortTerm>0.8);
console.log(`     taxable strat: pretax $${Math.round(preF).toLocaleString()} -> after-tax $${Math.round(atF).toLocaleString()} (${pct(atF/preF-1)} hit); ST%=${pct(tx.tax.pctShortTerm)}; total tax $${Math.round(tx.tax.total).toLocaleString()}`);

// buy&hold after-tax: liquidation value at each point (basis untaxed, terminal = LT haircut, gains taxed throughout)
const tqbh=E.buyHold(DATA.tqqq,DATA.dates,bt.dates,1e5);
const tqAT=E.buyHoldAfterTax(tqbh,bt.dates,{...base,accountType:"taxable"});
const midUp=(()=>{for(let i=1;i<tqbh.length-1;i++)if(tqbh[i]>tqbh[0])return i;return -1;})();
ok("B&H after-tax: basis point untaxed", relerr(tqAT.at(0),tqbh.at(0))<1e-12);
ok("B&H after-tax: terminal long-term haircut", relerr(tqAT.at(-1), tqbh.at(-1)-(tqbh.at(-1)-tqbh.at(0))*0.15)<1e-9);
ok("B&H after-tax: gains taxed throughout (not just the end)", midUp>0 && tqAT[midUp]<tqbh[midUp]);

// signal mode: fewer rebalances than daily; 100%TQQQ signal == B&H
const dailyN=E.runBacktest(DATA,{...base,rebalance:"daily"}).stats.rebalCount;
const sigRun=E.runBacktest(DATA,{...base,rebalance:"signal",rebalanceBand:5});
ok("signal mode trades less than daily", sigRun.stats.rebalCount<dailyN);
const sigTQ=E.runBacktest(DATA,{...base,enginePct:100,tradingCostBps:0,jepqRouteIncome:false,lookup:[{h:0,f:0},{h:1,f:0}],rebalance:"signal"});
ok("100%TQQQ signal mode == B&H", relerr(sigTQ.equity.at(-1),bh.at(-1)===undefined?E.buyHold(DATA.tqqq,DATA.dates,sigTQ.dates,1e5).at(-1):E.buyHold(DATA.tqqq,DATA.dates,sigTQ.dates,1e5).at(-1))<1e-9);

// next-open fills (needs opening prices in the data): overnight gap is paid on rebalance days
if (DATA.tqqq_open) {
  const sigBase = {...base, rebalance:"signal", rebalanceBand:5, accountType:"taxAdvantaged"};
  const withOpen = E.runBacktest(DATA, sigBase);
  const noOpen = E.runBacktest({...DATA, tqqq_open:undefined, sqqq_open:undefined, tlt_open:undefined}, sigBase);
  ok("next-open: opening prices change results when trades happen", Math.abs(withOpen.equity.at(-1)/noOpen.equity.at(-1)-1) > 1e-6);
  ok("next-open: opens aligned to dates", DATA.tqqq_open.length===DATA.dates.length && DATA.sqqq_open.length===DATA.dates.length && DATA.tlt_open.length===DATA.dates.length);
  const nt = E.runBacktest(DATA,{...base, enginePct:100, lookup:[{h:0,f:0},{h:1,f:0}], safetySwitch:false, rebalance:"weekly"});
  ok("next-open: 100%TQQQ (no real trades) still == B&H", relerr(nt.equity.at(-1), E.buyHold(DATA.tqqq,DATA.dates,nt.dates,1e5).at(-1))<1e-6);
}

// return-only overrides (price-only series for accounts not credited dividends)
{
  const sigP = {...base, rebalance:"signal", rebalanceBand:5, accountType:"taxAdvantaged", startDate:"2024-01-02"};
  const ref = E.runBacktest(DATA, sigP);
  const same = E.runBacktest({...DATA, tqqq_px:DATA.tqqq.slice(), sqqq_px:DATA.sqqq.slice(), tlt_px:DATA.tlt.slice(), anchor_px:(DATA.anchors.jepq||DATA.jepq).slice()}, sigP);
  ok("px overrides equal to the originals reproduce results exactly", relerr(same.equity.at(-1), ref.equity.at(-1)) < 1e-12);
  const k = DATA.dates.findIndex(d => d >= "2025-06-02"), f = 0.99;   // a 1% distribution on the anchor
  const anc = (DATA.anchors.jepq||DATA.jepq).map((v, i) => i >= k ? v * f : v);
  // signals come from the adjusted series, so with a fixed (weekly) cadence every trade date and target is identical
  const wk = {...sigP, rebalance:"weekly"}, refW = E.runBacktest(DATA, wk), po = E.runBacktest({...DATA, anchor_px: anc}, wk);
  const sig = b => b.rebalEvents.map(e => e.date + ":" + e.h.toFixed(6) + ":" + e.tqqq.toFixed(6)).join();
  ok("price-only anchor lowers the result; signals and trade dates unchanged", po.equity.at(-1) < refW.equity.at(-1) && sig(po) === sig(refW));
  const nt = E.runBacktest({...DATA, tqqq_px: DATA.tqqq.map((v, i) => i >= k ? v * f : v)}, {...base, enginePct:100, lookup:[{h:0,f:0},{h:1,f:0}], safetySwitch:false, rebalance:"weekly", startDate:"2024-01-02"});
  ok("100% TQQQ with a 1% distribution removed ends exactly 1% lower", relerr(nt.equity.at(-1), E.buyHold(DATA.tqqq,DATA.dates,nt.dates,1e5).at(-1) * f) < 1e-6);
}

// FIFO tax estimate on real fills (paper account)
{
  const F = (time, symbol, side, qty, price) => ({ time: time + "T15:00:00Z", symbol, side, qty, price });
  let t = E.fifoTax([F("2026-01-05","TQQQ","buy",10,100), F("2026-03-02","TQQQ","sell",5,120)]);
  ok("FIFO: short-term gain taxed at 35%", relerr(t.years["2026"].st, 100) < 1e-12 && relerr(t.total, 35) < 1e-12);
  t = E.fifoTax([F("2026-01-05","X","buy",10,100), F("2026-02-02","X","buy",10,200), F("2026-03-02","X","sell",10,150)]);
  ok("FIFO: sells the OLDEST lot first (+$500, not average-cost $0)", relerr(t.years["2026"].st, 500) < 1e-12 && t.openLots.X === 10);
  t = E.fifoTax([F("2025-01-02","X","buy",10,100), F("2026-01-02","X","sell",5,130), F("2026-01-05","X","sell",5,130)]);
  ok("FIFO: held exactly one year = short-term; more than a year = long-term", relerr(t.years["2026"].st, 150) < 1e-12 && relerr(t.years["2026"].lt, 150) < 1e-12);
  t = E.fifoTax([F("2024-01-02","L","buy",10,100), F("2026-03-02","S","buy",10,100), F("2026-04-01","S","sell",10,0.1+0*0), F("2026-05-01","L","sell",10,400)].map((x,i)=> i===2 ? {...x, price: 0.01} : x));
  ok("netting: a short-term loss offsets a long-term gain before tax", relerr(t.total, (3000 - 999.9) * 0.15) < 1e-9);
  t = E.fifoTax([F("2025-03-02","X","buy",10,100), F("2025-04-01","X","sell",10,50), F("2025-05-01","X","buy",10,100), F("2026-04-01","X","sell",10,180)]);
  ok("loss carry-forward: 2025 -$500 reduces the 2026 short-term gain", t.years["2025"].tax === 0 && relerr(t.years["2026"].tax, 300 * 0.35) < 1e-9);
  ok("running tax-owed series steps at each sale", t.points.length === 2 && t.points[0].cum === 0 && relerr(t.points[1].cum, 105) < 1e-9);
}

// sameClose timing: 100%TQQQ still == B&H
const scTQ=E.runBacktest(DATA,{...base,enginePct:100,tradingCostBps:0,jepqRouteIncome:false,lookup:[{h:0,f:0},{h:1,f:0}],executeTiming:"sameClose"});
ok("100%TQQQ sameClose == B&H", relerr(scTQ.equity.at(-1),E.buyHold(DATA.tqqq,DATA.dates,scTQ.dates,1e5).at(-1))<1e-9);

console.log("\n"+(fails?fails+" FAILURES":"ALL ENGINE TESTS PASSED"));
process.exit(fails?1:0);
