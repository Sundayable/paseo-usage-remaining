import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, utimes, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClaudePoller, credentialKey, emptyClaudeState, restoreClaudeState } from "../server/claude-poll.ts";
import { claudeServedSince, transcriptOutcome } from "../server/claude-evidence.ts";
import { parseClaudeUsage, parseClaudeHeaders, claudeSignedOutRows } from "../server/usage.ts";
import { usageLabel } from "../client/registry.ts";
import { UsageSnapshotSchema } from "../shared/usage.ts";

const START = Date.parse("2026-12-23T02:50:00Z");
const HOUR = 3600_000, DAY = 24 * HOUR, MIN = 60_000;
const worker = { source: "env", token: "fixture-worker", expiresAt: null, description: "claude-b.env" };
const key = credentialKey(worker.token);
const WEEK_RESET = START + 44 * HOUR;

const quota = (session, weekly, status = 200, extra = {}) => new Response(null, { status, headers: {
  "anthropic-ratelimit-unified-5h-utilization": session,
  "anthropic-ratelimit-unified-5h-reset": String((START + 3 * DAY) / 1000),
  "anthropic-ratelimit-unified-7d-utilization": weekly,
  "anthropic-ratelimit-unified-7d-reset": String(WEEK_RESET / 1000),
  ...extra,
} });
const weeklyLimit = () => quota("0.4", "1", 429, { "retry-after": String(44 * 3600), "anthropic-ratelimit-unified-representative-claim": "seven_day" });

function fixture({ probe, served = () => false, state = emptyClaudeState(), at = START }) {
  const f = { at, probes: 0, checks: [], state, served, probe };
  const deps = {
    readCredentials: async () => ({ creds: [worker], loginRecord: true }),
    request: async () => new Response(null, { status: 403 }),
    headerProbe: { request: async () => { f.probes++; return f.probe(); }, parse: parseClaudeHeaders },
    servedSince: async (k, since) => { f.checks.push([k, since]); return f.served(); },
    parse: parseClaudeUsage, fallback: () => parseClaudeUsage({}), signedOut: claudeSignedOutRows,
    state, now: () => f.at, changed() {},
  };
  f.poll = createClaudePoller(deps);
  f.otherPoll = createClaudePoller(deps);
  return f;
}

test("a lifted weekly limit recovers on worker evidence with one probe, long before the announced reset", async () => {
  const f = fixture({ probe: weeklyLimit });
  await f.poll();
  f.at += 10 * HOUR;
  await f.poll();
  assert.equal(f.probes, 1, "no evidence, no probe");
  assert.deepEqual(f.checks.at(-1), [key, START]);
  f.served = () => true;
  f.probe = () => quota("0.25", "0.1");
  const rows = await f.poll();
  assert.equal(f.probes, 2);
  assert.deepEqual(rows.slice(0, 2).map((r) => [r.remainingPct, r.status, r.observedAt, r.limit]), [[75, "available", f.at, undefined], [90, "available", f.at, undefined]]);
  assert.equal(f.state.headerCooldowns[key], undefined);
  f.at += 5 * MIN;
  await f.poll();
  assert.equal(f.probes, 3, "normal five-minute polling resumes");
});

test("wrong evidence costs at most one probe per half hour, and simultaneous pollers send only one", async () => {
  const f = fixture({ probe: weeklyLimit, served: () => true });
  await f.poll();
  f.at += 4 * MIN;
  await f.poll();
  assert.equal(f.probes, 1, "five-minute minimum still applies");
  f.at += MIN;
  await Promise.all([f.poll(), f.otherPoll()]);
  assert.equal(f.probes, 2);
  for (let i = 0; i < 29; i++) { f.at += MIN; await f.poll(); }
  assert.equal(f.probes, 2);
  const reloaded = fixture({ probe: weeklyLimit, served: () => true, at: f.at, state: restoreClaudeState(JSON.parse(JSON.stringify(f.state)), f.at) });
  await reloaded.poll();
  assert.equal(reloaded.probes, 0, "the bound survives a reload");
  reloaded.at += MIN;
  await reloaded.poll();
  assert.equal(reloaded.probes, 1);
});

test("401 and 403 probe holds never end early", async () => {
  for (const status of [401, 403]) {
    const f = fixture({ probe: () => new Response(null, { status }), served: () => true });
    await f.poll();
    f.at += 5 * HOUR;
    await f.poll();
    assert.equal(f.probes, 1);
    assert.equal(f.checks.length, 0);
  }
});

test("a failing evidence reader keeps the hold", async () => {
  const f = fixture({ probe: weeklyLimit, served: () => { throw Error("unreadable"); } });
  await f.poll();
  f.at += HOUR;
  await f.poll();
  assert.equal(f.probes, 1);
});

