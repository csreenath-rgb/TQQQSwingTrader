import "../src/engine.js";
import candidates from "../data/comparison_versions.json";
export const tickers=["TQQQ","SQQQ","JEPQ","TLT","BIL"] as const;
export type Ticker=typeof tickers[number];
export type Prices=Record<Ticker,number>;
export type Book=Prices & {QQQ:number};
export const symbols=[...tickers,"QQQ"] as const;
export type SymbolKey=typeof symbols[number];
export type Actions=Record<SymbolKey,{split:number,dividend:number}>;
export function prices(fn:(s:Ticker)=>number):Prices {
 return {TQQQ:fn("TQQQ"),SQQQ:fn("SQQQ"),JEPQ:fn("JEPQ"),TLT:fn("TLT"),BIL:fn("BIL")};
}
type Params=typeof candidates[number]["params"];
type Target={tqqq:number,sqqq:number,jepq:number,tlt:number,bil:number,vol:number,rsi:number,h:number,below:boolean};
const engine=(globalThis as unknown as {Engine:{
 computeIndicators:(px:number[],s:number,r:number,v:number)=>unknown;
 targetWeights:(i:number,ind:unknown,d:{tqqq:number[],vix:number[]},p:Params)=>Target;
 volatilityAllocation:(t:Target,pct:number)=>Target;
}}).Engine;
import {versions} from "./candidates";
export {versions};
export function positive(n:unknown):number{
 if(typeof n!=="number"||!Number.isFinite(n)||n<=0)throw Error("Missing or invalid market value");
 return n;
}
export function signals(history:number[],vix:number,qqq:number[]){
 if(qqq.length!==history.length)throw Error("Unaligned QQQ history");
 const window=qqq.slice(-200).map(positive);
 const bear=window.at(-1)!<window.reduce((s,v)=>s+v,0)/200;
 if(history.length<201)throw Error("Not enough signal history");
 history.forEach(positive);
 const i=history.length-1;
 const input={tqqq:history,vix:Array(history.length).fill(positive(vix))};
 return versions.map(({id,params:p,dynamic})=>{
   if(p.whipsaw||p.anchorKey!=="jepq"||p.trendBuffer||p.rebalance!=="signal")throw Error("Unsupported frozen comparison rules");
   const ind=engine.computeIndicators(history,p.smaWindow,p.rsiWindow,p.volWindow);
   const base=engine.targetWeights(i,{...ind as object,bear:{[i]:bear}},input,p);
   const t=dynamic?engine.volatilityAllocation(base,p.enginePct):base;
   const target={TQQQ:t.tqqq,SQQQ:t.sqqq,JEPQ:t.jepq,TLT:t.tlt,BIL:t.bil};
   if(![t.h,t.vol,t.rsi].every(Number.isFinite)||Object.values(target).some(n=>!(n>=0&&n<=1))||
      Math.abs(Object.values(target).reduce((a,b)=>a+b)-1)>1e-9)throw Error("Invalid target");
   return {id,target,vol:t.vol,rsi:t.rsi,below:t.below,score:t.h};
 });
}
export type Plan={date:string,at:number,observed:number,price:number,vix:number,signals:ReturnType<typeof signals>,versions:typeof versions};
type Trade={symbol:Ticker,shares:number,price:number,cost:number,realized:number};
export type Portfolio={id:string,qty:Prices,basis:Prices,cash:number,fees:number,distributions:number,rebalances:number,
 trades:Trade[],drift:number};
export type Fill={at:number,observed:number,quotes:Book,actions:Actions,accounts:Portfolio[],indexUnits:number};
export type Close={date:string,at:number,observed:number,quotes:Book,accounts:(Portfolio&{value:number,weights:Prices})[],indexUnits:number,qqq:number};
const sum=(fn:(s:Ticker)=>number)=>tickers.reduce((a,s)=>a+fn(s),0);
export function execute(plan:Plan,old:Close|null,quotes:Book,actions:Actions,at:number,observed:number):Fill{
 if(at<=plan.at||observed<at)throw Error("Invalid execution time");
 for(const s of symbols){
   positive(quotes[s]);positive(actions[s].split);
   if(!(actions[s].dividend>=0&&Number.isFinite(actions[s].dividend)))throw Error("Invalid distribution");
 }
 const accounts=plan.signals.map(({id,target})=>{
   const p=plan.versions.find(v=>v.id===id)!.params;
   const prev=old?.accounts.find(x=>x.id===id);
   if(old&&!prev)throw Error("Prior account missing");
   const qty=prices(s=>(prev?.qty[s]??0)*actions[s].split);
   // Total remaining dollar basis survives a split. Distributions accrue on the ex-date.
   const basis=prices(s=>prev?.basis[s]??0);
   const distribution=sum(s=>qty[s]*actions[s].dividend);
   const cash=(prev?.cash??p.initialCapital)+distribution;
   const value=cash+sum(s=>qty[s]*quotes[s]);
   positive(value);
   const drift=sum(s=>Math.abs(qty[s]*quotes[s]/value-target[s]));
   const trades:Trade[]=[];
   let paid=0,balance=cash;
   if(drift>p.rebalanceBand/100+1e-10){
     const fee=p.tradingCostBps/10000;
     let net=value;
     for(let n=0;n<10;n++)net=value-fee*sum(s=>Math.abs(net*target[s]-qty[s]*quotes[s]));
     for(const s of tickers){
       const next=net*target[s]/quotes[s],delta=next-qty[s];
       if(Math.abs(delta*quotes[s])<1e-8)continue;
       const cost=fee*Math.abs(delta*quotes[s]);
       const removed=delta<0?basis[s]*(-delta/qty[s]):0;
       trades.push({symbol:s,shares:delta,price:quotes[s],cost,realized:delta<0?-delta*quotes[s]-removed-cost:0});
       basis[s]=next===0?0:basis[s]-removed+(delta>0?delta*quotes[s]+cost:0);
       balance-=delta*quotes[s]+cost;paid+=cost;qty[s]=next;
     }
   }
   if(balance< -1e-6||Math.abs(balance+sum(s=>qty[s]*quotes[s])+paid-value)>1e-5)throw Error("Ledger out of balance");
   return {id,qty,basis,cash:Math.max(0,balance),fees:(prev?.fees??0)+paid,
     distributions:(prev?.distributions??0)+distribution,rebalances:(prev?.rebalances??0)+Number(trades.length>0),trades,drift};
 });
 const indexUnits=old?old.indexUnits*actions.QQQ.split*(1+actions.QQQ.dividend/quotes.QQQ):100000/quotes.QQQ;
 return {at,observed,quotes,actions,accounts,indexUnits};
}
export function mark(date:string,fill:Fill,quotes:Book,at:number,observed:number):Close{
 if(at<=fill.at||observed<at)throw Error("Incomplete close");
 symbols.forEach(s=>positive(quotes[s]));
 const accounts=fill.accounts.map(a=>{
   const value=positive(a.cash+sum(s=>a.qty[s]*quotes[s]));
   return {...a,value,weights:prices(s=>a.qty[s]*quotes[s]/value)};
 });
 return {date,at,observed,accounts,quotes,indexUnits:fill.indexUnits,qqq:fill.indexUnits*quotes.QQQ};
}
