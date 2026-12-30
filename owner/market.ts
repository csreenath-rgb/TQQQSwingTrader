import {z} from "zod";

const day=z.string().regex(/^\d{4}-\d\d-\d\d$/);
const time=z.string().regex(/^\d\d:\d\d$/);
const calendar=z.array(z.object({date:day,open:time,close:time}));
const clock=z.object({timestamp:z.string(),is_open:z.boolean()});
const ny=new Intl.DateTimeFormat("en-CA",{timeZone:"America/New_York",hour:"2-digit",hourCycle:"h23"});
const india=new Intl.DateTimeFormat("en-IN",{timeZone:"Asia/Kolkata",day:"numeric",month:"short",hour:"numeric",minute:"2-digit",hour12:true});
const ist=(ms:number)=>india.format(ms)+" IST";
const utc=(d:string,t:string)=>Date.parse(d+"T"+t+":00Z");
function eastern(d:string,t:string){
 // Determine the offset at noon UTC on the session date, including daylight saving.
 const offset=12-Number(ny.format(utc(d,"12:00")));
 return utc(d,t)+offset*3600000;
}
export function marketSnapshot(raw:unknown,rows:unknown,today:string){
 const c=clock.parse(raw),now=Date.parse(c.timestamp);
 const days=calendar.parse(rows).sort((a,b)=>a.date.localeCompare(b.date));
 const previous=days.filter(d=>d.date<today).at(-1)?.date;
 const sessions=days.filter(d=>d.date>=today).map(d=>({
   date:d.date,open:eastern(d.date,d.open),close:eastern(d.date,d.close)
 }));
 if(!previous||!Number.isFinite(now)||!sessions.length)throw Error("Incomplete exchange calendar");
 return {now,previous,today,open:c.is_open,sessions};
}
const snapshot=z.object({now:z.number(),previous:day,today:day,open:z.boolean(),
 sessions:z.array(z.object({date:day,open:z.number(),close:z.number()})).min(1)});
type Run={session:string,status:string,dry?:boolean,strategy?:string,id:string,started?:string,active?:boolean};
export function marketView(raw:unknown,asOf:string,active:{name:string,params:{executeTiming?:string}}|null,
 since:string|null,runs:Run[]|null,now=Date.now()){
 const parsed=snapshot.safeParse(raw);
 const unavailable={market:"Market status unavailable",reason:"Connect or refresh to verify the exchange clock.",next:"Schedule unavailable",pending:""};
 if(!parsed.success || Math.abs(parsed.data.now-now)>90000)return unavailable;
 const m=parsed.data, current=m.sessions.find(d=>d.date===m.today);
 const open=m.open && current && now>=current.open && now<current.close;
 const nextOpen=m.sessions.find(d=>d.open>now);
 const market=open?"Market open · closes "+ist(current!.close):
   "Market closed"+(nextOpen?" · next open "+ist(nextOpen.open):"");
 const reasons=[];
 if(!open)reasons.push("Manual orders require an open session.");
 const required=current&&now>=current.close?m.today:m.previous;
 if(asOf!==required)reasons.push("Dashboard close "+asOf+" · required "+required+". Refresh market data before submitting.");
 const real=(runs??[]).filter(r=>!r.dry);
 const same=active?.params.executeTiming==="sameClose";
 let next="No scheduled check found";
 for(const d of m.sessions){
   if(real.some(r=>r.session===d.date&&r.status!=="error"))continue;
   const ticks=same?[20,15,10].map(n=>d.close-n*60000):[utc(d.date,"13:00"),utc(d.date,"13:15")];
   const check=ticks.find(t=>t>now);
   if(check){
     next="Next scheduled check · "+ist(check)+(same?" · near close":" · market open "+ist(d.open));
     break;
   }
 }
 const match=real.find(r=>r.strategy===active?.name&&Date.parse(r.started||r.id)>=Date.parse(since||""));
 let pending="";
 if(active&&since){
   if(!runs)pending="Execution history unavailable";
   else if(!match)pending="Saved · awaiting first strategy evaluation";
   else if(match.status==="filled")pending="Orders filled · "+match.session;
   else if(["balanced","skipped-band","skipped-cadence"].includes(match.status))pending="Evaluated · no orders needed · "+match.session;
   else pending="Execution "+match.status+" · "+match.session+" · see run history";
 }
 return {market,reason:reasons.join(" "),next:active?next:"Save a strategy to see its schedule.",pending};
}
