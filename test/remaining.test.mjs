import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {buildSync} from "esbuild";
import {Miniflare} from "miniflare";
import {chromium} from "playwright-core";
import E from "../src/engine.js";
import {validateSessions} from "../paper-worker/signal.mjs";
const load=p=>JSON.parse(readFileSync(p,"utf8"));
const v=load("data/versions.json").versions[0],tail=load("data/signal_tail.json");
test("complete session sequence including repaired bars",()=>{
  const dates=tail.dates;
  validateSessions(tail,dates,dates.at(-1));
  assert.throws(()=>validateSessions({dates:dates.filter((_,i)=>i!==300)},dates,dates.at(-1)));
  assert.throws(()=>validateSessions({...tail,repairedDates:[dates[299]]},dates,dates.at(-1)));
});
test("annual tax debits, idle evaluations, gain classification and recovery",()=>{
  const d=load("data/strategy_data.json");
  for(const arr of [...Object.values(d),...Object.values(d.anchors)])if(Array.isArray(arr)&&arr!==d.dates)arr.fill(10);
  const p={...v.params,initialCapital:100000,enginePct:0,rebalance:"daily",jepqRouteIncome:false,anchorYield:10,
    tradingCostBps:0,extraMgmtFeePct:0,accountType:"taxable",incomeRate:35,startDate:"2024-01-01",endDate:"2025-12-31"};
  const bt=E.runBacktest(d,p);
  assert(bt.tax.total>0 && Math.abs(bt.tax.total+bt.equityAT.at(-1)-100000)<1e-5);
  assert(bt.stats.evaluations>400);assert.equal(bt.stats.rebalCount,0);
  const dates=d.dates.slice(-4);
  assert.equal(E.benchmarkShortShare([100,101],dates),1);
  assert.equal(E.benchmarkShortShare([100,101],d.dates),0);
  assert.equal(E.benchmarkShortShare([100,99],dates),null);
  const m=end=>E.metrics([100,80,90,end],dates,null,p);
  assert.equal(m(100).ddTroughDate,dates[1]);assert.equal(m(100).ddRecoveryDate,dates[3]);assert.equal(m(99).ddRecoveryDate,null);
});
test("atomic checkpoints, independent same-name alerts and bad windows",async()=>{
  const mf=new Miniflare({modules:true,script:"export default {}",d1Databases:["OWNER"],kvNamespaces:["CONFIG"]});
  try{
    const db=await mf.getD1Database("OWNER");
    for(const sql of readFileSync("owner/schema.sql","utf8").split(";"))if(sql.trim())await db.prepare(sql).run();
    function bundle(path){
      const mod={exports:{}};
      Function("module","fetch",buildSync({entryPoints:[path],bundle:true,format:"cjs",write:false}).outputFiles[0].text)(mod,async(url,opt)=>{
        assert.equal(opt?.method||"GET","GET");
        if(url.includes("/calendar?"))return Response.json(tail.dates.map(date=>({date})));
        return url==="mock"?Response.json(load("data/strategy_data.json")):new Response("",{status:503});
      });
      return mod.exports;
    }
    const q=bundle("owner/alertQueue.ts");
    assert(await q.enqueue(db,0,{strategies:{}},[{id:"test"}]));
    await assert.rejects(q.enqueue(db,1,{},[{id:"test"}]));
    assert.equal((await q.checkpoint(db)).revision,1);
    assert.equal(await q.enqueue(db,0,{},[{id:"old"}]),false);
    assert.equal((await q.queuedAlerts(db)).length,1);
    const alertStrategies=[1,2,3].map(i=>({...v,id:"v"+i,alert:true,params:{...v.params,smaWindow:i===3?500:50}}));
    alertStrategies.push({params:null});
    await db.prepare("INSERT INTO paper_config VALUES(1,1,?)").bind(JSON.stringify({alertStrategies})).run();
    const result=await bundle("paper-worker/worker.js").signalAlerts({OWNER:db,CONFIG:await mf.getKVNamespace("CONFIG"),DATA_URL:"mock"},{now:tail.dates.at(-1)+"T22:00:00Z",dry:true});
    assert.equal(result.status,"partial",JSON.stringify(result));
    assert.deepEqual(result.messages.map(x=>x.id),["v1","v2"]);assert.equal(result.failures.length,2);
  }finally{await mf.dispose()}
});
test("account errors name the cause",async()=>{
const b=await chromium.launch({channel:"chrome",headless:true});
try{
 const page=await b.newPage();let reply={status:403,json:{error:"unauthorized"}};
 await page.route("**/*",r=>{
  const u=new URL(r.request().url());
  if(u.hostname==="example.org")return r.fulfill({path:process.env.TEST_DASHBOARD||"index.html",contentType:"text/html"});
  if(u.hostname!=="mock.workers.dev")return r.abort();
  return r.fulfill({headers:{"access-control-allow-origin":"*","access-control-allow-headers":"*"},...reply});
 });
 await page.goto("https://example.org/");await page.fill("#paperUrl","https://mock.workers.dev");
 const connect=async(token,expected)=>{
  await page.fill("#paperToken",token);await page.click("#btnPaperConnect");
  await page.waitForFunction(x=>document.querySelector("#paperStatus").textContent.includes(x),expected,{timeout:4000});
 };
 await connect("","Signed out. Sign in with your passkey");
 await connect("simulated","rejected this access token");
 reply={status:500,json:{error:"Alpaca 401 on /v2/account: <b>bad key</b>"}};
 await connect("simulated","Account refresh failed: Alpaca 401 on /v2/account: <b>bad key</b>. Previous values may be stale.");
}finally{await b.close()}
});
test("Worker selection, discrepancies, failed orders and incomplete dividends",async()=>{
const b=await chromium.launch({channel:"chrome",headless:true});
try{const page=await b.newPage();let orders=0,n=0,errors=[];
page.on("pageerror",e=>errors.push(e.message));
await page.route("**/*",r=>{
 const u=new URL(r.request().url());
 if(u.hostname==="example.org")return r.fulfill({path:process.env.TEST_DASHBOARD||"index.html",contentType:"text/html"});
 if(u.pathname.endsWith("chart.umd.js"))return r.fulfill({path:"node_modules/chart.js/dist/chart.umd.js",headers:{"access-control-allow-origin":"*"}});
 if(u.hostname!=="mock.workers.dev"||r.request().method()!=="GET")return r.abort();
 if(u.pathname==="/config")n++;
 const data={"/config":{revision:1,activeStrategy:v,alertStrategies:[v]},"/account":{equity:1000,cash:1000,positions:[],history:{timestamp:[1797944400,1798030800,1798117200],equity:[990,995,1000]}},"/dividends":{distributions:[{error:"missing"}],credited:[]},"/orders":u.pathname==="/orders"&&orders++?{}:{orders:[{symbol:"JEPQ",status:"filled"}]},"/runs":{runs:[]}};
 return r.fulfill({headers:{"access-control-allow-origin":"*"},json:data[u.pathname]||{}});
});
await page.goto("https://example.org/");
await page.fill("#paperUrl","https://mock.workers.dev");await page.fill("#paperToken","simulated");await page.click("#btnPaperConnect");
await page.waitForSelector("#paperActiveSel option[value='__worker']",{state:"attached",timeout:4000});

await page.waitForFunction(()=>document.body.textContent.includes("Comparisons suspended"),null,{timeout:5000});
await page.click("#btnPaperHistory");await page.waitForFunction(()=>document.querySelector("#paperHistory").textContent.includes("filled"),null,{timeout:4000});
await page.click("#btnPaperHistory");await page.click("#btnPaperHistory");
await page.waitForFunction(()=>document.querySelector("#paperHistory").textContent.includes("Last verified"),null,{timeout:4000});
await page.click("[data-load]");assert.equal(await page.inputValue("#paperActiveSel"),"__worker");
await page.fill("#c_smaWindow","21");await page.locator("#c_smaWindow").dispatchEvent("change");await page.click("#btnUpdate");
assert.equal(await page.getAttribute("#alignmentStatus","data-level"),"warning");
await page.waitForTimeout(450);const before=n;
await page.click("[data-del]");await page.waitForTimeout(700);assert.equal(n,before+1);assert.deepEqual(errors,[]);
}finally{await b.close()}
});
