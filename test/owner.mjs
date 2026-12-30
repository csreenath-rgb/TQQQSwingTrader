import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildSync } from "esbuild";
import { Miniflare } from "miniflare";
import { chromium } from "playwright-core";

const site = "https://csreenath-rgb.github.io/TQQQSwingTrader/";
const origin = new URL(site).origin;
const worker = "https://tqqq-paper-trader.csreenath-rgb.workers.dev";
const html = readFileSync(process.env.TEST_DASHBOARD || "index.html","utf8");
const script = buildSync({entryPoints:["paper-worker/worker.js"],format:"esm",bundle:true,write:false}).outputFiles[0].text;
const mf = new Miniflare({modules:true,script,compatibilityDate:"2024-11-01",d1Databases:["OWNER"],kvNamespaces:["CONFIG"],
  bindings:{ACCESS_TOKEN:"test-only",ALLOW_ORIGIN:"*"},outboundService:()=>new Response("blocked",{status:403})});
let browser;
try {
  const db = await mf.getD1Database("OWNER");
  for (const sql of readFileSync("owner/schema.sql","utf8").split(";")) if (sql.trim()) await db.prepare(sql).run();
  const call = (action,session="",body={},from=origin) => mf.dispatchFetch(worker+action,{method:"POST",
    headers:{origin:from,"content-type":"application/json","x-dashboard-session":session},body:JSON.stringify(body)});
  assert.equal((await call("/owner/enroll-options")).status,403);
  assert.equal((await call("/owner/read")).status,403);
  assert.equal((await call("/owner/notifications")).status,403);
  assert.equal((await call("/notification-receipt")).status,403);
  const receipt = async (channel,ok,detail) => {
    const r=await mf.dispatchFetch(worker+"/notification-receipt",{method:"POST",headers:{"x-access-token":"test-only"},
      body:JSON.stringify({id:"test-receipt",channel,ok,detail})});
    assert.equal(r.status,200);
  };
  await receipt("telegram",true,"accepted");
  await receipt("email",false,"authentication");
  const kv=await mf.getKVNamespace("CONFIG");
  await kv.put("runs",JSON.stringify([{id:"test-receipt",notified:false}]));
  const readRun=async()=> (await (await mf.dispatchFetch(worker+"/runs",{headers:{"x-access-token":"test-only"}})).json()).runs[0];
  assert.deepEqual(await readRun(),{id:"test-receipt",notified:false,telegramSent:true});
  browser = await chromium.launch({channel:"chrome",headless:true});
  const page = await browser.newPage();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator",{options:{
    protocol:"ctap2",transport:"internal",hasResidentKey:true,hasUserVerification:true,
    isUserVerified:true,automaticPresenceSimulation:true
  }});
  let proof, lastSession, writes = 0, stored, backups = 0, configWrites = 0;
  const versions = JSON.parse(readFileSync("data/versions.json"));
  let config = process.env.LIVE_CFG ? JSON.parse(process.env.LIVE_CFG) :
    {activeStrategy:versions.versions[0],alertStrategies:versions.versions.slice(0,1)};
  config.revision=1;
  const errors = [];
  page.on("pageerror",e=>errors.push(e.message));
  page.on("dialog",d=>d.type()==="prompt" ? d.accept("Test automatic backup") : d.accept());
  await page.addInitScript(()=>{ window.Chart = class {destroy(){} update(){}}; });
  await page.route("**/*",async route=>{
    const request = route.request(), url = request.url();
    if (url === site) return route.fulfill({contentType:"text/html",body:html});
    if (url.startsWith("https://api.github.com/")) return route.fulfill({headers:{"access-control-allow-origin":"*"},
      json:{sha:String(backups+1).padStart(40,"0"),content:Buffer.from(JSON.stringify(versions)).toString("base64")}});
    if (!url.startsWith(worker+"/")) return route.abort();
    const path = new URL(url).pathname;
    const headers = {...request.headers(),origin};
    const body = request.postData() || undefined;
    const session = headers["x-dashboard-session"];
    if (session) lastSession = session;
    if (path === "/owner/login") proof = JSON.parse(body);
    if (path === "/owner/save") { stored = JSON.parse(body); writes++; }
    if (["/market-session","/account","/config","/runs","/strategy-backup"].includes(path)) {
      if (path === "/config" && request.method() === "POST") configWrites++;
      assert.equal((await call("/owner/read",session)).status,200);
      if (path === "/config") {
        if (body) {
          // Hold the first response until the next UI change has been dispatched.
          if(configWrites===1) await new Promise(resolve=>setTimeout(resolve,350));
          const patch=JSON.parse(body);
          assert.equal(patch.revision,config.revision);
          Object.assign(config,patch);
          config.revision++;
        }
        return route.fulfill({headers:{"access-control-allow-origin":"*"},json:body ? {cfg:config} : config});
      }
      if (path === "/strategy-backup") { backups++; versions.versions=JSON.parse(body).versions; }
      return route.fulfill({headers:{"access-control-allow-origin":"*"},json:{}});
    }
    const response = await mf.dispatchFetch(url,{method:request.method(),headers,body});
    if(path==="/owner/read"&&response.ok){
      const snapshot=await response.json();
      if(snapshot.settings)delete snapshot.settings.params.trendBuffer;
      return route.fulfill({headers:{"access-control-allow-origin":origin},json:snapshot});
    }
    if (!response.ok) console.log(path,response.status);
    return route.fulfill({status:response.status,headers:{"access-control-allow-origin":origin,"content-type":"application/json"},body:await response.text()});
  });
  const status = async pattern => {
    try { await page.waitForFunction(p=>new RegExp(p).test(document.getElementById("ownerStatus").textContent),pattern,{timeout:10000}); }
    catch(e) { console.log(await page.locator("#ownerStatus").textContent(),errors); throw e; }
  };
  // The mock Worker subscribes only to the first version, even in multi-version backups.
  if(!process.env.LIVE_CFG)await page.addInitScript(ids=>{
    if(!localStorage.getItem("lrs_alert_sel"))localStorage.setItem("lrs_alert_sel",JSON.stringify(Object.fromEntries(ids.map(id=>[id,false]))));
  },versions.versions.slice(1).map(v=>v.id));
  await page.goto(site);
  await page.fill("#paperToken","test-only");
  await page.click("#ownerEnroll");
  await status("Settings saved");
  await page.locator("#deliveryStatus").getByText(/Authentication failed/).waitFor({timeout:5000});
  assert.match(await page.textContent("#deliveryStatus"),/Telegram.*Provider accepted/);
  await receipt("email",true,"inbox");
  assert.equal((await readRun()).notified,true);
  await page.click("#refreshDelivery");
  await page.locator("#deliveryStatus").getByText(/Inbox verified/).waitFor({timeout:5000});
  console.log("PASS owner-only delivery health, independent receipts and recovery");
  assert.equal(writes,1);
  assert(!JSON.stringify(stored).includes("test-only"));
  assert.equal(await page.inputValue("#paperToken"),"");
  if (versions.versions.length) {
    const active = config.activeStrategy;
    const check = async (list,level,pattern) => {
      config.alertStrategies = list;
      await page.evaluate(()=>document.getElementById("alignmentStatus").removeAttribute("data-level"));
      await page.click("#checkAlignment");
      await page.waitForSelector('#alignmentStatus[data-level="'+level+'"]',{timeout:5000});
      assert.match(await page.textContent("#alignmentStatus"),pattern);
    };
    await page.waitForSelector('#alignmentStatus[data-level="ok"]',{timeout:5000});
    await check([{...active,name:"Other"}],"warning",/Other/);
    await check([{...active,params:{...active.params,smaWindow:active.params.smaWindow+1}}],"warning",/smaWindow/);
    await check([active,{...active,name:"Additional"}],"warning",/Additional/);
    await check([],"ok",/by default/);
    await check([{name:"Invalid"}],"unknown",/Cannot verify/);
    await check([active],"ok",/match paper/);
    assert.equal(configWrites,0);
    console.log("PASS live comparison, mismatches, fallback, invalid configuration and read-only checks");
    const id = versions.versions[0].id;
    await page.selectOption("#cfgVerSel",id);
    await page.selectOption("#paperActiveSel","__current");
    assert.equal(configWrites,0);
    await page.click("#btnPaperSave");
    await page.selectOption("#paperActiveSel",id);
    await page.uncheck('[data-alert="'+id+'"]');
  }
  await page.click("#themeToggle");
  await page.check("#backupAuto");
  await page.uncheck("#logScale");
  await page.click('[data-chart="drawdown"]');
  await page.uncheck('[data-cmp="qqq"]');
  await page.uncheck('[data-cmp="sqqq"]');
  await page.waitForTimeout(1200);
  if(versions.versions.length) assert.equal(config.revision,3);
  assert.equal(stored.settings.auto,true);
  assert.equal(stored.settings.theme,"dark");
  assert.equal(stored.settings.chart,"drawdown");
  assert.equal(stored.settings.compare.qqq,false);
  assert.equal(stored.settings.compare.sqqq,false);
  assert.equal((await call("/owner/read",lastSession,{},"https://invalid.example")).status,403);
  assert.equal((await call("/owner/save",lastSession,stored)).status,409);
  const count=writes, configCount=configWrites;
  await page.evaluate(()=>localStorage.clear());
  await page.reload();
  await page.click("#ownerLogin");
  await status("Settings restored");
  assert.equal(await page.inputValue("#c_trendBuffer"),"0");
  assert.match(await page.textContent("#runStamp"),/Updated/);
  assert.doesNotMatch(await page.textContent("#nlStatus"),/Backtest error/);
  assert.equal((await call("/owner/login","",proof)).status,403);
  assert.equal(await page.inputValue("#paperUrl"),worker);
  if (versions.versions.length) {
    const id = versions.versions[0].id;
    assert.equal(await page.inputValue("#cfgVerSel"),id);
    assert.equal(await page.inputValue("#paperActiveSel"),id);
    assert(!await page.isChecked('[data-alert="'+id+'"]'));
  }
  assert.equal(configWrites,configCount);
  assert(await page.isChecked("#backupAuto"));
  assert(!await page.isChecked("#logScale"));
  assert(!await page.isChecked('[data-cmp="qqq"]'));
  assert(!await page.isChecked('[data-cmp="sqqq"]'));
  assert(await page.locator("body.dark").count());
  assert.equal(writes,count);
  await page.click("#btnSave");
  await page.waitForTimeout(1000);
  assert.equal(backups,1);
  await page.click("#ownerLogout");
  await page.waitForTimeout(1000);
  assert.equal((await call("/owner/read",lastSession)).status,403);
  assert.deepEqual(errors,[]);
  console.log("PASS registration, settings, revision conflict, cleanup, login, replay rejection, automatic backup and revocation");
} finally {
  await browser?.close();
  await mf.dispose();
}
