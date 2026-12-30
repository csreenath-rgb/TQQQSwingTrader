import {z} from "zod";
import calendar from "./calendar.json";
import {symbols,positive,signals,versions,type Actions,type Book,type Plan,type SymbolKey} from "./model";
export const closes:Record<string,number>=calendar;
export const dates=Object.keys(closes);
const numbers=z.array(z.number().nullable());
const event=z.object({date:z.number(),amount:z.number().optional(),numerator:z.number().optional(),denominator:z.number().optional()});
const response=z.object({chart:z.object({result:z.array(z.object({
 meta:z.object({symbol:z.string()}),timestamp:z.array(z.number()),
 indicators:z.object({quote:z.array(z.object({close:numbers})),adjclose:z.array(z.object({adjclose:numbers})).optional()}),
 events:z.object({dividends:z.record(event).optional(),splits:z.record(event).optional()}).optional()
})).length(1)})});
const day=(ts:number)=>new Date(ts*1000).toISOString().slice(0,10);
type Feed=z.infer<typeof response>["chart"]["result"][number];
export function market(date:string,now:number,get:typeof fetch=fetch){
 const end=positive(closes[date]);
 const cache=new Map<string,Promise<Feed>>();
 async function read(s:SymbolKey|"^VIX",daily:boolean){
   const interval=daily?"1d":"5m",from=daily?end-380*86400:end-8*3600;
   const query="?period1="+from+"&period2="+(daily?now:Math.min(now,end+120))+"&interval="+interval+"&events=div%2Csplits";
   for(const host of ["query1","query2"]){
     try{
       const r=await get("https://"+host+".finance.yahoo.com/v8/finance/chart/"+encodeURIComponent(s)+query,
         {headers:{"User-Agent":"Mozilla/5.0","Accept":"application/json"},signal:AbortSignal.timeout(9000)});
       if(!r.ok)continue;
       const v=response.parse(await r.json()).chart.result[0];
       if(v.meta.symbol===s&&v.timestamp.length===v.indicators.quote[0].close.length)return v;
     }catch{continue}
   }
   throw Error(s+" "+interval+" market data unavailable");
 }
 function feed(s:SymbolKey|"^VIX",daily:boolean){
   const key=s+daily;
   if(!cache.has(key))cache.set(key,read(s,daily));
   return cache.get(key)!;
 }
 function actions(q:Feed){
   let split=1,dividend=0,later=1;
   for(const e of Object.values(q.events?.splits??{})){
     const ratio=positive(e.numerator)/positive(e.denominator);
     if(day(e.date)===date)split*=ratio;
     else if(day(e.date)>date)later*=ratio;
   }
   for(const e of Object.values(q.events?.dividends??{}))if(day(e.date)===date)dividend+=positive(e.amount);
   return {split,dividend:dividend*later,later};
 }
 function bar(q:Feed,cut:number){
   const i=q.timestamp.indexOf(cut-300);
   if(i<0||now<cut)throw Error(q.meta.symbol+" missing completed five-minute bar");
   return positive(q.indicators.quote[0].close[i]);
 }
 function dailyClose(q:Feed,d:string){
   return positive(q.indicators.quote[0].close[q.timestamp.findIndex(t=>day(t)===d)]);
 }
 function series(h:Feed,price:number){
   const events=actions(h);
   const adjusted=h.indicators.adjclose?.[0]?.adjclose;
   const index=new Map(h.timestamp.map((ts,i)=>[day(ts),i]));
   const expected=dates.slice(dates.indexOf(date)-220,dates.indexOf(date));
   const history=expected.map(d=>positive(adjusted?.[index.get(d)??-1]));
   // Express the intraday observation in the prior adjusted-close units.
   // The current session's eventual close is never an input.
   const previous=dailyClose(h,expected.at(-1)!);
   history.push(positive(price*history.at(-1)!/positive(previous-events.dividend/events.later)));
   return history;
 }
 async function plan():Promise<Plan>{
   const at=end-900;
   const [t,v,h,q,qh]=await Promise.all([feed("TQQQ",false),feed("^VIX",false),feed("TQQQ",true),feed("QQQ",false),feed("QQQ",true)]);
   const price=bar(t,at),vix=bar(v,at);
   return {date,at,observed:now,price:price*actions(h).later,vix,signals:signals(series(h,price),vix,series(qh,bar(q,at))),versions};
 }
 async function fill(){
   const quotes={} as Book,events={} as Actions;
   const at=end-600;
   await Promise.all(symbols.map(async s=>{
     const [bars,daily]=await Promise.all([feed(s,false),feed(s,true)]);
     const {split,dividend,later}=actions(daily);
     quotes[s]=bar(bars,at)*later;
     events[s]={split,dividend};
   }));
   return {quotes,events,at};
 }
 async function close(){
   if(now<end+3600)throw Error("Awaiting completed session");
   const quotes={} as Book;
   await Promise.all(symbols.map(async s=>{
     const h=await feed(s,true);
     quotes[s]=dailyClose(h,date)*actions(h).later;
   }));
   return quotes;
 }
 return {plan,fill,close};
}
