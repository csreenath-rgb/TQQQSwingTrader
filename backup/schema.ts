import { z } from "zod";

const number = z.number().finite();
const word = z.string().regex(/^[a-zA-Z0-9_.-]{1,48}$/);
const flag = z.boolean();
export const params = z.object({
  initialCapital: number, startDate: word, endDate: word, enginePct: number,
  anchorKey: word, anchorYield: number, smaWindow: number, volWindow: number,
  volThresh: number, rsiWindow: number, rsiOverheat: number, rsiOversold: number,
  wTrend: number, wVol: number, wRsiHot: number, wRsiCold: number,
  vixThresh: number, lookup: z.array(z.object({ h: number, f: number }).strict()).min(1).max(50),
  vetoRsiOversold: flag, safetySwitch: flag, jepqRouteIncome: flag,
  whipsaw: flag, whipsawDetector: word, adxWindow: number, adxThresh: number,
  erWindow: number, erThresh: number, rebalance: word, executeTiming: word,
  rebalanceBand: number, signalLagDays: number, accountType: word, stRate: number,
  ltRate: number, incomeRate: number, tradingCostBps: number, extraMgmtFeePct: number, riskFreePct: number,
  // Added later: optional so versions saved before them stay valid.
  trendBuffer: number.optional(), bearShortOnly: flag.optional(), closeFill: z.enum(["realistic", "exact"]).optional()
}).strict();
export const versionsSchema = z.array(z.object({
  id: z.string().regex(/^v\d+(_\d+)?$/),
  name: z.string().min(1).max(160).regex(/^[^<>\x00-\x1f]+$/),
  color: z.string().regex(/^#[a-fA-F0-9]{6}$/), params
}).strict()).refine(list => new Set(list.map(v => v.id)).size === list.length);
export type Versions = z.infer<typeof versionsSchema>;
export const sha = z.string().regex(/^[a-f0-9]{40}$/);
export const requestSchema = z.object({ base: sha, versions: versionsSchema }).strict();
export const fileSchema = z.object({ versions: versionsSchema, savedAt: z.string().datetime().optional() });
export const endpoint = "https://api.github.com/repos/csreenath-rgb/TQQQSwingTrader/contents/data/versions.json";
