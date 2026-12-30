import type {D1Database} from "@cloudflare/workers-types";
import {market,closes,dates} from "./market";
import {execute,mark,type Close,type Fill,type Plan} from "./model";
import supplemental from "./bear-history.json";
import {versions} from "./candidates";
// Preserve the original three-account ledger. The five pre-release sessions
// have separately replayed bear accounts, including the Dec 29 opening lots.
function complete(day:Close):Close{
 const extra=supplemental[day.date as keyof typeof supplemental];
 const accounts=day.accounts.length===3 && extra
   ? [...day.accounts,...extra.accounts as Close["accounts"]] : day.accounts;
 if(accounts.length!==versions.length||versions.some((v,i)=>accounts[i].id!==v.id))throw Error("Incomplete portfolio set");
 return {...day,accounts};
}
type Env={LEDGER:D1Database};
const start="2026-12-22", launch="2026-12-29";
const sessions=dates.filter(d=>d>=start);
const latest=async(db:D1Database)=>db.prepare("SELECT session,stage FROM shadow_steps ORDER BY session DESC,stage DESC LIMIT 1").first<{session:string,stage:number}>();
async function row<T>(db:D1Database,date:string,stage:number):Promise<T>{
 const body=await db.prepare("SELECT body FROM shadow_steps WHERE session=? AND stage=?").bind(date,stage).first<string>("body");
 if(!body)throw Error("Missing ledger predecessor");
 const value=JSON.parse(body);
 if(stage===3)return complete(value) as T;
 if(stage===1 && value.signals.length===3){
   const extra=supplemental[date as keyof typeof supplemental];
   if(!extra)throw Error("Incomplete signal set");
   value.signals.push(...extra.signals);
   value.versions=versions;
 }
 return value as T;
}
function due(stage:number,end:number){return end+[-840,-540,3600][stage-1]}
export async function advance(db:D1Database,now:number,source=market){
 const last=await latest(db);
 const i=last?sessions.indexOf(last.session)+Number(last.stage===3):0;
 const date=sessions[i];
 if(!date)throw Error("Exchange calendar exhausted");
 const end=closes[date],first=last&&last.stage<3?last.stage+1:1;
 if(now<due(first,end))return;
 const quotes=source(date,now);
 for(let stage=first;stage<=3&&now>=due(stage,end);stage++){
   let body:Plan|Fill|Close;
   if(stage===1)body=await quotes.plan();
   else if(stage===2){
     const plan=await row<Plan>(db,date,1);
     const previous=i&&date!==launch?await row<Close>(db,sessions[i-1],3):null;
     const fill=await quotes.fill();
     body=execute(plan,previous,fill.quotes,fill.events,fill.at,now);
   }else body=mark(date,await row<Fill>(db,date,2),await quotes.close(),end,now);
   // One immutable insert covers all portfolios. A racing invocation must re-read the winner.
   const result=await db.prepare("INSERT OR IGNORE INTO shadow_steps(session,stage,body) VALUES(?,?,?)").bind(date,stage,JSON.stringify(body)).run();
   if(!result.meta.changes)return;
 }
}
export async function tick(db:D1Database,now:number){
 let issue:string|null=null;
 try{await advance(db,now)}
 catch(e){issue=e instanceof Error?e.message.slice(0,140):"Unable to verify market data";console.error(issue)}
 await db.prepare("INSERT INTO shadow_health(id,checked,issue) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET checked=excluded.checked,issue=excluded.issue WHERE checked<=excluded.checked").bind(new Date(now*1000).toISOString(),issue).run();
}
export default {
 scheduled(_event:unknown,env:Env,ctx:{waitUntil:(job:Promise<void>)=>void}){
   ctx.waitUntil(tick(env.LEDGER,Math.floor(Date.now()/1000)));
 },
 async fetch(req:Request,env:Env){
   const url=new URL(req.url);
   // Re-read the most recent settled session without writing to any ledger.
   if(req.method==="GET"&&url.pathname==="/verify"){
     const db=env.LEDGER;
     const latestClose=await db.prepare("SELECT session FROM shadow_steps WHERE stage=3 ORDER BY session DESC LIMIT 1").first<string>("session");
     if(!latestClose)return Response.json({verified:false},{status:503});
     try{
       const date=latestClose,source=market(date,Math.floor(Date.now()/1000));
       const plan=await source.plan(),fill=await source.fill(),quotes=await source.close();
       const i=sessions.indexOf(date);
       const before=i&&date!==launch?await row<Close>(db,sessions[i-1],3):null;
       const actual=await row<Close>(db,date,3);
       const replay=mark(date,execute(plan,before,fill.quotes,fill.events,fill.at,plan.observed),quotes,closes[date],plan.observed);
       const verified=replay.accounts.length===versions.length && replay.accounts.every((a,k)=>a.id===actual.accounts[k].id&&Math.abs(a.value-actual.accounts[k].value)<.01);
       return Response.json({date,verified},{status:verified?200:409,headers:{"Cache-Control":"public,max-age=900"}});
     }catch(e){return Response.json({verified:false,issue:e instanceof Error?e.message:"verification failed"},{status:503})}
   }
   if(req.method!=="GET"||url.pathname!=="/history")return new Response("Read-only history",{status:405});
   const db=env.LEDGER;
   const after=url.searchParams.get("after")||"";
   if(after&&!sessions.includes(after))return new Response("Invalid cursor",{status:400});
   const rows=await db.prepare("SELECT session,body FROM shadow_steps WHERE stage=3 AND session>? ORDER BY session LIMIT 125").bind(after).all<{session:string,body:string}>();
   const status=await db.prepare("SELECT checked,issue FROM shadow_health WHERE id=1").first();
   const last=await latest(db);
   const now=Date.now()/1000;
   const expected=sessions.filter(d=>closes[d]+3600<=now).at(-1);
   const plan=last?await row<Plan>(db,last.session,1):null;
   return Response.json({launch,expected,status,last,plan,next:rows.results.length===125?rows.results.at(-1)!.session:null,
     days:rows.results.map(r=>{
       const day=complete(JSON.parse(r.body));
       // Already-open three-series pages send only the after parameter.
       if(url.searchParams.has("after")&&!url.searchParams.has("series"))return {...day,accounts:day.accounts.slice(0,3)};
       return day;
     })},{headers:{"Access-Control-Allow-Origin":"https://csreenath-rgb.github.io","Cache-Control":"no-store"}});
 }
};
