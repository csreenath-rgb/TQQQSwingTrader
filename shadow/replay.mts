// Offline bootstrap for the separate historical example only. No remote writes.
import {Miniflare} from "miniflare";
import {buildSync} from "esbuild";
import {readFileSync,writeFileSync} from "node:fs";
import assert from "node:assert/strict";
import type * as Worker from "./worker.ts";
const mf=new Miniflare({modules:true,script:"export default {}",d1Databases:["LEDGER"]});
try{
 const db=await mf.getD1Database("LEDGER");
 for(const q of readFileSync("shadow/schema.sql","utf8").split(";"))if(q.trim())await db.prepare(q).run();
 const mod={exports:{}};
 Function("module",buildSync({entryPoints:["shadow/worker.ts"],bundle:true,format:"cjs",write:false}).outputFiles[0].text)(mod);
 const worker=mod.exports as typeof Worker;
 for(let i=0;i<4;i++)await worker.advance(db as unknown as Parameters<typeof worker.advance>[0],Math.floor(Date.now()/1000));
 const rows=(await db.prepare("SELECT session,stage,body FROM shadow_steps ORDER BY session,stage").all<{session:string,stage:number,body:string}>()).results;
 assert.equal(rows.length,12);
 const values=rows.map(({session,stage,body})=>{
   assert(["2026-12-22","2026-12-23","2026-12-24","2026-12-28"].includes(session));
   return "('"+session+"',"+stage+",'"+body.replaceAll("'","''")+"')";
 });
 // Reject a mixed snapshot if the scheduler already started.
 writeFileSync("node_modules/replay.sql","INSERT INTO shadow_steps(session,stage,body) VALUES "+values.join(",")+";\n");
 writeFileSync("node_modules/replay.json",JSON.stringify(rows.filter(r=>r.stage===3).map(r=>JSON.parse(r.body))));
}finally{await mf.dispose()}
