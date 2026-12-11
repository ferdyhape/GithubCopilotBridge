import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildCopilotArgs, RequestError } from "../src/services/askArgs.js";
import {
  startJob,
  getJob,
  cancelJob,
  describeJob,
  boundSession,
  activeJobFor,
  _resetForTests,
} from "../src/services/jobManager.js";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-copilot.mjs");
const UID = "acct-1";
const SESSION = "11111111-2222-3333-4444-555555555555";

// Runs the fake CLI with the args the bridge built, the way spawnCopilot would.
function fakeSpawn(mode = "ok") {
  return (args) => spawn(process.execPath, [FAKE, ...args], { env: { ...process.env, FAKE_MODE: mode } });
}

async function until(job, pred = (j) => j.status !== "running", ms = 5000) {
  const t = Date.now();
  while (!pred(job)) {
    if (Date.now() - t > ms) throw new Error("timed out waiting: " + JSON.stringify(describeJob(job)));
    await new Promise((r) => setTimeout(r, 20));
  }
}

function start(body, opts = {}) {
  const built = buildCopilotArgs({ runId: "run1", prompt: "hello", ...body }, { requireRunId: true });
  return startJob({
    uid: UID,
    runId: built.runId,
    args: built.args,
    stdin: built.stdin,
    configDir: "x",
    sessionId: built.sessionId,
    spawn: fakeSpawn(opts.mode),
    timeoutMs: opts.timeoutMs,
  });
}

beforeEach(() => _resetForTests());

test("prompt goes through stdin, not the command line; effort and schema are passed", () => {
  const big = "x".repeat(300_000);
  const b = buildCopilotArgs({ prompt: big, effort: "low", jsonSchema: { type: "object" }, model: "claude-haiku-4.5" });
  assert.ok(b.stdin.endsWith(big));
  assert.ok(!b.args.includes(big));
  assert.ok(b.args.join(" ").length < 5000);
  assert.deepEqual(b.args.slice(b.args.indexOf("--effort"), b.args.indexOf("--effort") + 2), ["--effort", "low"]);
  assert.equal(b.args[b.args.indexOf("--model") + 1], "claude-haiku-4.5");
  assert.ok(b.stdin.includes("<output_format>"));
  assert.equal(b.args[b.args.indexOf("--available-tools") + 1], "", "lockdown stays on");
});

test("system prompt and prompt are both sent on stdin", () => {
  const b = buildCopilotArgs({ prompt: "the page", systemPrompt: "be brief" });
  assert.ok(b.stdin.startsWith("<instructions>\nbe brief\n</instructions>"));
  assert.ok(b.stdin.endsWith("the page"));
  assert.ok(!b.args.join(" ").includes("be brief"));
});

test("bad input is refused", () => {
  assert.throws(() => buildCopilotArgs({ prompt: "x", effort: "turbo" }), RequestError);
  assert.throws(() => buildCopilotArgs({ prompt: "x", jsonSchema: "[1]" }), RequestError);
  assert.throws(() => buildCopilotArgs({ prompt: "x", sessionId: "../../etc" }), RequestError);
  assert.throws(() => buildCopilotArgs({ prompt: "x", runId: "a b" }), RequestError);
  assert.throws(() => buildCopilotArgs({ prompt: "x" }, { requireRunId: true }), RequestError);
  assert.throws(() => buildCopilotArgs({ prompt: "x", mcpServers: ["nope"] }), RequestError);
});

test("a job reports stages and returns the same result object /ask would", async () => {
  const job = start({ effort: "low" }, { mode: "slow" });
  await until(job, (j) => j.stage === "thinking" || j.status !== "running");
  assert.equal(job.stage, "thinking");
  await until(job, (j) => j.stage === "writing" || j.status !== "running");
  assert.equal(job.stage, "writing");
  await until(job);
  const d = describeJob(job);
  assert.equal(d.status, "done");
  assert.ok(d.thinkingChars > 0 && d.outputChars > 0);
  assert.equal(d.result.type, "result");
  const payload = JSON.parse(d.result.result);
  assert.ok(payload.promptChars > 5 && payload.hasSchemaBlock === false);
  assert.equal(payload.promptInArgs, false);
  assert.equal(payload.effort, "low");
  assert.equal(d.sessionId, SESSION);
});

test("one job at a time per run, even for the same owner", async () => {
  const job = start({}, { mode: "slow" });
  assert.throws(
    () => start({}),
    (e) => e.status === 409 && e.extra.activeJobId === job.id
  );
  assert.equal(activeJobFor("run1"), job.id);
  await until(job);
  assert.equal(activeJobFor("run1"), null);
  const next = start({});
  await until(next);
  assert.equal(next.status, "done");
});

test("a run is bound to one Copilot session and resumes it", async () => {
  const first = start({});
  await until(first);
  assert.equal(boundSession("run1"), SESSION);
  assert.throws(
    () => start({ sessionId: "99999999-aaaa-bbbb-cccc-dddddddddddd" }),
    (e) => e.status === 409
  );
  const built = buildCopilotArgs(
    { runId: "run1", prompt: "again", sessionId: boundSession("run1") },
    { requireRunId: true }
  );
  const second = startJob({
    uid: UID,
    runId: "run1",
    args: built.args,
    stdin: built.stdin,
    configDir: "x",
    sessionId: built.sessionId,
    spawn: fakeSpawn(),
  });
  await until(second);
  assert.equal(JSON.parse(second.final.result).resumed, SESSION);
});

test("the same Copilot session cannot run twice at once under another run id", async () => {
  const a = start({ runId: "runA" }, { mode: "slow" });
  await until(a, (j) => j.sessionId);
  assert.throws(
    () => start({ runId: "runB", sessionId: a.sessionId }),
    (e) => e.status === 409
  );
  await until(a);
});

test("jobs belong to their owner", async () => {
  const job = start({});
  assert.ok(getJob(job.id, UID));
  assert.equal(getJob(job.id, "someone-else"), null);
  await until(job);
});

test("a failing CLI becomes an error with the message", async () => {
  const job = start({}, { mode: "error" });
  await until(job);
  assert.equal(job.status, "error");
  assert.match(job.error, /boom/);
  assert.equal(activeJobFor("run1"), null);
});

test("cancel stops the job and frees the run", async () => {
  const job = start({}, { mode: "hang" });
  await until(job, (j) => j.run.events > 0);
  assert.equal(cancelJob(job), true);
  assert.equal(job.status, "cancelled");
  assert.equal(activeJobFor("run1"), null);
  assert.equal(cancelJob(job), false);
});

test("a job that runs too long is stopped", async () => {
  const job = start({}, { mode: "hang", timeoutMs: 300 });
  await until(job);
  assert.equal(job.status, "error");
  assert.match(job.error, /Timed out/);
  assert.equal(activeJobFor("run1"), null);
});

test("resuming a session that comes back under a new id still frees the run for the next job", async () => {
  const first = start({});
  await until(first);
  for (let i = 0; i < 3; i++) {
    const built = buildCopilotArgs({ runId: "run1", prompt: "again", sessionId: boundSession("run1") }, { requireRunId: true });
    const job = startJob({ uid: UID, runId: "run1", args: built.args, stdin: built.stdin, configDir: "x", sessionId: built.sessionId, spawn: fakeSpawn("fork") });
    await until(job);
    assert.equal(job.status, "done", `round ${i + 2}`);
  }
});
