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
const {execute,validTargets,outcome}=mod.exports;
const target=[{symbol:"TQQQ",weight:1}];

test("Invalid snapshots, outstanding orders, rejected and pending sales",async()=>{
  const cash={equity:1000,cash:1000,account_blocked:false,trading_blocked:false};
  let writes=0;
  async function simulate(acct,positions,orders=[],status="rejected"){
    return execute(async(path,method)=>{
      if(path==="/v2/account")return acct;
      if(path==="/v2/positions")return positions;
      if(path.includes("?"))return orders;
      if(method)writes++;
      return {symbol:positions.length?"SQQQ":"TQQQ",id:"ticket",status};
    },planRebalance,target,0,false,"2026-12-28",async()=>{});
  }
  for(const a of [null,[],[{}]])await assert.rejects(simulate({...cash,cash:0},a));
  await assert.rejects(simulate({...cash,equity:0},[]));
  await assert.rejects(simulate(cash,[],[{id:"manual",symbol:"TQQQ",client_order_id:"other",status:"new"}]));
  assert.throws(()=>validTargets([...target,...target]));
  assert.equal(writes,0);
  assert.equal((await simulate(cash,[])).status,"failed");
  assert.equal((await simulate(cash,[],[],"filled")).status,"review");
  assert.equal((await simulate({...cash,cash:0},[{symbol:"SQQQ",market_value:1000,side:"long"}],[],"new")).status,"partial");
  assert.equal(writes,3);
  let filled=false;
  const complete=await execute(async(path,method)=>{
    if(path==="/v2/account")return {...cash,cash:filled?0:1000};
    if(path==="/v2/positions")return filled?[{symbol:"TQQQ",market_value:1000,side:"long"}]:[];
    if(path.includes("?"))return [];
    if(!method)filled=true;
    return {symbol:"TQQQ",id:"simulated",status:filled?"filled":"accepted"};
  },planRebalance,target,0,false,"2026-12-28",async()=>{});
  assert.equal(complete.status,"filled");
  assert.equal(outcome([{ok:true,status:"accepted"}],1),"submitted");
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
    await setDate("startDate",dates.at(-70));
    assert.deepEqual((await chart())[0],dates.slice(-70));
    await page.click('[data-chart="annual"]');
    assert.equal((await chart())[1].length,lengths.length);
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
