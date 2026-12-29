import type {D1Database,KVNamespace} from "@cloudflare/workers-types";
import {z} from "zod";
import {params} from "../backup/schema";

type Env={OWNER:D1Database;CONFIG:KVNamespace};
const strategy=z.object({
  id:z.string().regex(/^v[0-9]+(_[0-9]+)?$/).optional(),
  name:z.string().min(1).max(160).regex(/^[^<>\x00-\x1f]+$/),
  alert:z.boolean().optional(),
  params:params.extend({
    enginePct:z.number().min(0).max(100),
    anchorKey:z.enum(["jepq","jepi","qyld","schd","bil","adx"]),
    executeTiming:z.enum(["sameClose","nextOpen"]),
    rebalance:z.enum(["signal","weekly","monthly","daily"]),
    rebalanceBand:z.number().min(0).max(100),
    whipsawDetector:z.enum(["both","either","adx","er"]),
    smaWindow:z.number().int().min(5).max(250),
    volWindow:z.number().int().min(5).max(120),
    rsiWindow:z.number().int().min(2).max(50),
    adxWindow:z.number().int().min(5).max(50),
    erWindow:z.number().int().min(3).max(40),
    wTrend:z.number().min(0).max(1),wVol:z.number().min(0).max(1),
    wRsiHot:z.number().min(0).max(1),wRsiCold:z.number().min(-1).max(0),
    lookup:z.array(z.object({h:z.number().min(0).max(1),f:z.number().min(0).max(1)})).min(1).max(50)
      .refine(rows=>rows.every((row,i)=>!i||row.h>rows[i-1].h),"Hedge scores must increase"),
    trendBuffer:z.number().min(0).max(8).optional()
  })
});
const base=z.object({executionRevision:z.number().int().nonnegative().optional(),activeStrategy:strategy.optional(),alertStrategies:z.array(strategy).optional(),
  activeHistory:z.array(z.unknown()).optional(),activeSince:z.string().optional(),updated:z.string().optional()}).passthrough();
const change=z.object({revision:z.number().int().nonnegative(),activeStrategy:strategy.optional(),
  alertStrategies:z.array(strategy).optional()}).strict();

// A malformed legacy alert must not suppress healthy siblings. Execution and
// configuration writes still use strict validation of the complete document.
export async function readConfig(env:Env, alertErrors?:string[]) {
  function parse(raw:string){
    const value:unknown=JSON.parse(raw);
    if(!alertErrors)return base.parse(value);
    const input=base.extend({alertStrategies:z.array(z.unknown()).optional()}).parse(value);
    const alertStrategies=input.alertStrategies?.flatMap((item,index)=>{
      const parsed=strategy.safeParse(item);
      if(parsed.success)return [parsed.data];
      alertErrors.push("Invalid alert configuration at position "+(index+1));
      return [];
    });
    return base.parse({...input,alertStrategies});
  }
  const read=()=>env.OWNER.prepare("SELECT body,revision FROM paper_config WHERE id=1").first<{body:string;revision:number}>();
  let row=await read();
  if(!row){
    const raw=await env.CONFIG.get("config");
    if(!raw) throw Error("Worker configuration unavailable");
    parse(raw);
    await env.OWNER.prepare("INSERT OR IGNORE INTO paper_config(id,revision,body) VALUES(1,1,?)").bind(raw).run();
    row=await read();
  }
  if(!row) throw Error("Configuration initialization failed");
  return {...parse(row.body),revision:row.revision};
}
export async function updateConfig(env:Env,input:unknown){
  const patch=change.parse(input);
  const seen=new Set<string>();
  for(const entry of patch.alertStrategies??[]){
    const key=entry.id?"id:"+entry.id:"name:"+entry.name;
    if(seen.has(key))throw Error("Duplicate alert identity. Select distinct saved versions.");
    seen.add(key);
  }
  for(const item of [...(patch.alertStrategies??[]),...(patch.activeStrategy?[patch.activeStrategy]:[])]){
    const p=item.params;
    if(p.initialCapital<1000||p.initialCapital>1e8)throw Error("Unsupported initial capital");
    if(p.lookup.some((point,i)=>i>0&&point.h<=p.lookup[i-1].h))throw Error("Hedge scores must increase");
    for(const [value,min,max] of [[p.smaWindow,5,250],[p.volWindow,5,120],[p.rsiWindow,2,50],[p.adxWindow,5,50],[p.erWindow,3,40]]){
      if(!Number.isInteger(value)||value<min||value>max)throw Error("Unsupported indicator window for "+item.name);
    }
  }
  const {revision,...cfg}=await readConfig(env);
  if(patch.revision!==revision) return null;
  cfg.executionRevision??=revision;
  if(patch.alertStrategies) cfg.alertStrategies=patch.alertStrategies;
  if(patch.activeStrategy && JSON.stringify(patch.activeStrategy)!==JSON.stringify(cfg.activeStrategy)){
    cfg.executionRevision=revision+1;
    cfg.activeStrategy=patch.activeStrategy;
    cfg.activeSince=new Date().toISOString();
    const history=Array.isArray(cfg.activeHistory)?cfg.activeHistory:[];
    cfg.activeHistory=[{name:patch.activeStrategy.name,since:cfg.activeSince,executeTiming:patch.activeStrategy.params.executeTiming},...history].slice(0,20);
  }
  cfg.updated=new Date().toISOString();
  const result=await env.OWNER.prepare("UPDATE paper_config SET body=?,revision=revision+1 WHERE id=1 AND revision=?")
    .bind(JSON.stringify(cfg),revision).run();
  return result.meta.changes===1?{...cfg,revision:revision+1}:null;
}
export async function claimSession(db:D1Database,day:string,revision:number){
  const r=await db.prepare("INSERT OR IGNORE INTO paper_execution(session,revision) SELECT ?,revision FROM paper_config WHERE id=1 AND revision=?").bind(day,revision).run();
  if(r.meta.changes!==1) throw Error("Session already reserved or configuration changed. Review orders before proceeding.");
}
