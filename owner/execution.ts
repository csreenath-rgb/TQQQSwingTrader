import {z} from "zod";

const symbol=z.enum(["TQQQ","SQQQ","TLT","JEPQ","JEPI","QYLD","SCHD","BIL","ADX"]);
const money=z.union([z.number(),z.string().trim().min(1)]).pipe(z.coerce.number().finite());
const account=z.object({equity:money.pipe(z.number().positive()),cash:money, trading_blocked:z.literal(false),account_blocked:z.literal(false)});
const positions=z.array(z.object({symbol,qty:money.pipe(z.number().positive()),market_value:money.pipe(z.number().nonnegative()),side:z.literal("long")}));
const targets=z.array(z.object({symbol,weight:z.number().positive().max(1)}).strict()).min(1).max(4);
export type Target=z.infer<typeof targets>[number];
export type Order={symbol:string;side:string;notional?:number};
export type Plan={orders:Order[];closes:string[];skipped:boolean;drift?:number;band?:number};
export type Broker=(path:string,method?:string,body?:unknown)=>Promise<unknown>;
export type Planner=(equity:number,positions:Record<string,number>,targets:Target[],opts:{band:number})=>Plan;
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
export async function snapshot(broker:Broker){
  const acct=account.parse(await broker("/v2/account"));
  const held=positions.parse(await broker("/v2/positions"));
  const values=Object.fromEntries(held.map(p=>[p.symbol,p.market_value]));
  if(Object.keys(values).length!==held.length || acct.cash < -1 ||
    Math.abs(acct.cash+held.reduce((sum,p)=>sum+p.market_value,0)-acct.equity)>Math.max(1,acct.equity*.005))
    throw Error("Equity, cash and positions do not reconcile");
  return {equity:acct.equity,cash:acct.cash,values,qty:Object.fromEntries(held.map(p=>[p.symbol,p.qty]))};
}
export async function openOrders(broker:Broker){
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
export async function prepare(broker:Broker,planner:Planner,input:unknown,band:number,dry:boolean){
  const targets=validTargets(input);
  z.number().min(0).max(1).parse(band);
  const state=await snapshot(broker);
  const plan=planner(state.equity,state.values,targets,{band});
  if(!dry&&(await openOrders(broker)).length) throw Error("Open orders require review");
  return {state,plan,targets};
}
