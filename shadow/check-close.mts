import assert from "node:assert/strict";
import {appendFileSync} from "node:fs";
import {chromium} from "playwright-core";
import type {Close,Plan} from "./model.ts";

import calendar from "./calendar.json" with {type:"json"};
const date=process.argv[2];
const forward=date>="2026-12-29";
const mode=forward?"forward":"replay";
const end=(calendar as Record<string,number>)[date];
assert(end && Date.now()/1000>=end+3600,"Session is not settled");
function stage(name:string){
 if(process.env.GITHUB_OUTPUT)appendFileSync(process.env.GITHUB_OUTPUT,"stage="+name+"\n");
}
stage("ledger completeness and scheduler health");
const host="https://tqqq-shadow-ledger.csreenath-rgb.workers.dev";
async function read(path:string){
 const r=await fetch(host+path,{redirect:"error",signal:AbortSignal.timeout(45000)});
 assert(r.ok,path+" returned "+r.status);
 return r.json();
}
type Feed= {launch:string,expected:string,last:{stage:number,session:string},days:Close[],status:{issue:string|null,checked:string},plan:Plan,next:string|null};
const feed=await read("/history") as Feed;
let cursor=feed.next;
while(cursor){
 assert(cursor===feed.days.at(-1)?.date);
 const page=await read("/history?series=6&after="+encodeURIComponent(cursor)) as Feed;
 assert(!page.next||page.next>cursor);
 feed.days.push(...page.days);
 cursor=page.next;
}
assert.equal(feed.launch,"2026-12-29");
assert.equal(feed.expected,date);

assert.equal(feed.last.session,date);
assert.equal(feed.last.stage,3);
assert.equal(feed.status.issue,null);
const checked=Date.parse(feed.status.checked);
assert(checked>=end*1000+3600000 && checked<=Date.now()+60000);
if(forward && Date.now()/1000<end+7200)assert(checked>=Date.now()-20*60000);
const days=feed.days.filter(d=>d.date>=feed.launch);
assert.deepEqual(days.map(d=>d.date),Object.keys(calendar).filter(k=>k>=feed.launch&&k<=date));
stage("portfolio balances, timestamps and QQQ");
const d=feed.days.at(-1)!;
assert.equal(d.date,date);
assert.equal(d.at,end);
assert.equal(feed.plan.date,date);
assert.equal(feed.plan.at,d.at-900);
assert(d.observed>=d.at+3600);
assert.deepEqual(d.accounts.map(a=>a.id),["ref85","balanced70","vol70","bear85","bear70","bearVol70"]);
const near=(x:number,y:number)=>assert(Number.isFinite(x)&&Math.abs(x-y)<0.01);
for(const a of d.accounts){
 const symbols=Object.keys(a.qty) as (keyof typeof a.qty)[];
 assert(a.value>0&&a.cash>=0);
 near(a.value,a.cash+symbols.reduce((s,k)=>s+a.qty[k]*d.quotes[k],0));
 if(date===feed.launch){
   near(a.cash+a.trades.reduce((s,t)=>s+t.shares*t.price+t.cost,0),100000);
   for(const k of symbols)near(a.qty[k],a.trades.filter(t=>t.symbol===k).reduce((s,t)=>s+t.shares,0));
 }
}
assert(d.qqq>0);
near(d.qqq,d.indexUnits*d.quotes.QQQ);
stage("market price replay");
assert.deepEqual(await read("/verify"),{date,verified:true});
stage("hosted dashboard and chart balances");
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
