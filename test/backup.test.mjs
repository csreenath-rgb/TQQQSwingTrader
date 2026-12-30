import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildSync } from "esbuild";
import { JSDOM } from "jsdom";

const seed = JSON.parse(readFileSync("data/versions.json")).versions;
const html = readFileSync(process.env.TEST_DASHBOARD || "index.html", "utf8").replace(/<script src="https:\/\/cdn[^>]*><\/script>/g, "");
const tick = () => new Promise(resolve => setTimeout(resolve, 40));
const rev = n => String(n).padStart(40, "0");

test("Worker fails closed and dispatches only validated data", async t => {
  const code = buildSync({entryPoints:["backup/worker.ts"],bundle:true,format:"esm",write:false}).outputFiles[0].text;
  const {dispatch} = await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
  const post = obj => new Request("https://example.org/strategy-backup",{method:"POST",headers:{"x-access-token":"owner"},body:JSON.stringify(obj)});
  const env = {ACCESS_TOKEN:"owner", GH_DISPATCH_TOKEN:"dispatch"};
  const payload = {base:rev(1),versions:seed};
  assert.equal(await dispatch(post(payload),{}),403);
  assert.equal(await dispatch(post(payload),{ACCESS_TOKEN:"different"}),403);
  assert.equal(await dispatch(post({...payload,path:"other"}),env),400);
  assert.equal(await dispatch(post({...payload,versions:[{...seed[0],name:"<bad>"}]}),env),400);
  assert.equal(await dispatch(post({...payload,versions:[{...seed[0],params:{...seed[0].params,trendBuffer:"5"}}]}),env),400);
  const align = buildSync({entryPoints:["owner/alignment.ts"],bundle:true,format:"esm",write:false}).outputFiles[0].text;
  const {alignment} = await import("data:text/javascript;base64," + Buffer.from(align).toString("base64"));
  const {trendBuffer,bearShortOnly,closeFill,...legacy}=seed[0].params;
  const bare = {name:"A",params:legacy}, added = x => ({name:"A",params:{...bare.params,trendBuffer:0,bearShortOnly:false,closeFill:"realistic",...x}});
  assert.equal(alignment({activeStrategy:bare,alertStrategies:[added()]}).level,"ok");
  assert.match(alignment({activeStrategy:bare,alertStrategies:[added({trendBuffer:5})]}).text,/trendBuffer/);
  assert.match(alignment({activeStrategy:bare,alertStrategies:[added({bearShortOnly:true})]}).text,/bearShortOnly/);
  const stub = t.mock.method(globalThis,"fetch",async () => new Response(null,{status:204}));
  assert.equal(await dispatch(post(payload),env),202);
  const [url,options] = stub.mock.calls[0].arguments;
  assert.match(url,/strategy-backup.yml\/dispatches$/);
  assert.deepEqual(JSON.parse(JSON.parse(options.body).inputs.snapshot),payload);
});

test("dashboard recovers, backs up saves, updates and deletes, and protects conflicts", async t => {
  let remote = structuredClone(seed), revision = 1, offline = false, writes = 0;
  if (remote.length) remote[0].name = "Recovered";
  const dom = new JSDOM(html,{url:"https://test.local/",runScripts:"dangerously",beforeParse(w){
    w.structuredClone = structuredClone;
    w.TextDecoder = TextDecoder;
    w.Chart = class {destroy(){} update(){}};
    w.HTMLCanvasElement.prototype.getContext = () => ({});
    w.requestAnimationFrame = () => 0;
    w.prompt = () => "Test save";
    w.confirm = () => true;
    const timeout = w.setTimeout.bind(w);
    w.setTimeout = (fn,ms) => timeout(fn, ms >= 120000 ? ms : 0);
    w.localStorage.setItem("lrs_paper",JSON.stringify({url:"https://worker.test",token:"owner"}));
    w.fetch = async (url,opts) => {
      if (offline) throw Error("Offline");
      if (url.startsWith("https://api.github.com/")) return Response.json({
        sha:rev(revision), content:Buffer.from(JSON.stringify({versions:remote})).toString("base64")
      });
      if (url.endsWith("/strategy-backup")) {
        assert.equal(opts.headers["x-access-token"],"owner");
        const request = JSON.parse(opts.body);
        assert.equal(request.base,rev(revision));
        remote = request.versions; revision++; writes++;
      }
      return Response.json({});
    };
  }});
  t.after(()=>dom.window.close());
  const w = dom.window, el = id => w.document.getElementById(id);
  const local = () => JSON.parse(w.localStorage.getItem("lrs_state_v4")).versions;
  await new Promise(resolve=>w.addEventListener("load",resolve));
  await tick();
  assert.deepEqual(local(),remote);
  el("backupAuto").click(); await tick();
  el("btnSave").click(); await tick();
  assert.equal(remote.at(-1).name,"Test save",el("backupStatus").textContent);
  el("c_enginePct").value = "62";
  el("btnUpdate").click(); await tick();
  assert.equal(remote.at(-1).params.enginePct,62);
  offline = true;
  w.document.querySelectorAll("[data-del]")[remote.length-1].click(); await tick();
  assert.equal(writes,2);
  assert.equal(local().length,seed.length);
  offline = false; w.dispatchEvent(new w.Event("online")); await tick();
  assert.equal(writes,3);
  assert.equal(remote.length,seed.length);
  revision++; remote = [];
  el("btnSave").click(); await tick();
  assert.match(el("backupStatus").textContent,/Conflict/);
  assert.equal(writes,3);
  assert.equal(local().length,seed.length+1);
  el("backupRestore").click(); await tick();
  assert.deepEqual(local(),[]);
});
