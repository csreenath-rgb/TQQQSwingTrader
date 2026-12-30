import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {buildSync} from "esbuild";
import {Miniflare} from "miniflare";
import {chromium} from "playwright-core";
import {planRebalance} from "../paper-worker/rebalance.mjs";
const load=path=>JSON.parse(readFileSync(path,"utf8"));
const v=load("data/versions.json").versions[0], E=globalThis.Engine;
const bundle=buildSync({entryPoints:["owner/execution.ts"],bundle:true,format:"cjs",write:false}).outputFiles[0].text;
const mod={exports:{}};
Function("module",bundle)(mod);
const {prepare,validTargets,outcome}=mod.exports;
const target=[{symbol:"TQQQ",weight:1}];

test("Invalid snapshots, outstanding orders and submission status",async()=>{
  const cash={equity:1000,cash:1000,account_blocked:false,trading_blocked:false};
  let writes=0;
  async function simulate(acct,positions,orders=[],status="rejected"){
    return prepare(async(path,method)=>{
      if(path==="/v2/account")return acct;
      if(path==="/v2/positions")return positions;
      if(path.includes("?"))return orders;
      if(method)writes++;
      return {symbol:positions.length?"SQQQ":"TQQQ",id:"ticket",status};
    },planRebalance,target,0,false);
  }
  for(const a of [null,[],[{}]])await assert.rejects(simulate({...cash,cash:0},a));
  await assert.rejects(simulate({...cash,equity:0},[]));
  await assert.rejects(simulate(cash,[],[{id:"manual",symbol:"TQQQ",client_order_id:"other",status:"new"}]));
  assert.throws(()=>validTargets([...target,...target]));
  assert.equal(writes,0);
  assert.equal(outcome([{ok:true,status:"accepted"}],1),"submitted");
});

test("Worker rejects a short or invalid signal window and the engine counts daily protection",async()=>{
  const {computeTarget}=await import("../paper-worker/signal.mjs");
  const d=load("data/strategy_data.json"),p={...v.params,smaWindow:250};
  const slice=n=>Object.fromEntries(["dates","tqqq","tqqq_high","tqqq_low","tqqq_close","vix","qqq"].map(k=>[k,d[k].slice(-n)]));
  assert.throws(()=>computeTarget(slice(151),p),/history/);
  assert(Number.isFinite(computeTarget(slice(320),p).sma));
  const invalid=slice(320);invalid.vix[319]=NaN;
  assert.throws(()=>computeTarget(invalid,p),/Invalid signal/);
  for(const detector of [true,false]){
    const q={...v.params,bearShortOnly:false,rebalance:"signal",rebalanceBand:100,whipsaw:detector,whipsawDetector:"either",adxThresh:50,erThresh:1,vixThresh:1,safetySwitch:true};
    const bt=E.runBacktest(d,q);
    const signals=bt.dates.map(day=>E.targetWeights(d.dates.indexOf(day),bt.ind,d,q));
    for(const [stat,flag] of [["vetoDays","vetoed"],["safetyDays","safety"],["whipDays","whip"]])
      assert.equal(bt.stats[stat],signals.filter(s=>s[flag]).length);
    if(!detector)assert(signals.some(s=>s.safety&&s.tlt>0));
  }
});

test("Overnight anchor gap belongs to the pre-trade position, without double counting",()=>{
  const d=load("data/strategy_data.json");
  for(const a of [...Object.values(d),...Object.values(d.anchors)])if(Array.isArray(a)&&a!==d.dates)a.fill(10);
  const p={...v.params,bearShortOnly:false,closeFill:"exact",anchorKey:"jepq",enginePct:50,initialCapital:100,executeTiming:"nextOpen",rebalance:"daily",
    startDate:d.dates.at(-2),endDate:d.dates.at(-1),anchorYield:0,tradingCostBps:0,extraMgmtFeePct:0};
  delete d.anchorOpenRatio;
  const legacy=E.runBacktest(d,p);
  assert.equal(legacy.anchorFallbackDays,1);
  assert.equal(legacy.equity.at(-1),100);
  d.anchorOpenRatio={jepq:{[p.endDate]:2}};
  const gap=E.runBacktest(d,p);
  assert.equal(gap.anchorFallbackDays,0);
  assert(Math.abs(gap.equity.at(-1)-112.5)<1e-8);
  assert.equal(E.runBacktest(d,{...p,executeTiming:"sameClose"}).equity.at(-1),100);
});

