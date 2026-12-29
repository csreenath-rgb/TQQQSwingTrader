import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {chromium} from "playwright-core";
import E from "../src/engine.js";
import {patchToday,buildSeries,validateSessions,toTargets} from "../paper-worker/signal.mjs";

const load=file=>JSON.parse(readFileSync("data/"+file+".json","utf8"));
const d=load("strategy_data"),p={...load("versions").versions[0].params,accountType:"taxable",startDate:"2026-06-18",endDate:"2026-12-10",executeTiming:"sameClose"};

test("the reporting cutoff cannot rewrite prior prices or year-to-date tax",()=>{
  for(const closeFill of ["exact","realistic"]){
    const a=E.runBacktest(d,{...p,closeFill});
    const b=E.runBacktest(d,{...p,closeFill,endDate:"2026-12-24"});
    for(const key of ["equity","equityAT","wHist"])assert.deepEqual(a[key],b[key].slice(0,a.dates.length));
    assert.equal(a.tax.paid,0);assert(a.tax.accrued>0);
    assert(Math.abs(a.equity.at(-1)-a.tax.accrued-a.equityAT.at(-1))<1e-6);
  }
  const prior=E.runBacktest(d,{...p,closeFill:"exact",startDate:"2024-01-01"});
  assert(prior.tax.paid>0);assert.equal(prior.tax.total,prior.tax.paid+prior.tax.accrued);
});

test("near-close decisions cannot see the closing volatility or directional reading",()=>{
  const i=d.dates.indexOf("2026-12-24"),ind=E.signalIndicators(d,p);
  const e=E.lateMoves(d,0)[i],q={...p,whipsaw:true,whipsawDetector:"adx",adxThresh:20};
  const a=E.provisionalTarget(i,e,ind,d,q);
  const changed=structuredClone(d);
  changed.vix[i]=100;ind.adx[i]=0;
  assert.deepEqual(E.provisionalTarget(i,e,ind,changed,q),a);
  assert.equal(a.vix,d.vix[i-1]);assert.equal(a.adx,ind.adx[i-1]);
});

test("incomplete openings or missing anchor cannot silently change returns",()=>{
  const q={...p,executeTiming:"nextOpen"};
  const tlt_open=d.tlt_open.slice();tlt_open[d.dates.indexOf(q.endDate)]=null;
  assert.match(E.runBacktest({...d,tlt_open},q).error,/opening prices/);
  assert.match(E.runBacktest({...d,anchors:{...d.anchors,schd:null}},{...q,anchorKey:"schd"}).error,/fund prices/);
});
test("live quote timestamps alone cannot authorize stale closes",()=>{
  assert.throws(()=>patchToday({},{regularMarketTime:1},"2026-12-24"),/Missing live quote/);
});
test("changing anchor funds counts both legs, merging BIL exposures",()=>{
  const a={tqqq:.7,jepq:.3};
  assert.equal(E.targetChange(a,a,{anchorKey:"jepi"},"jepq").drift,.6);
  assert.equal(E.targetChange({bil:.3},{jepq:.3},{anchorKey:"bil"},"jepq").drift,0);
});
test("a live price cannot disguise either missing range field",()=>{
  const today="2026-12-24",days=d.dates.slice(0,d.dates.indexOf(today)+1).slice(-320);
  for(const key of ["high","low"]){
    const bars=Object.fromEntries(["adj","close","high","low"].map(k=>[k,Object.fromEntries(days.map(day=>[day,100]))]));
    delete bars[key][today];
    patchToday(bars,{regularMarketPrice:100,regularMarketTime:Date.parse(today+"T17:45Z")/1000},today,days.at(-2));
    const s=buildSeries(bars,bars,today+"~");
    assert.deepEqual(s.repairedDates,[today]);assert.throws(()=>validateSessions(s,days,today),/repaired/);
  }
});

test("BIL exposure is split for analytics and merged for execution",()=>{
  const b=E.runBacktest(d,{...p,closeFill:"exact",bearShortOnly:true,anchorKey:"bil",anchorYield:0,rebalance:"daily"});
  const hedged=b.wHist.filter(x=>x.bil>.001||x.sqqq>.001||x.tlt>.001);
  assert.equal(b.stats.pctHedged,hedged.length/b.dates.length);
  assert(b.wHist.some(x=>x.bil>.01));
  for(const x of b.wHist)assert(Math.abs(x.tqqq+x.tlt+x.sqqq+x.jepq+x.bil-1)<1e-9);
  for(const x of b.rebalEvents)assert.equal(toTargets(x,"bil").filter(o=>o.symbol==="BIL").length,1);
  assert.equal(E.targetChange({tqqq:.7,sqqq:.3},{tqqq:.64996,sqqq:.35004},{rebalance:"signal",rebalanceBand:10}).changed,true);
});

test("invalid edits clear output without replacing stored controls and reports describe FIFO",async()=>{
  const browser=await chromium.launch({channel:"chrome",headless:true});
  try{
    const page=await browser.newPage();
    await page.route("**/*",r=>{
      const url=new URL(r.request().url());
      if(url.hostname==="example.org")return r.fulfill({path:process.env.TEST_DASHBOARD||"index.html",contentType:"text/html"});
      if(url.pathname.endsWith("chart.umd.js"))return r.fulfill({path:"node_modules/chart.js/dist/chart.umd.js",headers:{"access-control-allow-origin":"*"}});
      return r.abort();
    });
    await page.goto("https://example.org/");
    await page.click("[data-load]");
    const stored=()=>page.evaluate(()=>localStorage.getItem("lrs_state_v4"));
    for(const [key,value] of [["smaWindow","20.5"],["smaWindow","0"],["initialCapital","0"],["volWindow",""]]){
      const field=page.locator("#c_"+key),old=await field.inputValue(),saved=await stored();
      await field.fill(value);await field.dispatchEvent("change");
      assert.match(await page.textContent("#runStamp"),/Error/);
      for(const id of ["btnSave","btnUpdate","btnExportMd","btnPaperExec","paperActiveSel"])assert(await page.isDisabled("#"+id));
      assert.equal(await page.textContent("#sigBreak"),"");assert.equal(await stored(),saved);
      await field.fill(old);await field.dispatchEvent("change");assert(await page.isEnabled("#btnExportMd"));
    }
    await page.check("#c_bearShortOnly");await page.selectOption("#c_anchorKey","bil");
    await page.selectOption("#c_rebalance","daily");await page.click('[data-chart="alloc"]');
    const labels=await page.evaluate(()=>Chart.getChart("mainChart").data.datasets.map(x=>x.label));
    assert(labels.includes("BIL anchor")&&labels.includes("BIL hedge"));
    assert.match(await page.textContent("#summary"),/Existing shorts can remain/);
    const result=page.waitForEvent("download");await page.click("#btnExportMd");
    const md=readFileSync(await (await result).path(),"utf8");
    assert.match(md,/first-in, first-out/i);assert.doesNotMatch(md,/average-cost/);
  }finally{await browser.close()}
});
