import type { D1Database } from "@cloudflare/workers-types";
import { z } from "zod";

const channel = z.enum(["email","telegram"]);
const event = z.object({
  id:z.string().min(1).max(128), channel, ok:z.boolean(),
  detail:z.enum(["accepted","inbox","authentication","configuration","rejected","connection","partial"])
}).strict().refine(e => e.ok === ["accepted","inbox"].includes(e.detail));
type Receipt = z.infer<typeof event>;
type Row = {channel:string; detail:string; ok:number; timestamp:number; id:string};

export async function record(db:D1Database, input:unknown) {
  const e:Receipt = event.parse(input);
  await db.prepare(`INSERT INTO notification_receipts(id,channel,ok,detail,timestamp) VALUES(?,?,?,?,?)
    ON CONFLICT(id,channel) DO UPDATE SET ok=excluded.ok,detail=excluded.detail,timestamp=excluded.timestamp
    WHERE notification_receipts.ok=0`).bind(e.id,e.channel,Number(e.ok),e.detail,Date.now()).run();
}

export async function receipts(db:D1Database, list:{id:string;telegramSent?:boolean;emailSent?:boolean;notified?:boolean}[]) {
  if (!list.length) return;
  const rows = await db.prepare("SELECT id,channel FROM notification_receipts WHERE ok=1 AND id IN ("+
    list.map(()=>"?").join(",")+")").bind(...list.map(item=>item.id)).all<Row>();
  for (const row of rows.results) {
    const item = list.find(r=>r.id===row.id);
    if (!item) continue;
    if (row.channel==="telegram") item.telegramSent=true;
    else item.emailSent=true;
    if (item.emailSent && item.telegramSent) item.notified=true;
  }
}

export async function health(db:D1Database) {
  const summary = async (name:string) => {
    const row = await db.prepare(`SELECT id,ok,detail,timestamp,
      (SELECT MAX(timestamp) FROM notification_receipts WHERE channel=? AND ok=1) AS lastSuccess
      FROM notification_receipts WHERE channel=? ORDER BY timestamp DESC,rowid DESC LIMIT 1`)
      .bind(name,name).first<Row & {lastSuccess:number|null}>();
    return row && {ok:!!row.ok,detail:row.detail,at:row.timestamp,lastSuccess:row.lastSuccess,test:row.id.startsWith("test-")};
  };
  const [email,telegram]=await Promise.all([summary("email"),summary("telegram")]);
  return {email,telegram};
}