test("Exact drift boundary, routed income conservation and benchmark",()=>{
  assert(planRebalance(1000,{TQQQ:950,SQQQ:50},target,{band:.1}).skipped);
  const a={tqqq:1},b={tqqq:.95,sqqq:.05};
  assert.equal(E.targetChange(a,b,{rebalance:"signal",rebalanceBand:10}).changed,false);
  const d=load("data/strategy_data.json");
  const p={...v.params,initialCapital:100000,enginePct:0,rebalance:"daily",jepqRouteIncome:true,anchorYield:10,
    tradingCostBps:0,extraMgmtFeePct:0,accountType:"taxAdvantaged",startDate:d.dates[0],endDate:d.dates.at(-1)};
  for(const arr of [...Object.values(d),...Object.values(d.anchors)])if(Array.isArray(arr)&&arr!==d.dates)arr.fill(10);
  const bt=E.runBacktest(d,p);
  assert(Math.abs(bt.equity.at(-1)-100000)<1e-5);
  assert.match(readFileSync("src/ui.js","utf8"),/mT: E.metrics\(tqqqDisp, bt.dates, benchRet/);
});

test("Worker migrates legacy settings and rejects stale writes and manual requests",async()=>{
  const script=buildSync({entryPoints:["paper-worker/worker.js"],bundle:true,format:"esm",write:false}).outputFiles[0].text;
  let requests=0;
  const mf=new Miniflare({modules:true,script,compatibilityDate:"2024-11-01",d1Databases:["OWNER"],kvNamespaces:["CONFIG"],
    bindings:{ACCESS_TOKEN:"test-only",ALLOW_ORIGIN:"*"},outboundService:()=>{requests++;return new Response("",{status:403})}});
  try{
    const db=await mf.getD1Database("OWNER");
    for(const sql of readFileSync("owner/schema.sql","utf8").split(";"))if(sql.trim())await db.prepare(sql).run();
    const kv=await mf.getKVNamespace("CONFIG");
    const call=(path,body)=>mf.dispatchFetch("https://local.test"+path,{method:body?"POST":"GET",headers:{"x-access-token":"test-only"},body:JSON.stringify(body)});
    assert(!(await call("/config")).ok);
    await kv.put("config",process.env.LIVE_CFG||JSON.stringify({activeStrategy:v,alertStrategies:[v]}));
    const cfg=await (await call("/config")).json();
    assert.equal(cfg.revision,1,JSON.stringify(cfg.error));
    for(const invalid of [{whipsaw:true,whipsawDetector:"unknown"},{wTrend:-1},{lookup:[{h:0,f:0},{h:0,f:1}]}]){
      const activeStrategy={...v,params:{...v.params,...invalid}};
      assert(!(await call("/config",{revision:1,activeStrategy})).ok);
      assert.equal((await (await call("/config")).json()).revision,1);
    }
    const responses=await Promise.all([{alertStrategies:[]},{activeStrategy:cfg.activeStrategy}].map(update=>call("/config",{revision:1,...update})));
    assert.deepEqual(responses.map(x=>x.status).sort(),[200,409]);
    assert.equal((await call("/rebalance",{revision:1,targets:target})).status,409);
    assert.equal(requests,0);
    const code=buildSync({entryPoints:["owner/config.ts"],bundle:true,format:"cjs",write:false}).outputFiles[0].text;
    const config={exports:{}};
    Function("module",code)(config);
    const claim=()=>config.exports.claimSession(db,"2026-12-28",2);
    const attempts=await Promise.allSettled([claim(),claim()]);
    assert.equal(attempts.filter(x=>x.status==="fulfilled").length,1);
    await assert.rejects(config.exports.claimSession(db,"2026-12-29",1));
  }finally{await mf.dispose()}
});

test("existing BIL participates in the volatility reduction exactly once",()=>{
  const base=Object.freeze({tqqq:.42,sqqq:0,tlt:0,jepq:.30,bil:.28,vol:85});
  const capped=E.volatilityAllocation(base,70);
  assert.equal(capped.tqqq,.21);
  assert.equal(capped.bil,.49);
  for(const vol of [39,40,59.99,60,80,80.01]){
    for(const bil of [0,.28,.7]){
      const x=E.volatilityAllocation({...base,vol,bil,tqqq:.7-bil},70);
      assert.equal(x.jepq,.3);
      assert(Math.abs(x.tqqq+x.bil-.7)<1e-10);
      assert(x.bil>=bil-1e-10 && x.bil<=.7+1e-10);
    }
  }
});

test("bear filter and dynamic volatility fully fund every allocation",()=>{
  const data=load("data/strategy_data.json");
  const p={...load("data/comparison_versions.json").find(v=>v.dynamic).params,
    bearShortOnly:true,startDate:"2022-01-03",endDate:"2026-12-28"};
  for(const path of [0,7,14]){
    const r=E.runBacktest(data,p,true,path);
    assert(!r.error,r.error);
    assert(r.rebalEvents.some(t=>t.cashHedge && t.vol>=60));
    for(const t of [...r.rebalEvents,...r.wHist]){
      const weights=[t.tqqq,t.sqqq,t.jepq,t.tlt,t.bil];
      assert(weights.every(w=>w>=0 && w<=1));
      assert(Math.abs(weights.reduce((a,b)=>a+b)-1)<1e-9);
    }
  }
});

test("dynamic comparison keeps 30% anchor and directs risk reductions to BIL",()=>{
  const base={tqqq:.49,sqqq:.21,tlt:0,jepq:.3,bil:0};
  for(const [vol,cap] of [[39,.7],[40,.7],[59.99,.7],[60,.55],[80,.55],[80.01,.35]]){
    const x=E.volatilityAllocation({...base,vol},70);
    assert(Math.abs(x.tqqq+x.sqqq-cap)<1e-10);
    assert.equal(x.jepq,.3);assert(Math.abs(x.bil-(.7-cap))<1e-10);
    assert(Math.abs(x.tqqq/(x.sqqq+x.tqqq)-.7)<1e-10);
  }
});
test("Real chart preserves daily labels, rolling window, annual overlays and invalidation",async()=>{
  const browser=await chromium.launch({channel:"chrome",headless:true});
  try{
    const page=await browser.newPage(), site="https://example.org/";
    await page.route("**/*",route=>{
      const url=route.request().url();
      if(url===site)return route.fulfill({path:process.env.TEST_DASHBOARD||"index.html",contentType:"text/html"});
      if(url.includes("chart.umd.js"))return route.fulfill({path:"node_modules/chart.js/dist/chart.umd.js",headers:{"access-control-allow-origin":"*"}});
      return route.abort();
    });
    await page.goto(site);
    const chart=()=>page.evaluate(()=>{const c=Chart.getChart("mainChart");return [c.data.labels,c.data.datasets.map(x=>x.data.length)]});
    const dates=load("data/strategy_data.json").dates;
    const setDate=async(key,date)=>page.evaluate(([key,date])=>{const el=document.getElementById("c_"+key);el.value=date;el.dispatchEvent(new Event("change"))},[key,date]);
    await setDate("startDate",dates[0]);
    await page.check("#throughLatest");
    const [labels,lengths]=await chart();
    assert(labels.length>800);
    assert.deepEqual(labels,dates.slice(-labels.length));
    assert(lengths.every(n=>n===labels.length));
    const inverse=()=>page.evaluate(()=>Chart.getChart("mainChart").data.datasets.find(x=>x.label==="SQQQ")?.data);
    const prices=load("data/strategy_data.json").sqqq.slice(-labels.length);
    const values=await inverse();
    assert.equal(values.length,labels.length);
    assert(Math.abs(values.at(-1)-values[0]*prices.at(-1)/prices[0])<1e-7);
    assert.equal(await page.locator("#cmpTable th",{hasText:/^SQQQ$/}).count(),1);
    await page.uncheck('[data-cmp="sqqq"]');
    assert.equal(await inverse(),undefined);
    await page.check('[data-cmp="sqqq"]');
    await page.click('[data-chart="drawdown"]');
    assert.deepEqual(await inverse(),E.drawdownSeries(values));
    await page.click('[data-chart="equity"]');
    await setDate("startDate",dates.at(-70));
    assert.deepEqual((await chart())[0],dates.slice(-70));
    await page.click('[data-chart="annual"]');
    assert.equal((await chart())[1].length,lengths.length);
    assert.equal((await inverse()).length,(await chart())[0].length);
    const candidates=load("data/comparison_versions.json");
    const before=await page.evaluate(()=>localStorage.getItem("lrs_state_v4"));
    await page.click("#candidateVersions button");
    assert.equal((await chart())[1].length,lengths.length+3);
    assert.equal(await page.evaluate(()=>localStorage.getItem("lrs_state_v4")),before);
    await page.click('[data-chart="equity"]');
    const colors=await page.evaluate(()=>Chart.getChart("mainChart").data.datasets.map(x=>x.borderColor));
    assert.equal(new Set(colors).size,colors.length);
    const lines=await page.evaluate(()=>Chart.getChart("mainChart").data.datasets.map(x=>[x.label,x.data]));
    for(const v of candidates){
      const p={...v.params,startDate:dates.at(-70),endDate:dates.at(-1)};
      const r=E.runBacktest(load("data/strategy_data.json"),p,v.dynamic);
      assert.deepEqual(lines.find(([name])=>name===v.name)[1],r.equityAT);
      assert.equal(await page.locator('[data-alert="'+v.id+'"],#paperActiveSel option[value="'+v.id+'"]').count(),0);
    }
    await page.click("#candidateVersions button");
    await page.uncheck("#throughLatest");
    await setDate("endDate",dates[1]);
    assert(await page.isDisabled("#btnExportMd"));
    assert(await page.isDisabled("#btnPaperExec"));
    assert(await page.isDisabled("#btnPdf"));
    assert.equal(await page.textContent("#cmpTable"),"");
    await page.check("#throughLatest");
    assert(!(await page.isDisabled("#btnExportMd")));
  }finally{await browser.close()}
});
