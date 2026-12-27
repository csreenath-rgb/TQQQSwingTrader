import type { D1Database } from "@cloudflare/workers-types";
import { generateRegistrationOptions, generateAuthenticationOptions, verifyRegistrationResponse,
  verifyAuthenticationResponse } from "@simplewebauthn/server";
import { z } from "zod";
import { origin, snapshot } from "./preferences";
import { health } from "./delivery";

type Env = { OWNER: D1Database; ACCESS_TOKEN?: string };
const rpID = new URL(origin).hostname;
const token = () => crypto.randomUUID() + crypto.randomUUID();
async function digest(value: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}
export async function session(req: Request, env: Env) {
  const key = req.headers.get("x-dashboard-session");
  if (!key || key.length !== 72 || req.headers.get("origin") !== origin) return false;
  return !!await env.OWNER.prepare("SELECT 1 FROM sessions WHERE digest=? AND expires>?")
    .bind(await digest(key), Date.now()).first();
}
const proof = z.object({
  nonce:z.string().max(256),
  credential:z.object({id:z.string().max(2048),rawId:z.string(),clientExtensionResults:z.object({}),type:z.literal("public-key"),
    response:z.object({clientDataJSON:z.string()}).passthrough()}).passthrough()
});
export async function owner(req: Request, env: Env) {
  const reply = (body:unknown,status=200) => Response.json(body,{status,headers:{
    "Access-Control-Allow-Origin":origin,"Cache-Control":"no-store"
  }});
  const deny = () => reply({error:"Owner authentication required"},403);
  if (req.headers.get("origin") !== origin || req.method !== "POST") return deny();
  const action = new URL(req.url).pathname.slice("/owner/".length);
  const db = env.OWNER;
  try {
    const raw = await req.text();
    if (raw.length > 64000) return reply({error:"Request too large"},413);
    const data:unknown = JSON.parse(raw);
    if (["enroll","enroll-options","login","login-options"].includes(action)) {
      const enroll = action.startsWith("enroll");
      if (enroll && !(env.ACCESS_TOKEN && req.headers.get("x-access-token") === env.ACCESS_TOKEN)) return deny();
      if (action.endsWith("-options")) {
        const options = enroll ? await generateRegistrationOptions({
          rpID,rpName:"Rotation dashboard",userName:"Dashboard owner",
          authenticatorSelection:{residentKey:"required",userVerification:"required"},
          supportedAlgorithmIDs:[-7,-257]
        }) : await generateAuthenticationOptions({rpID,userVerification:"required"});
        await db.batch([
          db.prepare("DELETE FROM challenges WHERE expires<=?").bind(Date.now()),
          db.prepare("INSERT INTO challenges VALUES (?,?,?)").bind(options.challenge,enroll?"enroll":"login",Date.now()+120000)
        ]);
        return reply(options);
      }
      const {nonce,credential} = proof.parse(data);
      const result = await db.prepare("DELETE FROM challenges WHERE nonce=? AND purpose=? AND expires>?")
        .bind(nonce,action,Date.now()).run();
      if (result.meta.changes !== 1) return deny();
      const expected = {expectedChallenge:nonce,expectedOrigin:origin,expectedRPID:rpID,requireUserVerification:true};
      if (enroll) {
        const response = {...credential, response:z.object({clientDataJSON:z.string(),attestationObject:z.string()}).parse(credential.response)};
        const check = await verifyRegistrationResponse({...expected,response});
        if (!check.verified) return deny();
        const key = check.registrationInfo.credential;
        await db.prepare("INSERT INTO passkeys VALUES (?,?,?)")
          .bind(key.id,btoa(String.fromCharCode(...key.publicKey)),key.counter).run();
      } else {
        const row = await db.prepare("SELECT public_key,counter FROM passkeys WHERE id=?")
          .bind(credential.id).first<{public_key:string;counter:number}>();
        if (!row) return deny();
        const response = {...credential, response:z.object({clientDataJSON:z.string(),signature:z.string(),authenticatorData:z.string(),userHandle:z.string().optional()}).parse(credential.response)};
        const check = await verifyAuthenticationResponse({...expected,response,
          credential:{id:credential.id,publicKey:Uint8Array.from(atob(row.public_key),c=>c.charCodeAt(0)),counter:row.counter}});
        if (!check.verified) return deny();
        const updated = await db.prepare("UPDATE passkeys SET counter=? WHERE id=? AND counter=?")
          .bind(check.authenticationInfo.newCounter,credential.id,row.counter).run();
        if (updated.meta.changes !== 1) return deny();
      }
      const key = token();
      await db.batch([
        db.prepare("DELETE FROM sessions WHERE expires<=?").bind(Date.now()),
        db.prepare("INSERT INTO sessions VALUES (?,?)").bind(await digest(key),Date.now()+8*3600000)
      ]);
      return reply({key});
    }
    if (!await session(req,env)) return deny();
    if (action === "notifications") return reply(await health(db));
    if (action === "logout") {
      await db.prepare("DELETE FROM sessions").run();
      return reply({ok:true});
    }
    if (action === "read") {
      const row = await db.prepare("SELECT revision,body FROM preferences WHERE owner=1").first<{revision:number;body:string}>();
      if (!row) throw Error();
      return reply(snapshot.parse({revision:row.revision,settings:JSON.parse(row.body)}));
    }
    if (action === "save") {
      const value = snapshot.parse(data);
      if (!value.settings) return reply({error:"Empty settings"},400);
      const saved = await db.prepare("UPDATE preferences SET revision=revision+1,body=? WHERE owner=1 AND revision=?")
        .bind(JSON.stringify(value.settings),value.revision).run();
      if (saved.meta.changes !== 1) return reply({error:"Settings changed on another device"},409);
      return reply({revision:value.revision+1});
    }
    return deny();
  } catch (e) {
    return reply({error:e instanceof z.ZodError ? "Invalid dashboard data" : "Could not complete owner request"},400);
  }
}
