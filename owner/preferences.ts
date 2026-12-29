import { z } from "zod";
import { params } from "../backup/schema";

export const worker = "https://tqqq-paper-trader.csreenath-rgb.workers.dev";
export const origin = "https://csreenath-rgb.github.io";
const id = z.string().regex(/^v\d+(_\d+)?$/);
const selection = z.record(id, z.boolean());
export const settings = z.object({
  params, theme: z.enum(["dark","light"]), auto: z.boolean(),
  compare: z.object({qqq:z.boolean(),tqqq:z.boolean(),sqqq:z.boolean().optional(),ver:selection}).strict(),
  alerts: selection, editing: id.nullable(),
  active: z.union([id,z.literal("__current"),z.literal("__worker")]).nullable(),
  defaultVersion: z.union([id,z.literal("__current")]).nullable(),
  throughLatest: z.boolean().optional(), logScale: z.boolean(), chart: z.enum(["equity","alloc","annual","drawdown"])
}).strict();
export const snapshot = z.object({revision:z.number().int().nonnegative(), settings:settings.nullable()}).strict();
export type Settings = z.infer<typeof settings>;