test("the limit and its reset time stay visible after the sample expires and across a reload", async () => {
  const f = fixture({ probe: weeklyLimit });
  const limit = { window: "weekly", resetIso: new Date(WEEK_RESET).toISOString() };
  const fresh = await f.poll();
  assert.equal(fresh[1].remainingPct, 0);
  assert.deepEqual(fresh[0].limit, limit);
  const at = START + 20 * HOUR;
  const reloaded = fixture({ probe: weeklyLimit, at, state: restoreClaudeState(JSON.parse(JSON.stringify(f.state)), at) });
  const rows = await reloaded.poll();
  assert.equal(reloaded.probes, 0);
  assert.deepEqual(rows.slice(0, 2).map((r) => [r.remainingPct, r.remainingText, r.resetIso, r.observedAt]), [[null, "—", null, START], [null, "limit reached", limit.resetIso, START]]);
  assert.deepEqual(rows[0].limit, limit);
  assert.equal(usageLabel("claude", { rows }), "Claude (workers) · limit reached");
  assert.deepEqual(UsageSnapshotSchema.parse({ fetchedAt: "", pillText: "", rows }).rows[0].limit, limit);
  // Once the reset passes, the old limit is neither shown nor restored.
  assert.deepEqual(restoreClaudeState(JSON.parse(JSON.stringify(f.state)), WEEK_RESET).headerLimits, {});
});

test("a 429 without quota headers is not reported as a usage limit", async () => {
  const f = fixture({ probe: () => new Response(null, { status: 429 }) });
  const rows = await f.poll();
  assert.equal(rows[0].limit, undefined);
  assert.equal(rows[0].remainingText, "unavailable");
});

const line = (at, extra = {}) => JSON.stringify({ type: "assistant", timestamp: new Date(at).toISOString(), requestId: "req_1", message: { model: "claude-opus-5-6", content: "private text" }, ...extra });
const rejection = (at) => line(at, { isApiErrorMessage: true, quotaLimits: { status: "rejected" }, message: { model: "<synthetic>" } });

test("only real model responses and quota rejections count as transcript outcomes", () => {
  assert.deepEqual(transcriptOutcome(line(START)), { at: START, served: true });
  assert.deepEqual(transcriptOutcome(rejection(START)), { at: START, served: false });
  for (const other of [
    line(START, { requestId: undefined }), line(START, { message: { model: "<synthetic>" } }), line(START, { type: "user" }),
    line(START, { isApiErrorMessage: true, error: "authentication_failed" }), line(START, { timestamp: "bad" }), line(START).slice(20), "",
  ]) assert.equal(transcriptOutcome(other), null);
});

test("evidence belongs to the exact credential and must be clearly later than the last rejection", async () => {
  const root = await mkdtemp(join(tmpdir(), "claude-evidence-"));
  const base = join(root, ".config/agent-core"), team = join(base, "claude-contexts/team/projects/p"), other = join(base, "claude-contexts/personal/projects/p");
  try {
    for (const dir of [join(base, "auth"), team, other]) await mkdir(dir, { recursive: true });
    await writeFile(join(base, "auth/claude-b.env"), "CLAUDE_CODE_OAUTH_TOKEN=fixture-worker\n");
    await writeFile(join(base, "auth/claude-a.env"), "CLAUDE_CODE_OAUTH_TOKEN=fixture-other\n");
    const now = START + 10 * HOUR;
    const check = () => claudeServedSince(key, START, root, now);
    const put = async (dir, name, lines, mtime = now) => {
      await writeFile(join(dir, name), lines.join("\n") + "\n");
      await utimes(join(dir, name), new Date(mtime), new Date(mtime));
    };
    assert.equal(await check(), false, "no transcripts");
    await put(other, "a.jsonl", [line(START + HOUR)]);
    assert.equal(await check(), false, "another account's session");
    await put(team, "a.jsonl", [line(START + MIN)]);
    assert.equal(await check(), false, "an answer that was already streaming when the limit hit");
    await put(team, "b.jsonl", [rejection(START + 5 * HOUR), line(START + 5 * HOUR + MIN)]);
    assert.equal(await check(), false, "straggler after a later rejection");
    await put(team, "c.jsonl", [line(START + 4 * HOUR)]);
    assert.equal(await check(), false, "served before the last rejection");
    await put(team, "d.jsonl", [line(now + HOUR)]);
    assert.equal(await check(), false, "future timestamp");
    await put(team, "e.jsonl", ["x".repeat(600 * 1024), line(START + 7 * HOUR)]);
    assert.equal(await check(), true);
    assert.equal(await claudeServedSince(credentialKey("unknown"), START, root, now), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});
