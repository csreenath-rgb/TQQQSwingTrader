import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {buildSync} from "esbuild";
import {chromium} from "playwright-core";
import E from "../src/engine.js";
import {extendHistory,computeTarget,patchToday,buildSeries,seriesFromDataset} from "../paper-worker/signal.mjs";
const load=name=>JSON.parse(readFileSync("data/"+name+".json","utf8"));
const v=load("versions").versions[0], d=load("strategy_data");
test("extra morning checks only look up existing plans",async()=>{
  const m={exports:{}},tasks=[],calls=[];
  Function("module","fetch",buildSync({entryPoints:["paper-worker/worker.js"],bundle:true,format:"cjs",write:false}).outputFiles[0].text)(m,async()=>{calls.push("unexpected broker request")});
  const env={OWNER:{prepare(sql){calls.push(sql);return {bind:()=>({all:async()=>({results:[]})})}}}};
  const cron=readFileSync("paper-worker/wrangler.toml","utf8").match(/^crons = (.*)$/m);
  const trigger=JSON.parse(cron[1]).find(x=>x.startsWith("*/5"));
  assert.match(trigger,/13-20/);
  await m.exports.default.scheduled({cron:trigger,scheduledTime:Date.parse("2026-12-28T14:35Z")},env,{waitUntil:task=>tasks.push(task)});
  await Promise.all(tasks);
  assert.equal(calls.length,1);assert.match(calls[0],/FROM recovery WHERE active=1/);
});
test("recursive signal stays identical when the current session arrives separately",()=>{
  const end=d.dates.indexOf("2026-09-08"),p={...v.params,whipsaw:true,whipsawDetector:"adx",adxWindow:50,adxThresh:10};
  const base=seriesFromDataset(d,d.dates[end]),full=seriesFromDataset(d,d.dates[end+1]);
  const tail=Object.fromEntries(Object.entries(full).map(([k,a])=>[k,a.slice(-320)]));
  const expected=computeTarget(full,p),actual=computeTarget(extendHistory(base,tail),p);
  assert.equal(actual.whip,expected.whip);
  assert(Math.abs(expected.adx-actual.adx)<1e-6);
  assert.equal(actual.tlt,expected.tlt);
  assert.throws(()=>computeTarget({...tail,tqqq_high:tail.tqqq_low.map(x=>x/2)},p),/range/);
  assert.throws(()=>buildSeries({adj:{a:10},close:{a:10},high:{a:9},low:{a:8}},{adj:{a:20}},"b"),/range/);
});
test("distribution adjustment is not applied twice",()=>{
  for(const live of [false,true]){
    const day="2026-09-08",prev="2026-09-04";
    const bars={adj:{[prev]:99,[day]:99},close:{[prev]:100,[day]:99},high:{},low:{}};
    const meta=live?{regularMarketPrice:99,regularMarketTime:Date.parse(day+"T18:00Z")/1000}:{};
    assert.equal(patchToday(bars,meta,day,prev).adj[day],99);
  }
});
test("simulated purchases pay fees and anniversary matches actual lots",()=>{
  const flat=structuredClone(d);
  for(const a of [...Object.values(flat),...Object.values(flat.anchors)])if(Array.isArray(a)&&a!==flat.dates)a.fill(10);
  const q={...v.params,closeFill:"exact",enginePct:0,rebalance:"signal",rebalanceBand:10,initialCapital:100000,
    extraMgmtFeePct:0,anchorYield:10,tradingCostBps:10,jepqRouteIncome:true,startDate:"2026-12-01",endDate:"2026-12-24"};
  const b=E.runBacktest(flat,q);
  assert.equal(b.stats.rebalCount,0);assert.equal(b.stats.sweepCount,b.dates.length-1);
  assert(b.stats.sweepCost>0);assert(Math.abs(b.equity.at(-1)+b.stats.sweepCost-100000)<1e-6);
  for(const day of ["2024-03-01","2024-03-02"]){
    const dates=["2023-03-01",day],eq=[100,110];
    const t=E.fifoTax(dates.map((time,i)=>({time,symbol:"TQQQ",qty:1,price:eq[i],side:i?"sell":"buy"})));
    assert.equal(E.benchmarkShortShare(eq,dates),t.years["2024"].st/10);
  }
});
test("fill history reads opening purchases and refuses partial pages",async()=>{
  const m={exports:{}};let pages=0,limit=40;
  Function("module","fetch",buildSync({entryPoints:["paper-worker/worker.js"],bundle:true,format:"cjs",write:false}).outputFiles[0].text)(m,
    async url=>{
      assert.match(url,/after=1970-01-01/);
      const page=pages++;
      return Response.json(Array.from({length:page>=limit?1:100},(_,i)=>({id:page+"-"+i,transaction_time:"2025-01-02T17:00Z",symbol:"TQQQ",side:"buy",price:100,qty:1})));
    });
  const run=async()=> (await m.exports.default.fetch(new Request("https://mock/fills",{headers:{"x-access-token":"test"}}),
    {ACCESS_TOKEN:"test",ALPACA_BASE:"https://broker.test"})).json();
  const blocked=await run();assert.equal(blocked.complete,false);assert.deepEqual(blocked.fills,[]);
  limit=1;pages=0;const ok=await run();assert.equal(ok.complete,true);assert.equal(ok.fills.length,101);
});
test("activation and missing credits gate paper overlays, extra subscriptions are unconfirmed",async()=>{
  const b=await chromium.launch({channel:"chrome",headless:true});
  try{
    const page=await b.newPage();
    const days=["2026-12-21","2026-12-22","2026-12-23","2026-12-24"];
    let complete=true;
    const distributions=[{symbol:"JEPQ",exDate:days[1],factor:.99}];
    const credited=[{symbol:"JEPQ",date:days[3],amount:-5,type:"DIVFEE"}];
    const config={revision:1,activeStrategy:v,activeSince:"2026-12-22T23:30:00Z",alertStrategies:[v]};
    await page.route("**/*",r=>{
      const u=new URL(r.request().url());
      if(u.hostname==="example.org")return r.fulfill({path:process.env.TEST_DASHBOARD||"index.html",contentType:"text/html"});
      if(u.pathname.endsWith("chart.umd.js"))return r.fulfill({path:"node_modules/chart.js/dist/chart.umd.js",headers:{"access-control-allow-origin":"*"}});
      if(u.hostname!=="mock.workers.dev"||r.request().method()!=="GET")return r.abort();
      const data={"/config":config,"/account":{equity:1000,cash:1000,positions:[],history:{timestamp:days.map(x=>Date.parse(x+"T17:00Z")/1000),equity:[980,990,995,1000],calendar:days.map(date=>({date,close:"16:00"}))}},
        "/fills":{complete:true,fills:[{symbol:"TQQQ",qty:1,time:days[0],side:"buy",price:100}]},
        "/dividends":{since:days[0],distributions,credited:complete?credited:{error:"timeout"}},"/runs":{runs:[]}};
      return r.fulfill({headers:{"access-control-allow-origin":"*"},json:data[u.pathname]||{}});
    });
    await page.goto("https://example.org/");
    await page.fill("#paperUrl","https://mock.workers.dev");await page.fill("#paperToken","test");
    await page.click("#btnPaperConnect");
    const wait=text=>page.waitForFunction(t=>document.querySelector("#paperAccount").textContent.includes(t),text,{timeout:15000});
    await wait("closing baseline");
    assert.match(await page.textContent("#paperAccount"),/2026-12-23 through 2026-12-24 .*closing baseline/);
    await wait("credited 0 of 1");
    credited.push({symbol:"JEPQ",date:days[3],amount:10,type:"DIV"});
    await page.click("#btnPaperConnect");await wait("credited 1 of 1");
    distributions.push({symbol:"JEPQ",exDate:days[2],factor:.99});
    await page.click("#btnPaperConnect");await wait("Overlapping dividend dates");
    assert.match(await page.textContent("#paperAccount"),/credited 0 of 2/);
    complete=false;await page.click("#btnPaperConnect");await wait("Tax estimate unavailable");
    assert.doesNotMatch(await page.textContent("#paperAccount"),/After-tax actual/);
    page.on("dialog",dialog=>dialog.accept("Additional"));
    await page.click("#btnSave");
    await page.waitForFunction(()=>document.querySelector("#alignmentStatus").textContent.includes("live subscriptions"),null,{timeout:8000});
  }finally{await b.close()}
});
