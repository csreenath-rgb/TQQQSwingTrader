import type { D1Database } from "@cloudflare/workers-types";

type Notice={id:string;session:string;subject:string;body:string;notified:boolean};
export async function checkpoint(db:D1Database){
  return db.prepare("SELECT revision,body FROM alert_checkpoint WHERE id=1").first<{revision:number;body:string}>();
}

// A single transaction publishes the checkpoint and every message. Only the
// winner of a concurrent revision check can insert events or start delivery.
export async function enqueue(db:D1Database,revision:number,state:unknown,events:Notice[]){
  const token=crypto.randomUUID();
  const writes=[db.prepare(`INSERT INTO alert_checkpoint(id,revision,body,writer) VALUES(1,1,?,?)
    ON CONFLICT(id) DO UPDATE SET revision=revision+1,body=excluded.body,writer=excluded.writer
    WHERE revision=?`).bind(JSON.stringify(state),token,revision)];
  if(events.length)writes.push(db.prepare(`INSERT INTO alert_outbox(id,body)
    SELECT json_extract(value,'$.id'),value FROM json_each(?)
    WHERE EXISTS(SELECT 1 FROM alert_checkpoint WHERE id=1 AND writer=?)`).bind(JSON.stringify(events),token));
  const batch=await db.batch(writes);
  return batch[0].meta.changes===1;
}
export async function queuedAlerts(db:D1Database){
  // Include every unacknowledged event even if it has aged off the recent list.
  const rows=await db.prepare(`SELECT body FROM alert_outbox a WHERE a.rowid IN
    (SELECT rowid FROM alert_outbox ORDER BY rowid DESC LIMIT 50)
    OR (SELECT count(*) FROM notification_receipts r WHERE r.id=a.id AND ok=1)<2
    ORDER BY a.rowid DESC`).all<{body:string}>();
  return rows.results.map(r=>JSON.parse(r.body) as Notice);
}
