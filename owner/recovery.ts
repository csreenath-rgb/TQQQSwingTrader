import type { D1Database } from "@cloudflare/workers-types";
import {z} from "zod";
import {prepare, snapshot, openOrders, validTargets, type Broker, type Planner, type Order, type Plan, type Target} from "./execution";


type Action=Order & {replacement?:string;client:string; orderId?:string; status:string; ok:boolean; filled:number};
type Meta={session:string;revision:number;executionRevision?:number;strategy:string;trigger:string;signalDate?:string};
type Job=Meta & {progressOnly?:boolean;monitoring?:boolean;id:string;started:string;updated:string;status:string;error?:string;active:boolean;
  targets:Target[];plan:Plan;band:number;equity:number;qty:Record<string,number>;results:Action[];attempts:number};
type Services={db:D1Database;broker:Broker;planner:Planner;waitForFill?:()=>Promise<void>;notify:(job:Job)=>Promise<void>};
const dateET=(iso:string)=>new Date(iso).toLocaleDateString("en-CA",{timeZone:"America/New_York"});
const ticket=z.object({id:z.string().regex(/^[\w-]+$/),client_order_id:z.string(),symbol:z.string(),side:z.string(),
  replaced_by:z.string().regex(/^[\w-]+$/).nullish(),status:z.string(),filled_qty:z.coerce.number().finite().nonnegative()});
