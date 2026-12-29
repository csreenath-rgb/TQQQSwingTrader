import assert from "node:assert/strict";
import {appendFileSync} from "node:fs";
import {chromium} from "playwright-core";
import type {Close,Plan} from "./model.ts";

const mode=process.argv[2];
assert(mode==="rehearsal"||mode==="forward");
const forward=mode==="forward";
const date=forward?"2026-12-29":"2026-12-28";
const host="https://tqqq-shadow-ledger.csreenath-rgb.workers.dev";
async function read(path:string){
 const r=await fetch(host+path,{redirect:"error",signal:AbortSignal.timeout(45000)});
 assert(r.ok,path+" returned "+r.status);
 return r.json();
}
const feed=await read("/history") as {launch:string,expected:string,last:{stage:number,session:string},days:Close[],status:{issue:string|null,checked:string},plan:Plan,next:string|null};
assert.equal(feed.launch,"2026-12-29");
assert.equal(feed.expected,date);
assert.equal(feed.next,null);
assert.equal(feed.last.session,date);
assert.equal(feed.last.stage,3);
assert.equal(feed.status.issue,null);
const checked=Date.parse(feed.status.checked);
assert(checked>=Date.now()-20*60000 && checked<=Date.now()+60000);
const days=feed.days.filter(d=>d.date>=feed.launch);
assert.equal(days.length,forward?1:0);
const d=feed.days.at(-1)!;
assert.equal(d.date,date);
assert.equal(d.at,Date.parse(date+"T21:00:00Z")/1000);
assert.equal(feed.plan.date,date);
assert.equal(feed.plan.at,d.at-900);
assert(d.observed>=d.at+3600);
assert.deepEqual(d.accounts.map(a=>a.id),["ref85","balanced70","vol70"]);
const near=(x:number,y:number)=>assert(Number.isFinite(x)&&Math.abs(x-y)<0.01);
for(const a of d.accounts){
 const symbols=Object.keys(a.qty) as (keyof typeof a.qty)[];
 assert(a.value>0&&a.cash>=0);
 near(a.value,a.cash+symbols.reduce((s,k)=>s+a.qty[k]*d.quotes[k],0));
 if(forward){
   near(a.cash+a.trades.reduce((s,t)=>s+t.shares*t.price+t.cost,0),100000);
   for(const k of symbols)near(a.qty[k],a.trades.filter(t=>t.symbol===k).reduce((s,t)=>s+t.shares,0));
 }
}
assert(d.qqq>0);
near(d.qqq,d.indexUnits*d.quotes.QQQ);
assert.deepEqual(await read("/verify"),{date,verified:true});
const browser=await chromium.launch({channel:"chrome",headless:true});
try{
 const page=await browser.newPage({serviceWorkers:"block"});
 await page.route("**/*",r=>{
   const u=new URL(r.request().url());
   return r.request().method()==="GET"&&["https://csreenath-rgb.github.io","https://cdn.jsdelivr.net",host].includes(u.origin)?r.continue():r.abort();
 });
 await page.goto("https://csreenath-rgb.github.io/TQQQSwingTrader/#shadow");
 await page.locator("#shadowStatus").filter({hasText:"Up to date"}).waitFor();
 if(!forward)await page.selectOption("#shadowMode","replay");
 assert((await page.innerText("#shadowStatus")).includes("Last close "+date));
 const values=await page.evaluate(()=>{
   const chart=(window as unknown as {Chart:{getChart(id:string):{data:{datasets:{data:number[]}[]}}}}).Chart;
   return chart.getChart("shadowChart").data.datasets.map(s=>s.data.at(-1));
 });
 assert.deepEqual(values,[...d.accounts.map(a=>a.value),d.qqq]);
 const report=["## "+mode+" verified for "+date,...d.accounts.map(a=>a.id+" "+a.value.toFixed(2)),"QQQ "+d.qqq.toFixed(2),"Public dashboard and Worker replay agree. Private Alpaca history excluded."].join("\n\n")+"\n";
 console.log(report);
 if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,report);
}finally{await browser.close()}
