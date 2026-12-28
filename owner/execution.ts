import {z} from "zod";

const symbol=z.enum(["TQQQ","SQQQ","TLT","JEPQ","JEPI","QYLD","SCHD","BIL","ADX"]);
const money=z.union([z.number(),z.string().trim().min(1)]).pipe(z.coerce.number().finite());
const account=z.object({equity:money.pipe(z.number().positive()),cash:money, trading_blocked:z.literal(false),account_blocked:z.literal(false)});
const positions=z.array(z.object({symbol,market_value:money.pipe(z.number().nonnegative()),side:z.literal("long")}));
const targets=z.array(z.object({symbol,weight:z.number().positive().max(1)}).strict()).min(1).max(4);
type Target=z.infer<typeof targets>[number];
type Order={symbol:string;side:string;notional?:number};
type Plan={orders:Order[];closes:string[];skipped:boolean;drift?:number;band?:number};
type Broker=(path:string,method?:string,body?:unknown)=>Promise<unknown>;
type Planner=(equity:number,positions:Record<string,number>,targets:Target[],opts:{band:number})=>Plan;
const ticket=z.object({id:z.string().regex(/^[a-zA-Z0-9-]+$/),status:z.string(),symbol});
type Result=Order & {orderId?:string;status:string;ok:boolean;error?:string};
const rejected=new Set(["rejected","expired","canceled","suspended","stopped","done_for_day"]);
function verifyOrder(raw:unknown,expected:string) {
  const order=ticket.parse(raw);
  if(order.symbol!==expected) throw Error("Unexpected order symbol");
  return order;
}
export function validTargets(input:unknown){
  const list=targets.parse(input);
  if(new Set(list.map(t=>t.symbol)).size!==list.length || Math.abs(list.reduce((a,t)=>a+t.weight,0)-1)>0.0000001)
    throw Error("Targets must be unique and sum to 100%");
  return list;
}
async function snapshot(broker:Broker){
  const acct=account.parse(await broker("/v2/account"));
  const held=positions.parse(await broker("/v2/positions"));
  const values=Object.fromEntries(held.map(p=>[p.symbol,p.market_value]));
  if(Object.keys(values).length!==held.length || acct.cash < -1 ||
    Math.abs(acct.cash+held.reduce((sum,p)=>sum+p.market_value,0)-acct.equity)>Math.max(1,acct.equity*.005))
    throw Error("Equity, cash and positions do not reconcile");
  return {equity:acct.equity,values};
}
async function openOrders(broker:Broker){
  return z.array(ticket.extend({client_order_id:z.string()})).parse(await broker("/v2/orders?status=open&limit=500"));
}
export function outcome(results:Result[],count:number){
  if(results.length===count && results.every(r=>r.status==="filled")) return "filled";
  if(results.some(r=>r.status==="partially_filled")) return "partial";
  if(results.some(r=>!r.ok)||results.length<count) return results.some(r=>r.ok)?"partial":"failed";
  return "submitted";
}
export async function reconcile(broker:Broker,results:Result[],count:number){
  for(const item of results){
    if(!item.orderId||!item.ok||item.status==="filled") continue;
    const order=verifyOrder(await broker("/v2/orders/"+item.orderId),item.symbol);
    if(order.id!==item.orderId) throw Error("Order identity changed");
    item.status=order.status;
    item.ok=!rejected.has(order.status);
  }
  return outcome(results,count);
}
export async function execute(broker:Broker,planner:Planner,input:unknown,band:number,dry:boolean,day:string,reserve:()=>Promise<void>){
  const list=validTargets(input);
  z.number().min(0).max(1).parse(band);
  let {equity,values}=await snapshot(broker);
  let plan=planner(equity,values,list,{band});
  const results:Result[]=[];
  let canceled=0;
  const report=(status:string)=>({equity,plan,skipped:plan.skipped,drift:plan.drift,band,results,canceled,status});
  if(dry) return report("dry-run");
  const pending=await openOrders(broker);
  if(pending.length){
    if(pending.some(o=>!/^rotation-\d{4}-\d\d-\d\d-/.test(o.client_order_id)||o.client_order_id.slice(9,19)>=day))
      throw Error("Open orders require review");
    for(const order of pending){
      await broker("/v2/orders/"+order.id,"DELETE");
      const check=verifyOrder(await broker("/v2/orders/"+order.id),order.symbol);
      if(check.id!==order.id||check.status!=="canceled") throw Error("Cancellation unconfirmed");
      canceled++;
    }
    if((await openOrders(broker)).length) throw Error("Outstanding orders remain");
    ({equity,values}=await snapshot(broker));
    plan=planner(equity,values,list,{band});
  }
  if(plan.skipped) return report("skipped-band");
  const actions:Order[]=[...plan.closes.map(symbol=>({symbol,side:"close"})),
    ...plan.orders.filter(x=>x.side==="sell"),...plan.orders.filter(x=>x.side==="buy")];
  if(!actions.length) return report("balanced");
  await reserve();
  for(const a of actions){
    if(a.side==="buy"&&results.some(x=>x.side!=="buy"&&x.status!=="filled")) break;
    try{
      const raw=a.side==="close"?await broker("/v2/positions/"+a.symbol,"DELETE"):
        await broker("/v2/orders","POST",{...a,type:"market",time_in_force:"day",client_order_id:"rotation-"+day+"-"+a.symbol});
      const order=verifyOrder(raw,a.symbol);
      const item={...a,orderId:order.id,ok:!rejected.has(order.status),status:order.status};
      results.push(item);
      if(!item.ok) break;
      if(item.status!=="filled"){
        for(let i=0;i<3 && item.status!=="filled" && item.ok;i++){
          await new Promise(resolve=>setTimeout(resolve,300));
          await reconcile(broker,[item],1);
        }
        if(!item.ok) break;
      }
    }catch{
      if(results.at(-1)?.symbol!==a.symbol) results.push({...a,ok:false,status:"unverified",error:"Submission unconfirmed. Check broker orders."});
      break;
    }
  }
  const status=outcome(results,actions.length);
  if(status==="filled"){
    try{
      const after=await snapshot(broker);
      const residual=planner(after.equity,after.values,list,{band:Math.max(.005,band)});
      if(residual.orders.length||residual.closes.length) return report("review");
    }catch{return report("review");}
  }
  return report(status);
}
