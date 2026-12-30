import { z } from "zod";
export { ownerPanel } from "../owner/browser";
export { marketView } from "../owner/market";
export { monitor } from "../owner/alignment";
export { notifications } from "../owner/notificationPanel";
export { worker } from "../owner/preferences";
import { endpoint, fileSchema, sha, versionsSchema, type Versions } from "./schema";

type App = {
  read: () => Versions;
  replace: (versions: Versions) => void;
  connected: () => boolean;
  send: (data: string) => Promise<unknown>;
};
const revision = z.object({ sha, content: z.string() });
async function latest() {
  const result = await fetch(endpoint + "?ref=main&check=" + Date.now(), { cache: "no-store", signal: AbortSignal.timeout(15000) });
  if (!result.ok) throw Error("GitHub read failed (" + result.status + ")");
  const file = revision.parse(await result.json());
  const bytes = Uint8Array.from(atob(file.content), c => c.charCodeAt(0));
  return { ...fileSchema.parse(JSON.parse(new TextDecoder().decode(bytes))), base: file.sha };
}
const key = "lrs_backup_v1";
const stateSchema = z.object({
  base: sha.optional(), enabled: z.boolean(), recovering: z.boolean(),
  pending: z.boolean(), previous: z.string().optional(), sent: z.string().optional(),
  last: z.string().optional()
});
const encode = (v: Versions) => JSON.stringify(versionsSchema.parse(v));

export function start(app: App, fresh: boolean) {
  const status = document.getElementById("backupStatus")!;
  const toggle = document.getElementById("backupAuto") as HTMLInputElement;
  const show = (msg: string) => { status.textContent = msg; };
  let state: z.infer<typeof stateSchema>;
  try {
    state = !fresh && stateSchema.parse(JSON.parse(localStorage.getItem(key) || "null")) ||
      { enabled: false, recovering: fresh, pending: false };
  } catch {
    state = { enabled: false, recovering: fresh, pending: false };
  }
  let confirmed: ReturnType<App["read"]> | undefined;
  let prior = JSON.stringify(app.read());
  let busy = false, stale = false, changed = 0, timer = 0;
  const save = () => {
    if (stale) return;
    try { localStorage.setItem(key, JSON.stringify(state)); }
    catch { show("Browser storage unavailable. Export before closing."); }
  };
  const retry = (ms: number) => {
    clearTimeout(timer);
    timer = window.setTimeout(() => sync(), ms);
  };
  const conflict = () => show("Conflict. Local versions kept. Export first, then restore or choose Back up now to replace GitHub.");
  async function sync(mode: "auto" | "restore" | "manual" = "auto") {
    if (stale || busy) return;
    busy = true;
    clearTimeout(timer);
    const generation = changed;
    try {
      show("Checking GitHub…");
      let remote = await latest(); confirmed=remote.versions;
      if (generation !== changed || stale) return;
      const local = mode === "restore" ? "" : encode(app.read());
      const other = encode(remote.versions);
      if (mode === "restore" || state.recovering) {
        if (mode === "restore" && !confirm("Replace all local saved versions with " + remote.versions.length + " from GitHub? Export first to keep a copy.")) {
          show("Restore cancelled. Local versions kept."); return;
        }
        app.replace(remote.versions);
        prior = JSON.stringify(app.read());
      } else if (local !== other) {
        if (mode === "manual") {
          if (!confirm("Publish all " + app.read().length + " local versions to the PUBLIC repository? This replaces " + remote.versions.length + " GitHub versions, including any newer changes.")) {
            show("Backup cancelled."); return;
          }
          state.base = remote.base;
          state.pending = true;
          save();
        }
        if (!state.enabled && mode === "auto" && state.pending) { show("Local changes only · Automatic backup off"); return; }
        if (!state.pending || (state.base ? state.base !== remote.base && state.sent !== other : state.previous !== other)) return conflict();
        if (!app.connected()) { show("Pending. Connect your Worker and access token in Paper Trading."); return; }
        const body = JSON.stringify({base: remote.base, versions: JSON.parse(local)});
        if (body.length > 60000) { show("Backup too large. Export locally."); return; }
        state.base = remote.base;
        state.sent = local;
        save();
        show("Saving to GitHub…");
        await app.send(body);
        for (const delay of [6000, 9000, 15000, 20000, 30000]) {
          await new Promise(resolve => setTimeout(resolve, delay));
          if (stale) return;
          remote = await latest(); confirmed=remote.versions;
          if (remote.base !== state.base) break;
        }
        if (remote.base === state.base) { show("Pending confirmation. Check GitHub Actions or retry."); retry(120000); return; }
        if (encode(remote.versions) !== local) return conflict();
      }
      state.base = remote.base;
      state.last = remote.savedAt;
      state.recovering = false;
      state.previous = state.sent = undefined;
      state.pending = generation !== changed;
      save();
      show(state.pending ? "Newer changes pending…" : "Synced" + (state.last ? " · Last backup " + new Date(state.last).toLocaleString() : "") + (state.enabled ? "" : " · Auto backup off"));
    } catch (error) {
      if (error instanceof z.ZodError) show("Invalid strategy data. Check names and settings. No changes sent.");
      else {
        show("Pending · " + (error instanceof Error ? error.message : "Connection failed") + " · Retry");
        if (state.recovering || (state.pending && state.enabled)) retry(120000);
      }
    } finally {
      busy = false;
      if (stale) show("Another tab changed saved versions. Reload before editing.");
      else if (generation !== changed) retry(100);
    }
  }
  toggle.checked = state.enabled;
  toggle.onchange = () => {
    state.enabled = toggle.checked;
    save();
    void sync();
  };
  document.getElementById("backupNow")!.onclick = () => sync("manual");
  document.getElementById("backupRestore")!.onclick = () => sync("restore");
  document.getElementById("backupRetry")!.onclick = () => sync();
  window.addEventListener("online", () => sync());
  window.addEventListener("storage", event => {
    if (event.key === "lrs_state_v4" && event.newValue && JSON.stringify(JSON.parse(event.newValue).versions) !== prior) {
      stale = true;
      show("Another tab changed saved versions. Reload before editing.");
    }
  });
  save();
  const ready = typeof fetch === "function" ? sync() : Promise.resolve();
  return {
    remote:()=>confirmed,
    ready,
    setEnabled(enabled: boolean) {
      toggle.checked = state.enabled = enabled;
      save();
    },
    retry: () => sync(),
    stale: () => stale,
    change() {
      if (stale) { show("Another tab changed saved versions. Reload before editing."); return; }
      if (!state.pending) {
        const old = versionsSchema.safeParse(JSON.parse(prior));
        state.previous = old.success ? JSON.stringify(old.data) : undefined;
      }
      prior = JSON.stringify(app.read());
      state.pending = true;
      state.recovering = false;
      changed++;
      save();
      show("Local changes saved · Checking backup…");
      retry(350);
    }
  };
}
