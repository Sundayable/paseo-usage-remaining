import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const RemainingToneSchema = z.enum(["default", "ok", "warning", "danger"]);

export const RemainingRowSchema = z.object({
  id: z.string(),
  brand: z.enum(["claude", "fable", "codex", "grok", "cursor", "gemini"]),
  group: z.enum(["session", "weekly"]),
  label: z.string(),
  remainingText: z.string(),
  remainingPct: z.number().nullable(),
  resetAt: z.string().nullable(),
  resetIso: z.string().nullable().optional(),
  detail: z.string().nullable(),
  tone: RemainingToneSchema,
  status: z.enum(["available", "unavailable", "error"]),
  observedAt: z.number().nullable().optional(),
  // The account is rejecting requests until resetIso because this window is used up.
  limit: z.object({ window: z.enum(["session", "weekly"]), resetIso: z.string() }).optional(),
  accountScope: z.literal("sundayable-team").optional(),
});

export const UsageSnapshotSchema = z.object({
  fetchedAt: z.string(),
  pillText: z.string(),
  rows: z.array(RemainingRowSchema),
});

export const listUsage = defineRpc({
  name: "usage.list",
  input: z.object({ force: z.boolean().optional(), claudeContext: z.enum(["workers", "sundayable-team"]).optional() }),
  output: UsageSnapshotSchema,
});

export type RemainingRow = z.infer<typeof RemainingRowSchema>;
export type UsageSnapshot = z.infer<typeof UsageSnapshotSchema>;
