import type { D1Database } from "@cloudflare/workers-types";
import {z} from "zod";
import {prepare, snapshot, openOrders, validTargets, type Broker, type Planner, type Order, type Plan, type Target} from "./execution";


type Action=Order & {client:string; orderId?:string; status:string; ok:boolean; filled:number};
type Meta={session:string;revision:number;strategy:string;trigger:string;signalDate?:string};
type Job=Meta & {id:string;started:string;updated:string;status:string;error?:string;active:boolean;
  targets:Target[];plan:Plan;band:number;equity:number;qty:Record<string,number>;results:Action[];attempts:number};
type Services={db:D1Database;broker:Broker;planner:Planner;notify:(job:Job)=>Promise<void>};
const dateET=(iso:string)=>new Date(iso).toLocaleDateString("en-CA",{timeZone:"America/New_York"});
const ticket=z.object({id:z.string().regex(/^[\w-]+$/),client_order_id:z.string(),symbol:z.string(),side:z.string(),
  status:z.string(),filled_qty:z.coerce.number().finite().nonnegative()});
const clock=z.object({is_open:z.boolean(),timestamp:z.string(),next_open:z.string(),next_close:z.string()});
const pending=new Set(["accepted","new","pending_new","partially_filled","accepted_for_bidding","pending_cancel"]);
class Stop extends Error {}
function verify(a:Action,raw:unknown){
  const o=ticket.parse(raw);
  if(o.client_order_id!==a.client||o.symbol!==a.symbol||o.side!==a.side||(a.orderId&&o.id!==a.orderId))
    throw new Stop("Broker order identity changed");
  a.orderId=o.id; a.status=o.status; a.filled=o.filled_qty;
  a.ok=pending.has(o.status)||(o.status==="filled"&&o.filled_qty>0);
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
  ]);
  if(!writes[0].meta.changes)throw new Stop("Configuration changed before reservation");
  const current=await advance(s,meta.session);
  return {...(current||job),managed:true,skipped:false,canceled:0,drift:plan.drift};
}
async function advance(s:Services,day:string){
  const {db,broker,planner}=s;
  const key=crypto.randomUUID();
  const row=await db.prepare("UPDATE recovery SET lease=?,expires=? WHERE session=? AND active=1 AND expires<? RETURNING body")
    .bind(key,Date.now()+90000,day,Date.now()).first<{body:string}>();
  if(!row)return;
  const job:Job=JSON.parse(row.body);
  const previous=job.status;
  async function checkpoint(){
    const r=await db.prepare("UPDATE recovery SET body=? WHERE session=? AND lease=? AND expires>? AND EXISTS(SELECT 1 FROM paper_config WHERE revision=? AND id=1)")
      .bind(JSON.stringify(job),day,key,Date.now()+5000,job.revision).run();
    if(!r.meta.changes)throw new Stop("Strategy revision changed or execution lock expired");
  }
  async function run():Promise<string>{
    validTargets(job.targets);
    const cfg=await db.prepare("SELECT revision FROM paper_config WHERE id=1").first<{revision:number}>();
    if(cfg?.revision!==job.revision)throw new Stop("Configuration changed during execution");
    const now=clock.parse(await broker("/v2/clock"));
    if(!Number.isFinite(Date.parse(now.timestamp))||!Number.isFinite(Date.parse(now.next_close))||Math.abs(Date.now()-Date.parse(now.timestamp))>60000)throw Error("Invalid market clock");
    const pre=!now.is_open&&dateET(now.next_open)===day&&Date.parse(now.next_open)>Date.parse(now.timestamp);
    if(dateET(now.timestamp)!==day||(!pre&&!now.is_open))throw new Stop("Trading session ended. Check broker fills.");
    const sales=job.results.filter(a=>a.side==="sell");
    for(const a of job.results){
      if(a.status==="waiting"||a.status==="filled")continue;
      verify(a,await broker(a.orderId?"/v2/orders/"+a.orderId:"/v2/orders:by_client_order_id?client_order_id="+encodeURIComponent(a.client)));
    }
    const known=new Set(job.results.filter(a=>a.orderId).map(a=>a.orderId));
    const history=z.array(z.object({id:z.string()})).parse(await broker("/v2/orders?status=all&limit=100&after="+encodeURIComponent(job.started)));
    if(history.length>=100||[...history,...await openOrders(broker)].some(o=>!known.has(o.id)))
      throw new Stop("Unrecognized broker activity. Check account orders.");
    const state=await snapshot(broker);
    assertPositions(job,state.qty);
    job.equity=state.equity;
    const sellPhase=sales.some(a=>a.status!=="filled");
    if(!sellPhase&&sales.length&&pre)return "pending-sales";
    if(!sellPhase){
      const locked=job.results.filter(a=>a.side==="buy"&&a.status!=="waiting");
      const fresh=planner(state.equity,state.values,job.targets,{band:0});
      if(fresh.closes.some(symbol=>!sales.some(a=>a.symbol===symbol))||fresh.orders.some(o=>o.side==="sell"&&(o.notional??0)>state.equity*.005))
        throw new Stop("Additional selling would be required. Review current holdings.");
      const candidates=fresh.orders.filter(o=>o.side==="buy"&&!sales.some(x=>x.symbol===o.symbol)&&!locked.some(x=>x.symbol===o.symbol));
      job.results=[...sales,...locked,...candidates.map(o=>action(day,o))];
      if(locked.some(a=>a.status!=="filled"))return "pending-buys";
      if(!candidates.length){
        const residual=planner(state.equity,state.values,job.targets,{band:Math.max(.005,job.band)});
        if(residual.orders.length||residual.closes.length)throw new Stop("Residual drift requires review");
        return "filled";
      }
    }
    const queue=job.results.filter(a=>a.status==="waiting"&&a.side===(sellPhase?"sell":"buy"));
    let cash=Math.floor(state.cash*100);
    for(const a of queue){
      if(!pre&&Date.now()>=Date.parse(now.next_close)-5000)throw new Stop("Market closing");
      if(a.side==="buy"){
        const cents=Math.min(cash,Math.round((a.notional||0)*100));
        if(cents<100)throw new Stop("Insufficient verified cash");
        a.notional=cents/100;cash-=cents;
      }
      // An uncertain request is looked up by client ID on the next tick, never resubmitted.
      a.status="confirming";
      await checkpoint();
      const size=a.notional?{notional:a.notional}:{qty:state.qty[a.symbol]};
      verify(a,await broker("/v2/orders","POST",{symbol:a.symbol,side:a.side,...size,type:"market",time_in_force:"day",client_order_id:a.client}));
      await checkpoint();
    }
    if(queue.length){
      for(const a of queue)if(a.status!=="filled")verify(a,await broker("/v2/orders/"+a.orderId));
      if(job.results.filter(a=>a.side===(sellPhase?"sell":"buy")).every(a=>a.status==="filled"))return run();
    }
    return sellPhase?"pending-sales":"pending-buys";
  }
  try{
    delete job.error;
    job.status=await run();
    job.attempts=0;
  }catch(e){
    job.attempts++;
    const stop=e instanceof Stop||job.attempts>=3;
    job.status=stop?"review":"confirming";
    job.error=e instanceof Stop?e.message:stop?"Broker state unverified after three checks. Review orders.":"Rechecking broker state. No blind retries.";
  }
  job.active=!["filled","review"].includes(job.status);
  job.updated=new Date().toISOString();
  const changed=job.status!==previous;
  if(changed)job.id=job.updated+"#"+job.status;
  const body=JSON.stringify(job);
  const writes=[db.prepare("UPDATE recovery SET body=?,active=? WHERE session=? AND lease=?").bind(body,+job.active,day,key)];
  if(changed)writes.push(db.prepare("INSERT INTO recovery_events(id,body) SELECT ?,body FROM recovery WHERE session=? AND lease=?").bind(job.id,day,key));
  writes.push(db.prepare("UPDATE recovery SET lease='',expires=0 WHERE session=? AND lease=?").bind(day,key));
  const saved=await db.batch(writes);
  if(!saved[0].meta.changes)return;
  if(changed)await s.notify(job).catch(()=>console.error("Recovery notice queued for scheduled delivery"));
  return job;
}
export async function resume(s:Services){
  const rows=await s.db.prepare("SELECT session FROM recovery WHERE active=1 ORDER BY session DESC LIMIT 2").all<{session:string}>();
  for(const row of rows.results)await advance(s,row.session);
}
export async function tracking(db:D1Database){
  const latest=await db.prepare("SELECT body FROM recovery ORDER BY session DESC LIMIT 1").first<{body:string}>();
  const events=await db.prepare("SELECT body FROM recovery_events ORDER BY rowid DESC LIMIT 30").all<{body:string}>();
  return {latest:latest?JSON.parse(latest.body) as Job:null,events:events.results.map(x=>JSON.parse(x.body) as Job)};
}
