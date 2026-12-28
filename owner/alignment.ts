import { z } from "zod";
import { params } from "../backup/schema";

const strategy = z.object({ id:z.string().optional(), name: z.string().min(1), params, alert: z.boolean().optional() });
const config = z.object({
  activeStrategy: strategy.nullish(),
  alertStrategies: z.array(strategy).optional()
});

// Settings added after some strategies were saved: a missing value means the default.
const added = { trendBuffer: 0, bearShortOnly: false, closeFill: "realistic" };
export function alignment(input: unknown) {
  const parsed = config.safeParse(input);
  if (!parsed.success) return { level: "unknown", text: "Cannot verify alerts. Check the Worker configuration." };
  const active = parsed.data.activeStrategy;
  if (!active) return { level: "unknown", text: "No active paper strategy to compare with live alerts." };
  const alerts = (parsed.data.alertStrategies || []).filter(item => item.alert !== false);
  // The scheduler follows the active paper strategy when no explicit alerts are enabled.
  if (!alerts.length) return { level: "ok", text: "Alerts follow the paper strategy by default · " + active.name };
  const sameName = alerts.find(item => item.name === active.name && (!active.id || !item.id || item.id === active.id));
  const differences = sameName ? (Object.keys({ ...added, ...active.params }) as (keyof typeof active.params)[])
    .filter(k => JSON.stringify({ ...added, ...active.params }[k]) !== JSON.stringify({ ...added, ...sameName.params }[k])) : [];
  if (!sameName || differences.length || alerts.length !== 1) {
    const detail = differences.length ? " Different settings: " + differences.join(", ") + "." : "";
    return { level: "warning", text: "Alert mismatch · Paper: " + active.name + " · Live alerts: " +
      alerts.map(a => a.name).join(", ") + "." + detail + " Review the live alert selections." };
  }
  return { level: "ok", text: "Live alerts match paper trading · " + active.name };
}

export function monitor(read: () => Promise<unknown>, connected: () => boolean, local=()=>"") {
  const status = document.getElementById("alignmentStatus")!;
  let generation = 0, cached:unknown;
  function preview(){
    if(!cached || !connected())return;
    const report=alignment(cached), issue=local();
    show(issue&&report.level!=='unknown'?'warning':report.level,report.text+(issue?' · '+issue:''));
  }
  // Defer request construction until the preceding response supplies its revision.
  let queue: Promise<void> = Promise.resolve();
  function show(level: string, text: string) {
    status.dataset.level = level;
    status.textContent = text + " · " + new Date().toLocaleTimeString();
  }
  async function check(write?: () => Promise<unknown>) {
    const id = ++generation;
    if (!write && !connected()) {
      show("unknown", "Sign in or connect the Worker to verify live alerts");
      return;
    }
    try {
      const operation = queue.then(write || read);
      queue = operation.then(() => undefined, () => undefined);
      const result = await operation;
      if (id === generation) {
        cached=write ? z.object({cfg:z.unknown()}).parse(result).cfg : result;
        preview();
      }
      return result;
    } catch (error) {
      if (id === generation) show("unknown", "Unable to verify live alerts. Check your Worker connection.");
      if (write) throw error;
    }
  }
  document.getElementById("checkAlignment")!.onclick = () => check();
  const refresh = () => { if (!document.hidden && connected()) void check(); };
  document.addEventListener("visibilitychange", refresh);
  window.addEventListener("online", refresh);
  window.setInterval(refresh, 300000);
  return Object.assign(check,{preview});
}
