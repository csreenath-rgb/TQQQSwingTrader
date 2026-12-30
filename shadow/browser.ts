import type {Close} from "./model";
import {versions} from "./candidates";
import type {Chart} from "chart.js";
const host="https://tqqq-shadow-ledger.csreenath-rgb.workers.dev/history";
type Feed={launch:string,expected?:string,days:Close[],last:{stage:number,session:string}|null,status:{issue:string|null,checked:string}|null};
type Series={name:string,color:string,values:number[],id:string};
const el=(id:string)=>document.getElementById("shadow"+id)!;
const input=(id:string)=>el(id) as HTMLInputElement;
const pct=(x:number)=>Number.isFinite(x)?(x*100).toFixed(2)+"%":"—";
const money=(x:number)=>x.toLocaleString("en-US",{style:"currency",currency:"USD"});
const short=(n:number)=>Number.isFinite(n)?n.toFixed(2):"—";
const date=(ts:number)=>new Date(ts*1000).toLocaleDateString("en-CA",{timeZone:"America/New_York"});
let feed:Feed|undefined,account=new Map<string,number>(),chart:Chart|null=null,loading=false,failed=false;
const ratio=(a:number[],n:number,sortino=false)=>{
 if(a.length<=n||n<30)return NaN;
 const v=a.slice(-n-1),r=v.slice(1).map((x,i)=>x/v[i]-1-.043/252);
 const mean=r.reduce((a,b)=>a+b,0)/n;
 const dev=Math.sqrt(r.reduce((s,x)=>s+(sortino?Math.min(x,0):x-mean)**2,0)/n);
 return dev>0?mean*Math.sqrt(252)/dev:NaN;
};
function drawdown(a:number[]){
 let peak=0;
 return a.map(x=>{peak=Math.max(peak,x);return x/peak-1});
}
export function accountHistory(history?:{timestamp?:number[],equity?:number[]}){
 account=new Map();
 if(history?.timestamp&&history.equity?.length===history.timestamp.length){
  history.equity.forEach((v,i)=>{const t=history.timestamp![i];if(Number.isFinite(t)&&Number.isFinite(v)&&v>0)account.set(date(t),v)});
 }
 if(feed)render();
}
function render(){
 if(!feed)return;
 const replay=input("Mode").value==="replay",current=feed.days.at(-1);
 const days=feed.days.filter(d=>(d.date<feed!.launch)===replay);
 const last=days.at(-1);
 const stale=failed||!feed.status||!!feed.status.issue||(feed.expected&&(!current||current.date<feed.expected))||
   (Date.now()-Date.parse(feed.status?.checked||"")>72*3600000);
 const progress=!replay&&feed.last&&feed.last.stage<3?feed.last.session+(feed.last.stage===1?" · decision recorded":" · virtual fills recorded"):"";
 el("Status").textContent=[replay?"Historical replay · separate balances":"Forward tracking from "+feed.launch,
   last?"Last close "+last.date:"Awaiting first verified close",progress,
   stale?"Delayed · "+(failed?"refresh failed":feed.status?.issue||"waiting for verified prices"):"Up to date"].filter(Boolean).join("  ·  ");
 el("Status").style.color=stale?"var(--amber)":"var(--ink2)";
 chart?.destroy();chart=null;el("Table").replaceChildren();el("Trades").replaceChildren();
 el("Account").textContent="";el("Note").textContent="";el("Candidate").hidden=true;
 const range=input("Range").value,custom=range==="custom";
 el("Dates").hidden=!custom;
 let selected=days;
 if(custom)selected=days.filter(d=>(!input("Start").value||d.date>=input("Start").value)&&(!input("End").value||d.date<=input("End").value));
 else if(range==="ytd"&&last)selected=days.filter(d=>d.date.slice(0,4)===last.date.slice(0,4));
 else if(range!=="all")selected=days.slice(-Number(range)-1);
 const end=selected.at(-1);
 el("Plot").hidden=!end;
 if(!end){el("Account").textContent=days.length?"No sessions in this interval.":"Select Historical replay to inspect the four-session validation run.";return}
 const dates=selected.map(d=>d.date);
 const series:Series[]=versions.map(v=>({name:v.name,id:v.id,color:v.color,values:selected.map(d=>d.accounts.find(a=>a.id===v.id)!.value)}));
 series.push({name:"QQQ",id:"qqq",color:"#64748b",values:selected.map(d=>d.qqq)});
 const actual=dates.map(d=>account.get(d));
 if(actual.every(x=>x!==undefined)){
   const values=(actual as number[]).map(v=>100000*v/actual[0]!);
   series.push({name:"Alpaca · rebased",color:"#dd5600",values,id:"alpaca"});
   const ref=series[0].values;
   el("Account").textContent="Alpaca normalized to $100,000 at the first shared close. Return gap vs 85/15 over shared closes "+pct(values.at(-1)!/values[0]-ref.at(-1)!/ref[0])+". Deposits and withdrawals affect the comparison.";
 }else el("Account").textContent=account.size?"Alpaca history incomplete for this interval. Select a shorter shared interval.":"Sign in to add your read-only Alpaca equity history.";
 const table=el("Table") as HTMLTableElement;
 const row=(label:string,values:string[],heading=false)=>{
   const tr=table.insertRow();
   [label,...values].forEach((x,i)=>{const cell=document.createElement(heading?"th":"td");cell.textContent=x;
    if(heading&&i)cell.style.borderTop="4px solid "+series[i-1].color;tr.append(cell)});
 };
 const origin=selected[0]===days[0]&&!series.some(s=>s.id==="alpaca");
 const base=(s:Series)=>origin?100000:s.values[0];
 const tracks=series.map(s=>origin?[100000,...s.values]:s.values);
 const span=tracks[0].length-1;
 const returns=(a:number[],n:number)=>a.length>n?a.at(-1)!/a.at(-1-n)!-1:NaN;
 const dds=tracks.map(drawdown);
 row("Through "+end.date,series.map(s=>s.name),true);
 row("Value",series.map(s=>money(s.values.at(-1)!)));
 row("Daily change",tracks.map(a=>a.length>1?money(a.at(-1)!-a.at(-2)!):"—"));
 for(const [name,n] of [["Daily",1],["5 sessions",5],["21 sessions",21],["Selected return",span]] as const)
   row(name,tracks.map(a=>n?pct(returns(a,n)):"—"));
 row("Current drawdown",dds.map(a=>pct(a.at(-1)!)));
 row("Maximum drawdown",dds.map(a=>pct(Math.min(...a))));
 row("Sharpe",tracks.map(a=>short(ratio(a,span))));
 row("Sortino",tracks.map(a=>short(ratio(a,span,true))));
 row("Calmar",tracks.map((a,i)=>span>=252&&Math.min(...dds[i])<0?short(((a.at(-1)!/a[0])**(252/span)-1)/-Math.min(...dds[i])):"—"));
 const prior=origin?undefined:selected[0];
 for(const key of ["rebalances","fees","distributions"] as const)row({fees:"Trading costs",rebalances:"Rebalances",distributions:"Distributions"}[key],series.map(s=>{
  const a=end.accounts.find(a=>a.id===s.id);if(!a)return "—";
  const value=a[key]-(prior?.accounts.find(x=>x.id===s.id)?.[key]??0);return key==="rebalances"?String(value):money(value);
 }));
 if(span>=60){
   const sorted=series.slice(0,versions.length).map((s,i)=>({name:s.name,growth:s.values.at(-1)!/base(s),risk:Math.min(...dds[i]),sortino:ratio(tracks[i],span,true),
    recovery:dds[i].reduce(([n,m],v)=>[v<0?n+1:0,Math.max(m,v<0?n+1:0)],[0,0])[1]}));
   const top=(key:"growth"|"risk"|"sortino"|"recovery")=>sorted.filter(x=>Number.isFinite(x[key])).sort((a,b)=>(b[key]-a[key])*(key==="recovery"?-1:1))[0]?.name??"—";
   el("Account").textContent+=" Leaders · return "+top("growth")+" · smallest loss "+top("risk")+" · Sortino "+top("sortino")+" · shortest underwater streak "+top("recovery")+".";
 }
 const view=input("View").value;
 const relative=view==="relative",daily=view==="daily",rolling=view.startsWith("roll"),allocation=view==="allocation";
 const ref=series[0];
 const lines=series.map((s,i)=>({label:s.name,borderColor:s.color,backgroundColor:s.color,borderWidth:2,borderDash:s.id.startsWith("bear")?[6,4]:[],
   pointStyle:s.id.startsWith("bear")?"triangle" as const:"circle" as const,
   pointRadius:dates.length<20?(s.id.startsWith("bear")?6:3):0,
   data:s.values.map((x,k)=>{
    if(view==="growth")return x;
    if(view==="drawdown")return 100*dds[i][k+Number(origin)];
    if(relative)return 100*(x/base(s)-ref.values[k]/base(ref));
    if(daily)return k||origin?100*(x/(k?s.values[k-1]:base(s))-1):null;
    const n=Number(view.slice(4)),a=tracks[i].slice(Math.max(0,k+Number(origin)-n),k+Number(origin)+1);
    const v=ratio(a,n);return Number.isFinite(v)?v:null;
   })}));
 el("Candidate").hidden=!allocation;
 const sets=allocation?["TQQQ","SQQQ","JEPQ","TLT","BIL","Cash"].map((s,i)=>({label:s,backgroundColor:["#215bd4","#dc2626","#008269","#7c3aed","#c78c11","#64748b"][i],
   data:selected.map(d=>{
     const a=d.accounts.find(a=>a.id===input("Candidate").value)!;
     return 100*(s==="Cash"?a.cash/a.value:(a.weights as Record<string,number>)[s]);
   })})):lines;
 const C=(window as unknown as {Chart:typeof Chart}).Chart;
 el("Note").textContent=dates[0]+" – "+end.date+" · "+dates.length+" closes · "+(origin?"From initial cash":"From first selected close")+
    (rolling&&span<Number(view.slice(4))?" · More sessions needed for rolling Sharpe":"");
 if(C)chart=new C("shadowChart",{type:daily||allocation?"bar":"line",data:{labels:dates,datasets:sets},
   options:{animation:false,responsive:true,maintainAspectRatio:false,interaction:{mode:"index",intersect:false},
     scales:{x:{stacked:allocation,ticks:{maxTicksLimit:8}},y:{stacked:allocation,title:{display:true,text:view==="growth"?"USD":rolling?"Sharpe":relative?"Percentage points":"Percent"}}}}});
 el("Trades").textContent=selected.slice().reverse().flatMap(d=>d.accounts.filter(a=>a.trades.length).map(a=>
   d.date+" · "+versions.find(v=>v.id===a.id)!.name+" · "+a.trades.map(t=>(t.shares>0?"Buy ":"Sell ")+Math.abs(t.shares).toFixed(4)+" "+t.symbol+" @ "+money(t.price)).join(" / "))).join("\n")||"No rebalances in this period.";
}
async function refresh(){
 if(loading)return;
 loading=true;
 try{
   let cursor="",page:Feed&{next:string|null};
   const days:Close[]=[];
   do{
     const r=await fetch(host+"?series=6&after="+cursor,{cache:"no-store",credentials:"omit",signal:AbortSignal.timeout(15000)});
     if(!r.ok)throw Error();
     page=await r.json();
     for(const d of page.days){
       if(d.date<=(days.at(-1)?.date??"")||!versions.every(v=>d.accounts.some(a=>a.id===v.id&&Number.isFinite(a.value)&&a.value>0)))throw Error();
       days.push(d);
     }
     if(page.next&&page.next<=cursor)throw Error();
     cursor=page.next||"";
   }while(cursor);
   feed={...page,days};failed=false;
 }catch{failed=true;el("Status").textContent="Shadow feed unavailable. Retry in a few minutes."}
 finally{loading=false}
 render();
}
export function mount(){
 const select=el("Candidate") as HTMLSelectElement;
 select.replaceChildren(...versions.map(v=>new Option(v.name,v.id)));
 el("Refresh").onclick=()=>void refresh();
 for(const id of ["Mode","View","Range","Start","End","Candidate"])el(id).onchange=render;
 void refresh();
 setInterval(()=>{if(!document.hidden)void refresh()},300000);
}
