import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {buildSync} from "esbuild";
import {chromium} from "playwright-core";
import {Miniflare} from "miniflare";
function load(name){
 const mod={exports:{}};
 Function("module",buildSync({entryPoints:["shadow/"+name+".ts"],bundle:true,format:"cjs",write:false}).outputFiles[0].text)(mod);
 return mod.exports;
}
const M=load("model"),W=load("worker"),Q=load("market");
const book=Object.fromEntries(M.symbols.map(s=>[s,100]));
const events=Object.fromEntries(M.symbols.map(s=>[s,{split:1,dividend:0}]));
function source(date,now){
 const end=Q.closes[date];
 return {plan:async()=>({date,observed:now,at:end-900,price:100,vix:20,versions:M.versions,
   signals:M.signals(Array.from({length:221},(_,i)=>100+Math.sin(i)*.3),20,Array(221).fill(100))}),
   fill:async()=>({quotes:book,events,at:end-600}),close:async()=>book};
}
async function dbFor(t){
 const mf=new Miniflare({modules:true,script:"export default {}",d1Databases:["LEDGER"]});
 t.after(()=>mf.dispose());
 const db=await mf.getD1Database("LEDGER");
 for(const q of readFileSync("shadow/schema.sql","utf8").split(";"))if(q.trim())await db.prepare(q).run();
 return db;
}
test("six independent candidates respect the QQQ threshold and volatility cap",()=>{
 const h=Array.from({length:221},(_,i)=>100+(i%2)*10);
 const q=Array(221).fill(100);
 const above=M.signals(h,20,q),below=M.signals(h,20,[...q.slice(1),99]);
 assert.equal(above.length,6);
 assert.throws(()=>M.signals(h,20,q.slice(1)));
 assert.throws(()=>M.signals(h,20,[...q.slice(1),NaN]));
 for(let k=0;k<3;k++){
   assert.deepEqual(below[k].target,below[k+3].target);
   assert.deepEqual(above[k].target,below[k].target);
   assert(above[k].target.SQQQ>0);
   const t=above[k+3].target;
   assert.equal(t.SQQQ,0);
   assert(Math.abs(t.BIL-above[k].target.BIL-above[k].target.SQQQ)<1e-9);
   assert(Math.abs(Object.values(t).reduce((a,b)=>a+b)-1)<1e-9);
 }
 assert.deepEqual(M.versions.slice(3).map(v=>[v.params.enginePct,v.params.rebalanceBand,v.dynamic]),[[85,10,false],[70,5,false],[70,5,true]]);
});
test("isolated shadow accounting, splits, distributions, cost basis and missing prices",async()=>{
 const p=await source("2026-12-22",0).plan();
 const f=M.execute(p,null,book,events,p.at+300,p.at+300);
 const close=M.mark(p.date,f,book,p.at+900,p.at+4500);
 for(const a of close.accounts){
   assert(Math.abs(a.value+a.fees-100000)<1e-6);
   assert.equal(a.rebalances,1);
   assert(a.basis.JEPQ>0);
 }
 const same=M.execute(p,close,book,events,p.at+300,p.at+300);
 assert(same.accounts.every(a=>!a.trades.length));
 const split=M.execute(p,close,{...book,JEPQ:50},{...events,JEPQ:{split:2,dividend:.05}},p.at+300,p.at+300);
 const a=split.accounts[0],before=close.accounts[0];
 assert.equal(a.qty.JEPQ,before.qty.JEPQ*2);assert.equal(a.basis.JEPQ,before.basis.JEPQ);
 assert(Math.abs(a.cash-before.cash-a.qty.JEPQ*.05)<1e-6);
 assert.throws(()=>M.mark(p.date,f,{...book,BIL:0},p.at+900,p.at+4500));
 assert.throws(()=>M.execute(p,null,book,events,p.at,p.at));
 const shock=M.signals(Array.from({length:221},(_,i)=>100+(i%2)*10),20,Array(221).fill(100));
 assert(Math.abs(shock[2].target.BIL-.35)<1e-8);
});
test("concurrent ticks, delayed bars, early close, weekend, recovery, launch reset and GET-only API",async t=>{
 const db=await dbFor(t),end=Q.closes["2026-12-22"];
 const count=async()=>db.prepare("SELECT count(*) AS n FROM shadow_steps").first("n");
 const run=n=>W.advance(db,n,source);
 await run(end-900);assert.equal(await count(),0);
 await Promise.all([run(end-840),run(end-840)]);assert.equal(await count(),1);
 await assert.rejects(W.advance(db,end,(d,n)=>({...source(d,n),fill:async()=>{throw Error("gap")}})));
 assert.equal(await count(),1);
 await run(end);assert.equal(await count(),2);
 await Promise.all([run(end+3600),run(end+3600)]);assert.equal(await count(),3);
 await run(Q.closes["2026-12-23"]+3600);
 const early=Q.closes["2026-12-24"];
 assert.equal(new Date(early*1000).getUTCHours(),18);
 await run(early-840);assert.equal(await count(),7);
 await run(early+86400);await run(early+86400);assert.equal(await count(),9);
 const now=Q.closes["2026-12-29"]+3600;
 await run(now);await run(now);assert.equal(await count(),15);
 const read=method=>W.default.fetch(new Request("https://shadow.test/history",{method}),{LEDGER:db});
 assert.equal((await read("POST")).status,405);
 const {days}=await (await read("GET")).json();
 assert.equal(days.length,5);assert.equal(days[4].accounts.length,6);
 assert(days[4].accounts.every(a=>a.trades.length>0));
 assert.equal(await count(),15);
 // Simulate the immutable launch record from the original tracker.
 await db.prepare("UPDATE shadow_steps SET body=? WHERE session='2026-12-29' AND stage=3")
   .bind(JSON.stringify({...days[4],accounts:days[4].accounts.slice(0,3)})).run();
 const joined=(await (await read("GET")).json()).days[4];
 assert.equal(joined.accounts.length,6);
 assert.deepEqual(joined.accounts.slice(0,3),days[4].accounts.slice(0,3));
 await run(Q.closes["2026-12-30"]+3600);
 const next=(await (await read("GET")).json()).days[5];
 assert.equal(next.accounts.length,6);
 for(const [i,a] of next.accounts.entries())assert(Math.abs(a.value+a.fees-joined.accounts[i].fees-joined.accounts[i].cash-Object.values(joined.accounts[i].qty).reduce((s,n)=>s+100*n,0))<1e-6);
});
test("all chart modes, isolated replay and private GET-only account comparison",async t=>{
 const b=await chromium.launch({channel:"chrome",headless:true});t.after(()=>b.close());
 const page=await b.newPage(),unexpected=[],errors=[];
 page.on("pageerror",e=>errors.push(e.message));
 const dates=["2026-12-22","2026-12-23","2026-12-24","2026-12-28"];
 const days=dates.map((d,k)=>({date:d,qqq:100000+500*k,accounts:M.versions.map((v,i)=>({id:v.id,value:100000+100*k*(1+i),cash:1000+ k*(1+i),weights:{TQQQ:.99,SQQQ:0,TLT:0,JEPQ:0,BIL:0},fees:5,rebalances:1,distributions:0,trades:[]}))}));
 const version=JSON.parse(readFileSync("data/versions.json")).versions[0];
 await page.route("**/*",r=>{
   const u=new URL(r.request().url());
   if(r.request().method()!=="GET"){unexpected.push(u.pathname);return r.abort()}
   if(u.hostname==="example.org")return r.fulfill({path:process.env.TEST_DASHBOARD||"index.html",contentType:"text/html"});
   const headers={"access-control-allow-origin":"*"};
   if(u.pathname.endsWith("chart.umd.js"))return r.fulfill({path:"node_modules/chart.js/dist/chart.umd.js",headers});
   if(u.hostname.startsWith("tqqq-shadow-")){
     if(r.request().headers()["x-access-token"]||r.request().headers()["x-dashboard-session"])unexpected.push("credential leak");
     return r.fulfill({headers,json:{days,launch:"2026-12-29",status:{checked:new Date().toISOString()}}});
   }
   if(u.hostname!=="mock.workers.dev")return r.abort();
   const data={"/config":{revision:1,activeStrategy:version,alertStrategies:[version]},
    "/account":{equity:1020,cash:1020,positions:[],history:{timestamp:dates.map(d=>Date.parse(d+"T17:00Z")/1000),equity:[1000,1010,990,1020]}},
    "/dividends":{distributions:[],credited:[]},"/fills":{complete:true,fills:[]},"/runs":{runs:[]}};
   return r.fulfill({headers,json:data[u.pathname]||{}});
 });
 await page.goto("https://example.org/");
 await page.getByText(/Awaiting first verified close/).first().waitFor({timeout:10000});
 await page.selectOption("#shadowMode","replay");
 const chart=()=>page.evaluate(()=>Chart.getChart("shadowChart").data.datasets.map(d=>d.data));
 assert.equal((await chart()).length,7);
 await page.fill("#paperUrl","https://mock.workers.dev");await page.fill("#paperToken","test");
 await page.click("#btnPaperConnect");
 await page.waitForFunction(()=>document.querySelector("#shadowAccount").textContent.includes("normalized"),null,{timeout:12000});
 assert.deepEqual((await chart()).at(-1),[100000,101000,99000,102000]);
 for(const mode of ["daily","relative","drawdown","roll30","roll60","roll90","allocation"]){
    await page.selectOption("#shadowView",mode);assert.equal((await chart()).length,mode==="allocation"?6:8);
    if(mode==="allocation")for(const v of M.versions){
      await page.selectOption("#shadowCandidate",v.id);
      const values=await chart();
      assert.equal(values.at(-1)[0],1);
      assert.equal(values.reduce((s,a)=>s+a.at(-1),0),100);
    }
 }
 await page.selectOption("#shadowRange","custom");await page.fill("#shadowStart","2026-12-24");await page.locator("#shadowStart").dispatchEvent("change");
 assert.equal((await chart())[0].length,2);
 await page.selectOption("#shadowMode","forward");assert.equal(await page.textContent("#shadowTable"),"");
 assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);
});
test("historical replay uses no brokerage or non-GET network calls",{skip:!process.env.REPLAY_SHADOW},async t=>{
 const db=await dbFor(t);
 const now=Math.floor(Date.now()/1000);
 for(let i=0;i<4;i++)await W.advance(db,now,(date,n)=>Q.market(date,n,(url,init)=>{
   assert.match(url,/^https:\/\/query[12]\.finance\.yahoo\.com\//);
   assert.equal(init.method??"GET","GET");return fetch(url,init);
 }));
 const rows=(await db.prepare("SELECT * FROM shadow_steps ORDER BY session,stage").all()).results;
 assert.equal(rows.length,12);
 for(const r of rows.filter(x=>x.stage===3))console.log(r.session,JSON.parse(r.body).accounts.map(a=>a.value.toFixed(2)));
});
