import {z} from "zod";

const receipt=z.object({ok:z.boolean(),detail:z.string(),at:z.number(),lastSuccess:z.number().nullable(),test:z.boolean()}).nullable();
const report=z.object({email:receipt,telegram:receipt});
const labels:Record<string,string>={accepted:"Provider accepted",inbox:"Inbox verified",authentication:"Authentication failed",configuration:"Missing settings",connection:"Connection failed",partial:"Some recipients rejected",rejected:"Provider rejected"};
const date=(ms:number)=>new Date(ms).toLocaleString();
export function notifications(request:(path:string, options?:RequestInit)=>Promise<unknown>, connected:()=>boolean) {
  const status=document.getElementById("deliveryStatus")!;
  const test=document.getElementById("btnPaperNotify") as HTMLButtonElement;
  let timer=0;
  async function refresh(){
    if (!connected()) {status.textContent="Sign in to check email and Telegram.";return;}
    try {
      const result=report.parse(await request("/owner/notifications",{method:"POST",body:"{}",cache:"no-store",signal:AbortSignal.timeout(15000)}));
      status.replaceChildren();
      for (const key of ["email","telegram"] as const) {
        const data=result[key], line=document.createElement("div");
        const name=key==="email"?"Email":"Telegram";
        line.dataset.level=!data?"unknown":data.ok?"ok":"warning";
        line.textContent=name+" · "+(!data?"No recorded attempts":(labels[data.detail]||"Unknown")+
          (data.test?" (test)":"")+" · "+date(data.at)+(!data.ok?" · Last success "+(data.lastSuccess?date(data.lastSuccess):"not recorded"):""));
        status.append(line);
      }
    } catch {status.textContent="Notification health unavailable. Check your Worker connection.";}
  }
  document.getElementById("refreshDelivery")!.onclick=refresh;
  test.onclick=async()=>{
    const note=document.getElementById("deliveryTest")!;
    test.disabled=true;
    try {
      await request("/notify-test",{method:"POST",body:"{}"});
      note.textContent="Test queued. Check both channel timestamps below for confirmation.";
      clearInterval(timer);
      let checks=0;
      timer=window.setInterval(()=>{void refresh(); if (++checks>=12) {clearInterval(timer);test.disabled=false;}},10000);
    } catch {note.textContent="Test request failed. Check GitHub Actions before retrying.";test.disabled=false;}
  };
  const poll=()=>{if(!document.hidden) void refresh();};
  document.addEventListener("visibilitychange",poll);
  window.setInterval(poll,300000);
  return refresh;
}