const clock=z.object({is_open:z.boolean(),timestamp:z.string(),next_open:z.string(),next_close:z.string()});
const pending=new Set(["accepted","new","pending_new","partially_filled","accepted_for_bidding"]);
class Stop extends Error {}
const terminal=new Set(["filled","rejected","expired","canceled"]);
const unresolved=(a:Action)=>!!a.replacement||(a.status!=="waiting"&&!terminal.has(a.status));
async function reconcileTickets(job:Job,broker:Broker){
  // A rejected sibling must never short-circuit reads of the remaining tickets.
  const failures:unknown[]=[];
  for(const a of job.results.filter(unresolved)){
    try{
      if(a.replacement){
        const o=ticket.parse(await broker("/v2/orders/"+a.replacement));
        if(o.id!==a.replacement||o.symbol!==a.symbol||o.side!==a.side)throw new Stop("Replacement identity changed");
        a.client=o.client_order_id;a.orderId=o.id;delete a.replacement;
        verify(a,o);
        throw new Stop("Replacement observed. Review holdings.");
      }
      verify(a,await broker(a.orderId?"/v2/orders/"+a.orderId:"/v2/orders:by_client_order_id?client_order_id="+encodeURIComponent(a.client)));
    }catch(error){failures.push(error)}
  }
  if(failures.length)throw failures.find(e=>e instanceof Stop)??failures[0];
}
function verify(a:Action,raw:unknown){
  const o=ticket.parse(raw);
  if(o.client_order_id!==a.client||o.symbol!==a.symbol||o.side!==a.side||(a.orderId&&o.id!==a.orderId))
    throw new Stop("Broker order identity changed");
  if(o.replaced_by)a.replacement=o.replaced_by;
  a.orderId=o.id; a.status=o.status; a.filled=o.filled_qty;
  a.ok=pending.has(o.status)||(o.status==="filled"&&o.filled_qty>0);
  if(a.replacement)throw new Stop('Replacement pending. Check the replacement before trading.');
  if(!a.ok)throw new Stop(a.symbol+" order "+o.status);
}
function action(day:string,o:Order):Action{
  return {...o,status:"waiting",ok:true,filled:0,client:"rotation-"+day+"-"+o.symbol+"-"+o.side};
}
function assertPositions(job:Job,qty:Record<string,number>){
  const expected={...job.qty};
  for(const a of job.results)expected[a.symbol]=(expected[a.symbol]||0)+(a.side==="sell"?-1:1)*a.filled;
  for(const key of new Set([...Object.keys(expected),...Object.keys(qty)]))
    if(Math.abs((expected[key]||0)-(qty[key]||0))>1e-7)throw Error("Holdings do not match the recorded fills");
}
export async function start(s:Services,meta:Meta,input:unknown,band:number,dry:boolean){
  const reserved=async()=>s.db.prepare("SELECT 1 FROM paper_execution WHERE session=?").bind(meta.session).first();
  const duplicate={status:"already-ran",managed:true,skipped:false,results:[]};
  if(!dry&&await reserved())return duplicate;
  const started=new Date().toISOString();
  const {state,plan,targets}=await prepare(s.broker,s.planner,input,band,dry);
  const sales=[...plan.closes.map(symbol=>({symbol,side:"sell"})),...plan.orders.filter(x=>x.side==="sell")];
  const results=[...sales,...plan.orders.filter(x=>x.side==="buy")].map(o=>action(meta.session,o));
  if(dry||plan.skipped||!results.length)return {status:dry?"dry-run":plan.skipped?"skipped-band":"balanced",
    equity:state.equity,band,plan,drift:plan.drift,skipped:plan.skipped,results:[],canceled:0};
  const job:Job={...meta,started,updated:started,id:started,status:"planned",active:true,targets,band,plan,
    equity:state.equity,qty:state.qty,results,attempts:0};
  // Commit the reservation and plan together, before any outbound submission.
  const writes=await s.db.batch([
    s.db.prepare("INSERT INTO paper_execution(session,revision) SELECT ?,revision FROM paper_config WHERE id=1 AND revision=?")
      .bind(meta.session,meta.revision),
    s.db.prepare("INSERT INTO recovery(session,body,active) SELECT ?,?,1 FROM paper_config WHERE id=1 AND revision=?")
      .bind(meta.session,JSON.stringify(job),meta.revision)
  ]).catch(async error=>{if(await reserved())return null;throw error});
  if(!writes)return duplicate;
  if(!writes[0].meta.changes)throw new Stop("Configuration changed before reservation");
  const current=await advance(s,meta.session);
  return {...(current||job),managed:true,skipped:current?.status==="skipped-band",canceled:0,drift:current?.plan.drift??plan.drift};
}
async function advance(s:Services,day:string){
  const {db,broker,planner}=s;
  const key=crypto.randomUUID();
  const row=await db.prepare("UPDATE recovery SET lease=?,expires=? WHERE session=? AND active=1 AND expires<? RETURNING body")
    .bind(key,Date.now()+90000,day,Date.now()).first<{body:string}>();
  if(!row)return;
  const job:Job=JSON.parse(row.body);
  const previous=job.status;
  const ticketState=()=>JSON.stringify(job.results.map(a=>[a.orderId,a.status,a.filled]));
  const before=ticketState();
  const frozen=previous==="review";
  const executionRevision=job.executionRevision??job.revision;
  async function checkpoint(){
    const r=await db.prepare("UPDATE recovery SET body=? WHERE session=? AND lease=? AND expires>? AND EXISTS(SELECT 1 FROM paper_config WHERE COALESCE(json_extract(body,'$.executionRevision'),revision)=? AND id=1)")
      .bind(JSON.stringify(job),day,key,Date.now()+5000,executionRevision).run();
    if(!r.meta.changes)throw new Stop("Strategy revision changed or execution lock expired");
  }
  async function run():Promise<string>{
    validTargets(job.targets);
    await reconcileTickets(job,broker);
    if(frozen)return "review";
    const now=clock.parse(await broker("/v2/clock"));
    if(!Number.isFinite(Date.parse(now.timestamp))||!Number.isFinite(Date.parse(now.next_close))||Math.abs(Date.now()-Date.parse(now.timestamp))>60000)throw Error("Invalid market clock");
    const pre=!now.is_open&&dateET(now.next_open)===day&&Date.parse(now.next_open)>Date.parse(now.timestamp);
    const ended=dateET(now.timestamp)!==day||(!pre&&!now.is_open);
    const cfg=await db.prepare("SELECT COALESCE(json_extract(body,'$.executionRevision'),revision) AS rev FROM paper_config WHERE id=1").first<{rev:number}>();
    if(cfg?.rev!==executionRevision)throw new Stop("Strategy changed during execution");
    const known=new Set(job.results.filter(a=>a.orderId).map(a=>a.orderId));
    const history=z.array(z.object({id:z.string(),status:z.string().optional(),filled_qty:z.coerce.number().finite().nonnegative().optional()})).parse(await broker("/v2/orders?status=all&limit=100&after="+encodeURIComponent(job.started)));
    const open=await openOrders(broker);
    if(open.some(o=>!pending.has(o.status)))throw new Stop("Open order changing or unverified. Review broker activity.");
    if(history.length>=100||[...history,...open].some(o=>!known.has(o.id)))
      throw new Stop("Unrecognized broker activity. Check account orders.");
    for(const a of job.results){
      if(!a.orderId)continue;
      const latest=history.find(o=>o.id===a.orderId);
      if(latest?.status&&!pending.has(latest.status)&&latest.status!=="filled")
        throw new Stop(a.symbol+" order "+latest.status+" in broker history");
      const live=open.find(o=>o.id===a.orderId);
      if(!latest||latest.status!==a.status||latest.filled_qty!==a.filled||
         (pending.has(a.status)?live?.status!==a.status:!!live))
        throw Error("Broker snapshots disagree");
    }
    const state=await snapshot(broker);
    assertPositions(job,state.qty);
    job.equity=state.equity;
    const tolerance=Math.max(.005,job.band);
    const acceptable=(values:Record<string,number>)=>{
      const residual=planner(state.equity,values,job.targets,{band:tolerance});
      return !residual.orders.length&&!residual.closes.length;
    };
    // The session boundary stops new orders, not reconciliation of existing tickets.
    if(ended){
      if(job.results.every(a=>a.status==="filled")&&acceptable(state.values))return "filled";
      throw new Stop("Session ended with unfinished orders or residual drift. Review holdings.");
    }
    const sent=job.results.filter(a=>a.status!=="waiting");
    const fresh=planner(state.equity,state.values,job.targets,{band:sent.length?0:job.band});
    if(!sent.length){
      job.plan=fresh;
      if(fresh.skipped||(!fresh.orders.length&&!fresh.closes.length)){
        job.results=[];
        return fresh.skipped?"skipped-band":"balanced";
      }
    }
    const allowed=new Set(job.results.filter(a=>a.side==="sell"&&a.status==="waiting").map(a=>a.symbol));
    const unsent=[...fresh.closes.map(symbol=>({symbol,side:"sell"})),...fresh.orders.filter(o=>o.side==="sell")]
      .filter(o=>allowed.has(o.symbol));
    const sales=[...sent.filter(a=>a.side==="sell"),...unsent.map(o=>action(day,o))];
    const sellPhase=sales.some(a=>a.status!=="filled");
    if(sellPhase){
      job.results=[...sales,...job.results.filter(a=>a.side==="buy")];
    }else{
      if(sales.length&&pre)return "pending-sales";
      const locked=sent.filter(a=>a.side==="buy");
      if(locked.some(a=>a.status!=="filled"))return "pending-buys";
      // Simulate only purchases backed by current cash. Never add a second sale.
      const projected={...state.values};
      let available=Math.floor(state.cash*100);
      const buys:Action[]=[];
      for(const o of fresh.orders){
        if(o.side!=="buy"||sent.some(x=>x.symbol===o.symbol))continue;
        const cents=Math.min(available,Math.round((o.notional??0)*100));
        if(cents<100)continue;
        available-=cents;
        projected[o.symbol]=(projected[o.symbol]??0)+cents/100;
        buys.push(action(day,{...o,notional:cents/100}));
      }
      if(!acceptable(projected))throw new Stop("Projected holdings outside tolerance. Review before additional sales.");
      job.results=[...sales,...locked,...buys];
      if(!buys.length)return "filled";
    }
    const closeDeadline=Date.parse(now.next_close)-5000;
    const queue=job.results.filter(a=>a.status==="waiting"&&a.side===(sellPhase?"sell":"buy"));
    for(const a of queue){
      if(!pre&&Date.now()>=closeDeadline)throw new Stop("Market closing");
      // An uncertain request is looked up by client ID on the next tick, never resubmitted.
      a.status="confirming";
      await checkpoint();
      // A slow database write can cross the submission deadline.
      if(!pre&&Date.now()>=closeDeadline){
        a.status="waiting";
        throw new Stop("Market closing before submission");
      }
      const size=a.notional?{notional:a.notional}:{qty:state.qty[a.symbol]};
      verify(a,await broker("/v2/orders","POST",{symbol:a.symbol,side:a.side,...size,type:"market",time_in_force:"day",client_order_id:a.client}));
      await checkpoint();
      // Refresh order history, open orders, positions, cash and clock before
      // the next submission. Pending buys must settle before cash is reused.
      if(queue.length>1)return run();
    }
    if(queue.length){
      for(const a of queue)if(a.status!=="filled")verify(a,await broker("/v2/orders/"+a.orderId));
      if(job.results.filter(a=>a.side===(sellPhase?"sell":"buy")).every(a=>a.status==="filled"))return run();
    }
    return sellPhase?"pending-sales":"pending-buys";
  }
  try{
    if(!frozen)delete job.error;
    job.status=await run();
    // Give an accepted ticket time to settle without resubmitting it.
    for(let poll=0;poll<2 && s.waitForFill && ["pending-sales","pending-buys"].includes(job.status);poll++){
      await s.waitForFill();
      job.status=await run();
    }
    job.attempts=0;
  }catch(e){
    job.attempts++;
    const stop=frozen||e instanceof Stop||job.attempts>=3;
    job.status=stop?"review":"confirming";
    if(!frozen||e instanceof Stop)job.error=e instanceof Stop?e.message:stop?"Broker state unverified after three checks. Review orders.":"Rechecking broker state. No blind retries.";
  }
  job.active=!["filled","review","skipped-band","balanced"].includes(job.status);
  job.monitoring=job.status==="review"&&job.results.some(unresolved);
  job.updated=new Date().toISOString();
  const ticketChanged=ticketState()!==before;
  const changed=job.status!==previous||ticketChanged;
  job.progressOnly=job.status===previous&&!frozen&&ticketChanged;
  if(changed)job.id=job.updated+"#"+job.status;
  const body=JSON.stringify(job);
  const writes=[db.prepare("UPDATE recovery SET body=?,active=? WHERE session=? AND lease=?").bind(body,Number(job.active||job.monitoring),day,key)];
  if(changed)writes.push(db.prepare("INSERT INTO recovery_events(id,body) SELECT ?,body FROM recovery WHERE session=? AND lease=?").bind(job.id,day,key));
  writes.push(db.prepare("UPDATE recovery SET lease='',expires=0 WHERE session=? AND lease=?").bind(day,key));
  const saved=await db.batch(writes);
  if(!saved[0].meta.changes)return;
  if(changed&&!job.progressOnly)await s.notify(job).catch(()=>console.error("Recovery notice queued for scheduled delivery"));
  return job;
}
export async function resume(s:Services){
  // Process today's deadline first. Page older records without a fixed cutoff.
  let before="9999-12-31";
  for(;;){
    const rows=await s.db.prepare("SELECT session FROM recovery WHERE active=1 AND session<? ORDER BY session DESC LIMIT 8").bind(before).all<{session:string}>();
    for(const row of rows.results){
      before=row.session;
      try{await advance(s,row.session)}
      catch{console.error("Recovery check failed for session",row.session)}
    }
    if(rows.results.length<8)break;
  }
}
export async function tracking(db:D1Database){
  const latest=await db.prepare("SELECT body FROM recovery ORDER BY session DESC LIMIT 1").first<{body:string}>();
  const events=await db.prepare("SELECT body FROM recovery_events WHERE rowid IN (SELECT rowid FROM recovery_events WHERE coalesce(json_extract(body,'$.progressOnly'),0)=0 ORDER BY rowid DESC LIMIT 30) OR rowid IN (SELECT rowid FROM recovery_events ORDER BY rowid DESC LIMIT 30) ORDER BY rowid DESC").all<{body:string}>();
  return {latest:latest?JSON.parse(latest.body) as Job:null,events:events.results.map(x=>JSON.parse(x.body) as Job)};
}
