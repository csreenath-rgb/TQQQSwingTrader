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
    let account=1000;
    await p.addInitScript(()=>{
      const interval=window.setInterval.bind(window);
      window.setInterval=(fn,ms,...args)=>{if(ms===60000)window.pollRecovery=fn;return interval(fn,ms,...args)};
      window.Chart=class{destroy(){}update(){}}});
    await p.route("**/*",r=>{
      if(r.request().url()===site)return r.fulfill({path:process.env.TEST_DASHBOARD||"index.html",contentType:"text/html"});
      const url=new URL(r.request().url());
      if(url.hostname!=="mock.workers.dev"||r.request().method()!=="GET")return r.abort();
      const data={"/account":{equity:account,cash:account,positions:[]},"/runs":{runs:[job],recovery:job}};
      return r.fulfill({headers:{"access-control-allow-origin":"*"},json:data[url.pathname]||{}});
    });
    await p.goto(site);
    await p.fill("#paperUrl","https://mock.workers.dev");
    await p.fill("#paperToken","simulated");
    await p.click("#btnPaperConnect");
    await p.waitForFunction(()=>document.querySelector("#recoveryTracker").textContent.includes("Waiting for sales"),null,{timeout:5000});
    assert.match(await p.textContent("#recoveryTracker"),/SELL SQQQ.*BUY TQQQ.*waiting/);
    await p.waitForFunction(()=>document.querySelector("#paperAccount").innerText.includes("Account snapshot"));
    await p.click('[data-chart="alloc"]');
    assert.match(await p.textContent("#chartNote"),/whipsaw.*VIX/);
    assert.equal(await p.inputValue('[data-lk="1"][data-f="f"]'),"21.43");
    await p.waitForFunction(()=>document.querySelector("#paperStatus").innerText.includes("Connected"));
    account=1234;
    job.results[0].filled=1;
    await p.evaluate(()=>window.pollRecovery());
    await p.waitForFunction(()=>document.querySelector("#paperAccount").textContent.includes("1,234"),null,{timeout:5000});
    await p.reload();
    assert.equal(await p.inputValue('[data-lk="1"][data-f="f"]'),"21.43");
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
    await t.test("newer canceled history or missing open ticket blocks sibling sale",async()=>{
      for(const canceled of [true,false]){
        const f=await fixture();f.qty={SQQQ:10,JEPQ:10};
        const broker=f.services.broker;
        f.services.broker=async(...args)=>{
          const r=await broker(...args);
          if(f.orders.length&&args[0].includes("status=open"))return [];
          if(canceled&&f.orders.length&&args[0].includes("status=all"))return [{id:f.orders[0].id,status:"canceled"}];
          return r;
        };
        assert.equal((await f.begin()).status,canceled?"review":"confirming");
        await f.tick();assert.equal(f.orders.length,1);
      }
    });
    await t.test("a checkpoint crossing the closing deadline cannot submit",async()=>{
      const f=await fixture(),broker=f.services.broker,real=Date.now;
      let offset=0;
      f.services.broker=async(...args)=>{
        const r=await broker(...args);
        if(args[0]==="/v2/clock")r.next_close=new Date(real()+20000).toISOString();
        return r;
      };
      f.services.db=new Proxy(db,{get(target,key){
        if(key==="prepare")return sql=>{
          const stmt=db.prepare(sql);
          if(!sql.startsWith("UPDATE recovery SET body=? WHERE"))return stmt;
          return {bind(...args){return {async run(){
            const result=await stmt.bind(...args).run();offset=30000;return result;
          }}}};
        };
        const value=target[key];return typeof value==="function"?value.bind(target):value;
      }});
      Date.now=()=>real()+offset;
      try{assert.equal((await f.begin()).status,"review");assert.equal(f.orders.length,0)}
      finally{Date.now=real}
    });
    const split=[{symbol:"TQQQ",weight:.85},{symbol:"JEPQ",weight:.15}];
    await t.test("pending cancellation freezes sibling sales while the ticket is tracked",async()=>{
      for(const outcome of ["canceled","filled"]){
        const f=await fixture();f.qty.JEPQ=10;f.status="pending_cancel";
        const j=await f.begin();
        assert.equal(j.status,"review");assert.equal(j.monitoring,true);
        assert.equal(f.orders.length,1);
        Object.assign(f.orders[0],{status:outcome,filled_qty:outcome==="filled"?10:0});
        await f.tick();await f.tick();
        const final=(await tracking(db)).latest;
        assert.equal(final.results[0].status,outcome);
        assert.equal(final.monitoring,false);assert.equal(f.orders.length,1);
      }
    });
    await t.test("pending replacement stays frozen through the successor fill",async()=>{
      const f=await fixture();f.status="pending_replace";
      const j=await f.begin();assert.equal(j.monitoring,true);assert.equal(j.status,"review");
      Object.assign(f.orders[0],{status:"replaced",replaced_by:"next"});
      await f.tick();
      f.orders.push({...f.orders[0],id:"next",client_order_id:"other",replaced_by:null,status:"filled",filled_qty:10});
      await f.tick();
      const final=(await tracking(db)).latest;
      assert.equal(final.status,"review");assert.equal(final.monitoring,false);
      assert.equal(final.results[0].orderId,"next");assert.equal(final.results[0].filled,10);
      assert.equal(f.orders.length,2);
    });
    await t.test("poll a quick fill before the next scheduled check and stop at the close",async()=>{
      for(const close of [false,true]){
        const f=await fixture();f.qty={};f.cash=1000;
        f.services.waitForFill=async()=>{
          const o=f.orders[0];Object.assign(o,{status:"filled",filled_qty:8.5});
          f.qty={TQQQ:8.5};f.cash=150;f.closed=close;
        };
        const j=await start(f.services,meta,split,.1,false);
        assert.equal(f.orders.length,close?1:2);
        assert.equal(j.status,close?"review":"pending-buys");
      }
    });
    await t.test("a broken row cannot block the ninth session",async()=>{
      const f=await fixture();await f.begin();
      for(let i=1;i<=9;i++)await db.prepare("INSERT INTO recovery(session,body,active) VALUES(?,?,1)").bind("2090-01-0"+i,"invalid").run();
      await f.tick();
      assert.equal(f.orders.length,1);
      assert.equal((await db.prepare("SELECT expires FROM recovery WHERE session=?").bind(meta.session).first()).expires,0);
      assert.equal((await db.prepare("SELECT count(*) AS n FROM recovery WHERE expires>0").first()).n,9);
    });
    await t.test("fresh history blocks a second purchase after outside activity",async()=>{
      const f=await fixture();f.qty={};f.cash=1000;
      const broker=f.services.broker;
      f.services.broker=async(...args)=>{
        const answer=await broker(...args);
        if(args[1]==="POST")f.foreign=true;
        return answer;
      };
      const job=await start(f.services,meta,split,.1,false);
      assert.equal(job.status,"review");assert.equal(f.orders.length,1);
    });
    await t.test("a settled purchase allows the remaining purchase once",async()=>{
      const f=await fixture();f.qty={};f.cash=1000;
      await start(f.services,meta,split,.1,false);
      assert.equal(f.orders.length,1);
      const o=f.orders[0];
      Object.assign(o,{status:"filled",filled_qty:o.notional/100});
      f.qty[o.symbol]=o.filled_qty; f.cash-=o.notional;
      await f.tick();await f.tick();
      assert.equal(f.orders.length,2);assert.notEqual(o.symbol,f.orders[1].symbol);
    });
    await t.test("review continues tracking a late sale without new purchases",async()=>{
      const f=await fixture();f.qty.JEPQ=10;
      const broker=f.services.broker;
      f.services.broker=async(...args)=>{
        if(args[1]==="POST"&&f.orders.length)f.status="rejected";
        return broker(...args);
      };
      const job=await f.begin();
      assert.equal(job.status,"review");assert.equal(job.monitoring,true);
      f.sell();await f.tick();
      const row=await db.prepare("SELECT active,body FROM recovery").first();
      assert.equal(row.active,0);assert.equal(JSON.parse(row.body).results[0].status,"filled");
      assert.equal(f.orders.length,2);
    });
    await t.test("partial sale waits, simultaneous checks buy once, fresh cash and verified fills",async()=>{
      const f=await fixture();
      await start(f.services,meta,target,.1,true);
      assert.equal(f.orders.length,0);
      const job=await f.begin();
      assert.equal(job.status,"pending-sales");
      assert.equal((await f.begin()).status,"already-ran");
      assert.equal(f.orders.length,1);
      assert.equal(f.orders[0].qty,10);
      await chrome(job);
      Object.assign(f.orders[0],{status:"partially_filled",filled_qty:3});
      f.qty.SQQQ=7;f.cash=300;
      await f.tick();assert.equal(f.orders.length,1);
      await f.tick();
      Object.assign(f.orders[0],{filled_qty:5});f.qty.SQQQ=5;f.cash=500;
      await f.tick();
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
      assert.deepEqual(log.runs.filter(x=>!x.progressOnly).map(x=>x.status),[...f.notices].reverse());
      assert.deepEqual(log.runs.filter(x=>x.progressOnly).map(x=>x.results.find(a=>a.status==="partially_filled").filled),[2,5,3]);
    });
    await t.test("stale revision cannot reserve a session or place a sale",async()=>{
      const f=await fixture();
      await assert.rejects(start(f.services,{...meta,revision:0},target,.1,false));
      assert.equal((await tracking(db)).latest,null);
      assert.equal(f.orders.length,0);
    });
    const pair=[{symbol:"TQQQ",weight:.5},{symbol:"SQQQ",weight:.5}];
    function changePrices(f,change){
      const broker=f.services.broker;
      let count=0;
      f.services.broker=async(...args)=>{
        const value=await broker(...args);
        if(args[0]==="/v2/account")count++;
        change(args[0],value,count);
        return value;
      };
    }
    await t.test("85/15 anchor drift permits a cash-limited purchase only inside the projected band",async()=>{
      for(const change of [7,100]){
        const f=await fixture();
        f.qty={SQQQ:8.5,JEPQ:1.5};
        changePrices(f,(path,v)=>{
          if(f.cash!==850)return;
          if(path==="/v2/account")v.equity+=change;
          if(path==="/v2/positions")v.find(x=>x.symbol==="JEPQ").market_value+=change;
        });
        await start(f.services,meta,[{symbol:"TQQQ",weight:.85},{symbol:"JEPQ",weight:.15}],.1,false);
        Object.assign(f.orders[0],{status:"filled",filled_qty:8.5});
        f.qty={JEPQ:1.5};f.cash=850;
        await f.tick();
        if(change===7)assert.equal(f.orders[1].notional,850);
        else {assert.equal(f.orders.length,1);assert.equal((await tracking(db)).latest.status,"review")}
      }
    });
    await t.test("refresh sale notional and skip when prices move back inside band",async()=>{
      for(const skip of [false,true]){
        const f=await fixture();
        if(skip)f.qty={SQQQ:10,TQQQ:7};
        changePrices(f,(path,v,n)=>{
          if(n<2)return;
          if(path==="/v2/account")v.equity=skip?1400:900;
          if(path==="/v2/positions")v[0].market_value=skip?700:900;
        });
        const result=await start(f.services,meta,skip?[{symbol:"SQQQ",weight:.5},{symbol:"TQQQ",weight:.5}]:pair,.1,false);
        if(!skip)assert.equal(f.orders[0].notional,450);
        else {assert.equal(result.status,"skipped-band");assert.equal(f.orders.length,0)}
      }
    });
    await t.test("late purchase confirmation is read-only after close",async()=>{
      const f=await fixture();await f.begin();f.sell();await f.tick();
      Object.assign(f.orders[1],{status:"filled",filled_qty:10.5});
      f.qty.TQQQ=10.5;f.cash=0;f.closed=true;
      await f.tick();
      const job=(await tracking(db)).latest;
      assert.equal(job.status,"filled");assert.equal(job.results[1].status,"filled");
      assert.equal(f.orders.length,2);
    });
    await t.test("two near-close ticks and alert-only changes preserve the same sale",async()=>{
      const f=await fixture();
      const strategy=JSON.parse(readFileSync("data/versions.json","utf8")).versions[0];
      strategy.params.executeTiming="sameClose";
      await db.prepare("UPDATE paper_config SET body=?").bind(JSON.stringify({activeStrategy:strategy})).run();
      await f.begin();
      const config={exports:{}};
      Function("module",bundle("owner/config.ts","cjs"))(config);
      const env={OWNER:db,CONFIG:await mf.getKVNamespace("CONFIG")};
      const worker={exports:{}};
      Function("module","fetch",bundle("paper-worker/worker.js","cjs"))(worker,()=>{throw Error("unexpected network request")});
      for(let i=0;i<2;i++){
        const r=await worker.exports.closeRebalance(env);
        assert.equal(r.status,"already-ran");
      }
      const updated=await config.exports.updateConfig(env,{revision:1,alertStrategies:[strategy]});
      assert.equal(updated.executionRevision,1);assert.equal(updated.revision,2);
      f.sell();await f.tick();assert.equal(f.orders.length,2);
      const changed=await config.exports.updateConfig(env,{revision:2,activeStrategy:{...strategy,params:{...strategy.params,enginePct:40}}});
      assert.equal(changed.executionRevision,3);
      await f.tick();assert.equal((await tracking(db)).latest.status,"review");
    });
    await t.test("near-close preview with trend buffer and bear-only shorting reads QQQ, and refuses a stale QQQ quote",async()=>{
      const d=JSON.parse(readFileSync("data/strategy_data.json","utf8"));
      // Keep the holiday weekend and its last completed trading session fixed as data grows.
      const end=d.dates.indexOf("2026-12-24")+1;
      assert(end>=621);
      for(const a of Object.values(d))if(Array.isArray(a))a.length=end;
      const days=d.dates.slice(-621), today=days.at(-1);
      const now=Date.parse(today+"T17:45:00Z"), E=globalThis.Engine;
      const strategy=structuredClone(JSON.parse(readFileSync("data/versions.json","utf8")).versions[0]);
      Object.assign(strategy.params,{executeTiming:"sameClose",trendBuffer:5,bearShortOnly:true});
      await db.prepare("UPDATE paper_config SET body=?").bind(JSON.stringify({activeStrategy:strategy})).run();
      const env={OWNER:db,CONFIG:await mf.getKVNamespace("CONFIG"),ALPACA_BASE:"https://broker.test",ALPACA_KEY:"x",ALPACA_SECRET:"x"};
      env.DATA_URL="mock";
      let unavailable=false,sessionClose="16:00",staleQqq=false,marketOpen=true,nextOpen=today+"T18:30:00Z",missing=false; const asked=new Set();
      const chart=(name,close,adj,hi=close,lo=close)=>({chart:{result:[{timestamp:days.map(x=>Date.parse(x+"T15:00:00Z")/1000),
        meta:{regularMarketPrice:close.at(-1),regularMarketTime:now/1000-(name==="QQQ"&&staleQqq?7200:60)},
        indicators:{quote:[{close,high:missing&&name==="TQQQ"?[...hi.slice(0,-1),null]:hi,low:lo,open:close}],adjclose:[{adjclose:adj}]}}]}});
      const tail=k=>d[k].slice(-621);
      const answer=url=>{
        if(url==="mock")return Object.fromEntries(["dates","tqqq","tqqq_close","tqqq_high","tqqq_low","vix","qqq"].map(k=>[k,d[k].slice(0,-1)]));
        if(url.includes("yahoo")){
          const name=decodeURIComponent(url).match(/chart\/([^?]+)/)[1]; asked.add(name);if(unavailable&&name==="QQQ")throw Error("simulated QQQ outage");
          return name==="TQQQ"?chart(name,tail("tqqq_close"),tail("tqqq"),tail("tqqq_high"),tail("tqqq_low")):chart(name,tail(name==="QQQ"?"qqq":"vix"),tail(name==="QQQ"?"qqq":"vix"));
        }
        if(url.includes("/v2/clock"))return {is_open:marketOpen,timestamp:new Date(now).toISOString(),next_open:nextOpen,next_close:today+"T18:00:00Z"};
        if(url.includes("/v2/calendar"))return days.map(date=>({date,open:"09:30",close:sessionClose}));
        if(url.includes("/v2/account"))return {equity:"1000",cash:"1000",trading_blocked:false,account_blocked:false};
        return [];
      };
      const worker={exports:{}};
      Function("module","fetch",bundle("paper-worker/worker.js","cjs"))(worker,async url=>Response.json(answer(String(url))));
      const r=await worker.exports.closeRebalance(env,{dry:true,now});
      assert.equal(r.source,"yahoo-intraday",JSON.stringify(r));
      assert(asked.has("QQQ"));
      const p=strategy.params, want=E.targetWeights(d.dates.length-1,E.signalIndicators(d,p),d,p);
      for(const [sym,key] of [["TQQQ","tqqq"],["SQQQ","sqqq"],["BIL","bil"],["JEPQ","jepq"]])
        assert(Math.abs((r.targets.find(x=>x.symbol===sym)?.weight??0)-want[key])<1e-6,sym);
      await db.prepare("UPDATE paper_config SET body=?").bind(JSON.stringify({activeStrategy:strategy,alertStrategies:[{name:strategy.name,params:strategy.params}]})).run();
      asked.clear();
      for(const force of [false,true])
        assert.equal((await worker.exports.signalAlerts(env,{now,force})).status,"before-close");
      sessionClose="13:00";
      const after=Date.parse(today+"T18:30:00Z");
      const mixed=[{name:"ordinary",params:{...strategy.params,bearShortOnly:false}},strategy];
      await db.prepare("UPDATE paper_config SET body=?").bind(JSON.stringify({activeStrategy:strategy,alertStrategies:mixed})).run();
      unavailable=true;
      const partial=await worker.exports.signalAlerts(env,{now:after,trigger:"cron first"});
      assert.equal(partial.status,"partial",JSON.stringify(partial));
      assert.deepEqual(partial.messages.map(m=>m.strategy),["ordinary"]);
      unavailable=false;
      const retried=await worker.exports.signalAlerts(env,{now:after,final:true});
      assert.equal(retried.messages.length,2);
      assert.equal(retried.messages[0].alert,false);
      await db.prepare("UPDATE paper_config SET body=?").bind(JSON.stringify({activeStrategy:strategy})).run();
      assert(["alerted","no-change"].includes(retried.status));
      assert.equal((await worker.exports.signalAlerts(env,{now:after})).status,"already-ran");
      sessionClose="16:00";
      asked.clear();
      const alert=await worker.exports.signalAlerts(env,{dry:true,now:Date.parse(today+"T22:00:00Z")});
      assert(asked.has("QQQ")&&alert.messages.length===1&&!alert.failures,JSON.stringify(alert));
      staleQqq=true;
      assert.equal((await worker.exports.closeRebalance(env,{dry:true,now})).status,"error");
      staleQqq=false;missing=true;
      assert.equal((await worker.exports.closeRebalance(env,{dry:true,now})).status,"error");
      missing=false;marketOpen=false;asked.clear();
      const preview=await worker.exports.closeRebalance(env,{dry:true,force:true,now});
      assert.equal(preview.signalDate,days.at(-2),JSON.stringify(preview));
      assert.match(preview.source,/validated completed session/);
      assert.equal(asked.size,0);
      nextOpen="2026-12-28T14:30:00Z";
      strategy.params.rebalance="weekly";
      await db.prepare("UPDATE paper_config SET body=?").bind(JSON.stringify({activeStrategy:strategy})).run();
      const weekend=await worker.exports.closeRebalance(env,{dry:true,force:true,now:Date.parse("2026-12-26T16:00Z")});
      assert.equal(weekend.session,"2026-12-28");
      assert.equal(weekend.signalDate,today);
      assert.equal(weekend.status,"dry-run");
      strategy.params.executeTiming="nextOpen";
      await db.prepare("UPDATE paper_config SET body=?").bind(JSON.stringify({activeStrategy:strategy})).run();
      const opening=await worker.exports.autoRebalance(env,{dry:true,now:Date.parse("2026-12-26T16:00Z")});
      assert.equal(opening.session,weekend.session);
      assert.equal(opening.signalDate,today);assert.equal(opening.status,"dry-run");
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
