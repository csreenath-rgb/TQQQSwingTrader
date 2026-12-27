import { requestSchema } from "./schema";

interface Env { ACCESS_TOKEN?: string; GH_DISPATCH_TOKEN?: string }
export async function dispatch(req: Request, env: Env, signedIn = false): Promise<number> {
  if (!signedIn && (!env.ACCESS_TOKEN || req.headers.get("x-access-token") !== env.ACCESS_TOKEN)) return 403;
  if (req.method !== "POST") return 405;
  if (!env.GH_DISPATCH_TOKEN) return 503;
  const raw = await req.text();
  if (raw.length > 60000) return 413;
  let input: unknown;
  try { input = JSON.parse(raw); } catch { return 400; }
  const parsed = requestSchema.safeParse(input);
  if (!parsed.success) return 400;
  const result = await fetch("https://api.github.com/repos/csreenath-rgb/TQQQSwingTrader/actions/workflows/strategy-backup.yml/dispatches", {
    method: "POST",
    headers: { Authorization: "Bearer " + env.GH_DISPATCH_TOKEN, "User-Agent": "strategy-backup", "Content-Type": "application/json" },
    body: JSON.stringify({ ref: "main", inputs: { snapshot: JSON.stringify(parsed.data) } })
  });
  return result.ok ? 202 : 502;
}
