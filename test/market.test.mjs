import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {chromium} from "playwright-core";
import {buildSync} from "esbuild";
const mod={exports:{}};
Function("module",buildSync({entryPoints:["owner/market.ts"],bundle:true,format:"cjs",write:false}).outputFiles[0].text)(mod);
const {marketView,marketSnapshot}=mod.exports;
const active={name:"Active",params:{executeTiming:"sameClose"}};
const rows=["2026-11-25","2026-11-27","2026-11-30"].map(date=>({date,open:"09:30",close:date.endsWith("27")?"13:00":"16:00"}));
const snapshot=(timestamp,open)=>marketSnapshot({timestamp,is_open:open},rows,timestamp.slice(0,10));
test("exchange holidays, early closes, DST, stale clocks and pending evaluations",()=>{
 const m=snapshot("2026-11-27T16:00:00Z",true);
 const view=(date,runs=[],now=m.now)=>marketView(m,date,active,"2026-11-26T12:00Z",runs,now);
 assert.equal(view("2026-11-25").reason,"");
 assert.match(view("2026-11-24").reason,/required 2026-11-25/);
 assert.match(view(m.previous).next,/11:10.*IST/i);
 assert.match(view(m.previous).pending,/awaiting/);
 const done={session:m.today,status:"filled",strategy:"Active",id:"2026-11-27T15:00:00Z"};
 assert.match(view(m.previous,[done]).pending,/filled/);
 assert.match(view(m.previous,[done]).next,/1 Dec/);
 assert.match(view(m.previous,[{...done,dry:true}]).pending,/awaiting/);
 assert.match(view(m.previous,[],m.now+95000).market,/unavailable/);
 const holiday=snapshot("2026-11-26T15:00:00Z",false);
 assert.match(marketView(holiday,holiday.previous,{...active,params:{}},null,[],holiday.now).next,/6:30.*IST/i);
 const summer=marketSnapshot({timestamp:"2026-07-02T15:00Z",is_open:true},["01","02"].map(d=>({date:"2026-07-"+d,open:"09:30",close:"16:00"})),"2026-07-02");
 assert.equal(summer.sessions[0].close,Date.parse("2026-07-02T20:00Z"));
});
test("authenticated clock endpoint reads only broker clock and calendar",async()=>{
 const w={exports:{}},calls=[];
 const now=new Date();
 const mock=async (url,o)=>{
   calls.push([new URL(url).pathname,o.method]);
   return Response.json(url.endsWith("/clock")?{is_open:false,timestamp:now.toISOString()}:
     [-4,0,1].map(i=>({date:new Date(+now+i*86400000).toLocaleDateString("en-CA",{timeZone:"America/New_York"}),open:"09:30",close:"16:00"})));
 };
 Function("module","fetch",buildSync({entryPoints:["paper-worker/worker.js"],bundle:true,format:"cjs",write:false}).outputFiles[0].text)(w,mock);
 const read=token=>w.exports.default.fetch(new Request("https://example.org/market-session",{headers:{"x-access-token":token}}),{ACCESS_TOKEN:"test"});
 assert.equal((await read("bad")).status,403);
 const r=await read("test");
 assert.equal(r.status,200);assert.equal((await r.json()).open,false);
 assert.deepEqual(calls,[["/v2/clock","GET"],["/v2/calendar","GET"]]);
});
test("selection stages locally, explicit save works while closed and confirmation rechecks clock",async t=>{
 const browser=await chromium.launch({channel:"chrome",headless:true});t.after(()=>browser.close());
 const page=await browser.newPage();
 const errors=[],writes=[];
 page.on("pageerror",e=>errors.push(e.message));
 const v=JSON.parse(readFileSync("data/versions.json")).versions[0];
 let config={revision:1,activeStrategy:{...v,name:"Previous",id:"v99999"}},open=false,stale=false;
 await page.route("**/*",r=>{
  const u=new URL(r.request().url());
  if(u.hostname==="example.org")return r.fulfill({path:process.env.TEST_DASHBOARD||"index.html",contentType:"text/html"});
  if(u.pathname.endsWith("chart.umd.js"))return r.fulfill({path:"node_modules/chart.js/dist/chart.umd.js",headers:{"access-control-allow-origin":"*"}});
  if(u.hostname!=="mock.workers.dev")return r.abort();
  if(r.request().method()!=="GET"){
    writes.push(u.pathname);
    if(u.pathname!=="/config")return r.abort();
    config={...r.request().postDataJSON(),revision:2,activeSince:new Date().toISOString()};
  }
  const now=Date.now();
  const clock={now,open,previous:stale?"2011-01-03":JSON.parse(readFileSync("data/strategy_data.json")).dates.at(-1),today:"2026-12-30",
   sessions:[{date:"2026-12-30",open:open?now-60000:now+60000,close:now+3600000}]};
  const data={"/config":config,"/market-session":clock,"/account":{cash:1000,equity:1000,positions:[],history:{timestamp:[],equity:[]}},"/dividends":{distributions:[],credited:[]},"/runs":{runs:[]},"/fills":{complete:true,fills:[]}};
  return r.fulfill({headers:{"access-control-allow-origin":"*"},json:data[u.pathname]||{}});
 });
 await page.goto("https://example.org/");
 await page.fill("#paperUrl","https://mock.workers.dev");await page.fill("#paperToken","mock");
 const connect=async pattern=>{
   await page.click("#btnPaperConnect");
   await page.waitForFunction(s=>document.getElementById("paperMarket").textContent.includes(s)&&document.getElementById("paperConfirmed").textContent.includes("Confirmed"),pattern,{timeout:7000});
 };
 await connect("closed");
 await page.selectOption("#paperActiveSel",v.id);
 assert.deepEqual(writes,[]);
 assert.match(await page.textContent("#paperConfirmed"),/Previous/);
 assert.match(await page.textContent("#paperPending"),/Unsaved/);
 assert(await page.isDisabled("#btnPaperExec"));
 await page.click("#btnPaperSave");
 await page.waitForFunction(()=>document.getElementById("paperPending").textContent.includes("awaiting"),null,{timeout:5000});
 assert((await page.textContent("#paperConfirmed")).includes(v.name));
 assert.match(await page.textContent("#paperNext"),/IST/);
 open=true;stale=true;await connect("open");
 assert.match(await page.textContent("#paperBlock"),/required/);
 assert(await page.isDisabled("#btnPaperExec"));
 stale=false;await connect("open");
 await page.waitForSelector("#btnPaperExec:enabled",{timeout:4000});
 page.once("dialog",async d=>{open=false;await d.accept()});
 await page.click("#btnPaperExec");
 await page.waitForFunction(()=>document.getElementById("paperMarket").textContent.includes("closed"),null,{timeout:6000});
 assert.deepEqual(writes,["/config"]);assert.deepEqual(errors,[]);
});
