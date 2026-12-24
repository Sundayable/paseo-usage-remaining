import { open, readFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { credentialKey } from "./claude-poll.ts";

// A streamed answer that began before the limit can still finish shortly after
// it, so only a response clearly later than the last rejection is evidence.
const STRAGGLER_MS = 2 * 60_000;
const TAIL_BYTES = 512 * 1024;
const MAX_FILES = 40;

// scripts/claude-context.py in the Telegram bridge pins one credential file to
// each configuration directory, so those transcripts belong to that account.
// ~/.claude is left out: the interactive login writes there too.
const CONTEXTS = [["claude-b.env", "team"], ["claude-a.env", "personal"]] as const;

type Outcome = { at: number; served: boolean };

/** Metadata of one transcript line; message text is never returned or kept. */
export function transcriptOutcome(line: string): Outcome | null {
  if (!line.includes('"assistant"')) return null;
  try {
    const entry = JSON.parse(line) as {
      type?: string; timestamp?: string; requestId?: string; isApiErrorMessage?: boolean;
      quotaLimits?: { status?: string } | null; message?: { model?: string };
    };
    const at = Date.parse(entry.timestamp ?? "");
    if (entry.type !== "assistant" || !Number.isFinite(at)) return null;
    if (entry.isApiErrorMessage) return entry.quotaLimits?.status === "rejected" ? { at, served: false } : null;
    return entry.requestId && entry.message?.model?.startsWith("claude-") ? { at, served: true } : null;
  } catch {
    return null; // The first line of a tail is usually cut.
  }
}

async function readTail(path: string): Promise<string> {
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const length = Math.min(size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await file.read(buffer, 0, length, size - length);
    return buffer.toString("utf8", 0, bytesRead);
  } finally {
    await file.close();
  }
}

/**
 * True when a local worker session of this exact credential got a real model
 * response after the hold began and after the last quota rejection. Read-only,
 * local, and free: it never contacts the provider.
 */
export async function claudeServedSince(key: string, since: number, root: string = homedir(), now: number = Date.now()): Promise<boolean> {
  const base = join(root, ".config/agent-core");
  const recent: Array<{ path: string; mtime: number }> = [];
  for (const [authFile, context] of CONTEXTS) {
    const env = await readFile(join(base, "auth", authFile), "utf8").catch(() => "");
    const token = env.match(/^\s*(?:export\s+)?CLAUDE_CODE_OAUTH_TOKEN\s*=\s*["']?([^\s"'#]+)/m)?.[1];
    if (!token || credentialKey(token) !== key) continue;
    const projects = join(base, "claude-contexts", context, "projects");
    for (const project of await readdir(projects).catch(() => [] as string[])) {
      for (const name of await readdir(join(projects, project)).catch(() => [] as string[])) {
        if (!name.endsWith(".jsonl")) continue;
        const path = join(projects, project, name);
        const mtime = (await stat(path).catch(() => null))?.mtimeMs ?? 0;
        if (mtime > since + STRAGGLER_MS) recent.push({ path, mtime });
      }
    }
  }
  recent.sort((a, b) => b.mtime - a.mtime);
  let served = -Infinity;
  let rejected = since;
  for (const { path } of recent.slice(0, MAX_FILES)) {
    for (const line of (await readTail(path).catch(() => "")).split("\n")) {
      const outcome = transcriptOutcome(line);
      if (!outcome || outcome.at > now) continue;
      if (outcome.served) served = Math.max(served, outcome.at);
      else rejected = Math.max(rejected, outcome.at);
    }
  }
  return served > rejected + STRAGGLER_MS;
}
