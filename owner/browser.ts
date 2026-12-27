import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { z } from "zod";
import { worker, origin, settings, snapshot, type Settings } from "./preferences";

interface Dashboard {
  read(): Settings;
  apply(value:Settings): void;
  connect(): void;
  token(): string;
  ready: Promise<void>;
}
const key = "lrs_owner_session";
const draftKey = "lrs_owner_pending";
export function ownerPanel(app:Dashboard) {
  const get = (id:string) => document.getElementById(id)!;
  if (location.origin !== origin || !window.PublicKeyCredential) return;
  get("ownerPanel").hidden = false;
  let session = localStorage.getItem(key) || "";
  let revision = -1, prior = "", saving = false, timer = 0, conflict = false;
  const show = (msg:string) => { get("ownerStatus").textContent = msg; };
  const buttons = () => {
    get("ownerLogout").hidden = !session;
    get("ownerLogin").hidden = !!session;
    get("ownerEnroll").hidden = !!session;
    get("ownerRestore").hidden = !session;
    get("ownerSave").hidden = !session;
  };
  const forget = () => {
    session = "";
    revision = -1;
    localStorage.removeItem(key);
    buttons();
  };
  async function request(action:string, data:unknown = {}, token = "") {
    const response = await fetch(worker + "/owner/" + action,{
      method:"POST", redirect:"error", cache:"no-store",signal:AbortSignal.timeout(20000),
      headers:{"content-type":"application/json",...(token ? {"x-access-token":token} :
        session ? {"x-dashboard-session":session} : {})},body:JSON.stringify(data)
    });
    if (response.status === 403 && session) {
      forget();
      throw Error("Session expired. Sign in again.");
    }
    if (response.status === 409) {
      conflict = true;
      throw Error("Settings changed elsewhere. Restore cloud settings or save this device’s settings explicitly.");
    }
    if (!response.ok) throw Error(token ? "Registration failed. Check your Worker access token." : "Owner request failed. Sign in again or retry.");
    return response.json();
  }
  function fail(e:unknown) {
    show(e instanceof z.ZodError ? "Settings could not be validated." :
      e instanceof Error ? e.message : "Could not sync settings.");
  }
  const read = () => settings.parse(app.read());
  async function save(force = false) {
    if (!session || saving || (!force && (revision < 0 || conflict))) return;
    saving = true;
    try {
      const value = read();
      const body = JSON.stringify(value);
      if (force && (conflict || revision < 0)) {
        const current = snapshot.parse(await request("read"));
        if (!confirm("Replace private cloud settings with this device’s settings?")) return;
        revision = current.revision;
      } else if (!force && prior === body) return;
      localStorage.setItem(draftKey,JSON.stringify({revision,settings:value}));
      show("Saving private settings…");
      const result = await request("save",{revision,settings:value});
      revision = z.number().int().parse(result.revision);
      prior = body;
      conflict = false;
      localStorage.removeItem(draftKey);
      show("Signed in · Settings saved");
      if (JSON.stringify(read()) !== prior) schedule();
    } catch(e) { fail(e); }
    finally { saving = false; }
  }
  function schedule() {
    if (!session || revision < 0 || conflict) return;
    clearTimeout(timer);
    timer = window.setTimeout(() => save(),500);
  }
  async function load(explicit = false) {
    if (saving) return;
    if (explicit && !confirm("Restore private cloud settings and discard pending preference edits? Saved versions stay local.")) return;
    clearTimeout(timer);
    revision = -1;
    show("Loading private settings…");
    await app.ready;
    const cloud = snapshot.parse(await request("read"));
    const pending = !explicit && localStorage.getItem(draftKey);
    const draft = pending ? snapshot.parse(JSON.parse(pending)) : null;
    revision = cloud.revision;
    conflict = false;
    if (explicit) localStorage.removeItem(draftKey);
    const value = draft?.settings || cloud.settings;
    if (value) app.apply(value);
    app.connect();
    prior = JSON.stringify(cloud.settings);
    if (draft && draft.revision !== revision && JSON.stringify(draft.settings) !== prior) {
      conflict = true;
      show("Unsaved preferences differ from the cloud. Restore or save this device’s settings.");
    } else if (!cloud.settings || draft) await save(true);
    else show("Signed in · Settings restored");
  }
  async function signIn(enroll:boolean) {
    const token = enroll ? app.token() : "";
    if (enroll && !token) {
      show("Enter your existing owner token in Paper Trading, then choose Create passkey again.");
      get("paperToken").focus();
      return;
    }
    show("Waiting for your passkey…");
    const mode = enroll ? "enroll" : "login";
    const options = await request(mode+"-options",{},token);
    const credential = enroll ? await startRegistration({optionsJSON:options}) : await startAuthentication({optionsJSON:options});
    const result = await request(mode,{nonce:options.challenge,credential},token);
    session = z.string().length(72).parse(result.key);
    localStorage.setItem(key,session);
    buttons();
    await load();
  }
  get("ownerLogin").onclick = () => signIn(false).catch(fail);
  get("ownerEnroll").onclick = () => signIn(true).catch(fail);
  get("ownerRestore").onclick = () => load(true).catch(fail);
  get("ownerSave").onclick = () => save(true);
  get("ownerLogout").onclick = async () => {
    if (!confirm("Revoke all dashboard sessions on every device?")) return;
    try {
      clearTimeout(timer);
      await save();
      await request("logout");
      forget();
      location.reload();
    } catch(e) { fail(e); }
  };
  window.addEventListener("online",schedule);
  window.addEventListener("storage",e=>{ if(e.key===key && e.newValue!==session) location.reload(); });
  document.addEventListener("change",schedule);
  document.addEventListener("click",event=>{
    if ((event.target as Element).closest("#chartTabs, #themeToggle, #btnReset, #btnNl, #btnSave, #btnUpdate, #versionChips")) schedule();
  });
  buttons();
  if (session) load().catch(fail);
  return {
    session: () => session,
    schedule,
    expired: () => { forget(); show("Session expired. Sign in again."); }
  };
}
