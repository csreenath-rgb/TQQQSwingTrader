import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {buildSync} from "esbuild";
import {Miniflare} from "miniflare";
import {chromium} from "playwright-core";
import {planRebalance} from "../paper-worker/rebalance.mjs";

const bundle=(path,format)=>buildSync({entryPoints:[path],format,bundle:true,write:false}).outputFiles[0].text;
const module={exports:{}};
Function("module",bundle("owner/recovery.ts","cjs"))(module);
const {start,resume,tracking}=module.exports;
const meta={session:new Date().toLocaleDateString("en-CA",{timeZone:"America/New_York"}),revision:1,strategy:"Test",trigger:"simulation"};
const target=[{symbol:"TQQQ",weight:1}];
const site="https://example.org/";
async function chrome(job){
  const browser=await chromium.launch({channel:"chrome",headless:true});
  try{
    const p=await browser.newPage();
    await p.addInitScript(()=>{window.Chart=class{destroy(){}update(){}}});
    await p.route("**/*",r=>{
      if(r.request().url()===site)return r.fulfill({path:process.env.TEST_DASHBOARD||"index.html",contentType:"text/html"});
      const url=new URL(r.request().url());
      if(url.hostname!=="mock.workers.dev"||r.request().method()!=="GET")return r.abort();
      const data={"/account":{equity:1000,cash:1000,positions:[]},"/runs":{runs:[job],recovery:job}};
      return r.fulfill({headers:{"access-control-allow-origin":"*"},json:data[url.pathname]||{}});
    });
    await p.goto(site);
    await p.fill("#paperUrl","https://mock.workers.dev");
    await p.fill("#paperToken","simulated");
    await p.click("#btnPaperConnect");
    await p.waitForFunction(()=>document.querySelector("#recoveryTracker").textContent.includes("Waiting for sales"),null,{timeout:5000});
    assert.match(await p.textContent("#recoveryTracker"),/SELL SQQQ.*BUY TQQQ.*waiting/);
  }finally{await browser.close()}
}

test("Durable recovery, concurrency, read-only dashboard and event delivery",async t=>{
  const mf=new Miniflare({modules:true,script:bundle("paper-worker/worker.js","esm"),compatibilityDate:"2024-11-01",
    d1Databases:["OWNER"],kvNamespaces:["CONFIG"],bindings:{ACCESS_TOKEN:"mock"},outboundService:()=>new Response("",{status:403})});
  try{
    const db=await mf.getD1Database("OWNER");
    for(const sql of readFileSync("owner/schema.sql","utf8").split(";"))if(sql.trim())await db.prepare(sql).run();
    async function fixture(){
      for(const table of ["paper_execution","recovery","recovery_events"])await db.prepare("DELETE FROM "+table).run();
      await db.prepare("INSERT OR REPLACE INTO paper_config VALUES(1,1,'{}')").run();
      const f={orders:[],notices:[],closed:false,foreign:false,timeout:false,status:"new",cash:0,qty:{SQQQ:10}};
      f.services={db,planner:planRebalance,notify:async job=>f.notices.push(job.status),
        broker:async(path,method,body)=>{
          if(path==="/v2/clock")return {timestamp:new Date().toISOString(),is_open:!f.closed,next_open:new Date(Date.now()+86400000).toISOString(),next_close:new Date(Date.now()+3600000).toISOString()};
          if(path==="/v2/account")return {equity:f.cash+Object.values(f.qty).reduce((s,q)=>s+q*100,0),cash:f.cash,account_blocked:false,trading_blocked:false};
          if(path==="/v2/positions")return Object.entries(f.qty).map(([symbol,qty])=>({symbol,qty,side:"long",market_value:qty*100}));
          if(path.includes("status=all"))return f.foreign?[{id:"outside"}]:f.orders;
          if(path.includes("status=open"))return f.orders.filter(o=>o.status!=="filled");
          if(method==="POST"){
            const ticket={...body,id:"order-"+f.orders.length,status:f.status,filled_qty:0};
            f.orders.push(ticket);
            if(f.timeout){f.timeout=false;throw Error("lost response")}
            return ticket;
          }
          const found=f.orders.find(x=>path.endsWith("/"+x.id)||path.endsWith("="+x.client_order_id));
          if(!found)throw Error("unknown request "+path);
          return found;
        }};
      f.begin=()=>start(f.services,meta,target,.1,false);
      f.tick=()=>resume({...f.services});
      f.sell=()=>{Object.assign(f.orders[0],{status:"filled",filled_qty:10});f.qty={};f.cash=1050};
      return f;
    }
    await t.test("partial sale waits, simultaneous checks buy once, fresh cash and verified fills",async()=>{
      const f=await fixture();
      await start(f.services,meta,target,.1,true);
      assert.equal(f.orders.length,0);
      const job=await f.begin();
      assert.equal(job.status,"pending-sales");
      await assert.rejects(f.begin());
      assert.equal(f.orders.length,1);
      assert.equal(f.orders[0].qty,10);
      await chrome(job);
      Object.assign(f.orders[0],{status:"partially_filled",filled_qty:3});
      f.qty.SQQQ=7;f.cash=300;
      await f.tick();assert.equal(f.orders.length,1);
      f.sell();await Promise.all([f.tick(),f.tick()]);
      assert.equal(f.orders.length,2);assert.equal(f.orders[1].notional,1050);
      Object.assign(f.orders[1],{status:"partially_filled",filled_qty:2});f.qty.TQQQ=2;f.cash=850;
      await f.tick();
      Object.assign(f.orders[1],{status:"filled",filled_qty:10.5});f.qty.TQQQ=10.5;f.cash=0;
      await f.tick();await f.tick();
      assert.equal(f.orders.length,2);
      assert.deepEqual(f.notices,["pending-sales","pending-buys","filled"]);
      const log=await (await mf.dispatchFetch(site+"runs",{headers:{"x-access-token":"mock"}})).json();
      assert.equal(log.recovery.active,false);
      assert.deepEqual(log.runs.map(x=>x.status),[...f.notices].reverse());
    });
    await t.test("stale revision cannot reserve a session or place a sale",async()=>{
      const f=await fixture();
      await assert.rejects(start(f.services,{...meta,revision:0},target,.1,false));
      assert.equal((await tracking(db)).latest,null);
      assert.equal(f.orders.length,0);
    });
    for(const issue of ["foreign","closed","revision","rejected","unexplained holdings"]){
      await t.test(issue+" blocks purchases",async()=>{
        const f=await fixture();await f.begin();f.sell();
        if(issue==="revision")await db.prepare("UPDATE paper_config SET revision=2").run();
        else if(issue==="rejected")f.orders[0].status="rejected";
        else if(issue==="unexplained holdings")f.qty.JEPQ=1;
        else f[issue]=true;
        for(let i=0;i<3;i++)await f.tick();
        assert.equal(f.orders.length,1);
        assert.equal((await tracking(db)).latest.status,"review");
      });
    }
    await t.test("ambiguous buy is looked up by client ID without retrying submission",async()=>{
      const f=await fixture();await f.begin();f.sell();f.timeout=true;
      await f.tick();await f.tick();await f.tick();
      assert.equal(f.orders.length,2);
      assert.equal((await tracking(db)).latest.results[1].orderId,"order-1");
    });
  }finally{await mf.dispose()}
});
