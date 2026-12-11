import { randomUUID } from "node:crypto";
import { spawnCopilot, killProcessTree } from "./copilotProcess.js";
import { newRun, applyLine, buildResult } from "./copilotEvents.js";
import { env } from "../config/env.js";

// Background jobs for POST /jobs: the same one-shot `copilot` call as
// /ask, but returned immediately with a job id so a slow call (minutes of
// reasoning) can be watched instead of held open on one HTTP request.
//
// The CLI runs with JSONL output, and its events are read as they
// arrive to report a coarse stage (thinking / writing) and how much has
// been produced. When it exits, the result is the same object /ask returns.
//
// One migration at a time per run: a run id may have a single job in
// flight, and a run is bound to a single Copilot session - even when the
// same user and the same API key ask for more. State is in memory only.

const jobs = new Map(); // jobId -> job
const activeRuns = new Map(); // runId -> jobId (jobs still running)
const activeSessions = new Map(); // copilot session id -> jobId (jobs still running)
const runSessions = new Map(); // runId -> { sessionId, touchedAt }

export class JobConflictError extends Error {
  constructor(message, activeJobId) {
    super(message);
    this.status = 409;
    this.extra = { activeJobId };
  }
}

/** The Copilot session a run is bound to, or null when its first job has not produced one yet. */
export function boundSession(runId) {
  return runSessions.get(runId)?.sessionId ?? null;
}

/** Whether a job for this run is still in flight (returns its id). */
export function activeJobFor(runId) {
  return activeRuns.get(runId) ?? null;
}

/**
 * @param {object} p
 * @param {string} p.uid           owner (account) id
 * @param {string} p.runId         the migration run this job belongs to
 * @param {string[]} p.args        copilot command line
 * @param {string} p.stdin         the prompt
 * @param {string} p.configDir     the account's COPILOT_HOME
 * @param {string|null} p.sessionId session being resumed, if any
 * @param {object|null} p.schema   JSON Schema the answer must satisfy, if any
 * @param {Function} [p.spawn]     override for tests
 * @param {number} [p.timeoutMs]
 */
export function startJob({ uid, runId, args, stdin, configDir, sessionId = null, schema = null, spawn = spawnCopilot, timeoutMs = env.jobs.timeoutMs }) {
  const runningForRun = activeRuns.get(runId);
  if (runningForRun) {
    throw new JobConflictError(`Run '${runId}' already has a job in progress`, runningForRun);
  }
  const bound = boundSession(runId);
  if (bound && sessionId && sessionId !== bound) {
    throw new JobConflictError(`Run '${runId}' belongs to a different Copilot session`, null);
  }
  const effectiveSession = sessionId || bound;
  const runningForSession = effectiveSession ? activeSessions.get(effectiveSession) : null;
  if (runningForSession) {
    throw new JobConflictError("That Copilot session already has a job in progress", runningForSession);
  }

  const now = Date.now();
  const job = {
    id: randomUUID(),
    uid,
    runId,
    status: "running",
    stage: "starting",
    startedAt: now,
    updatedAt: now,
    finishedAt: null,
    run: newRun(),
    sessionId: effectiveSession,
    heldSessions: new Set(effectiveSession ? [effectiveSession] : []),
    final: null,
    error: null,
    schema,
    child: null,
    timer: null,
    cancelled: false,
  };
  jobs.set(job.id, job);
  activeRuns.set(runId, job.id);
  if (effectiveSession) activeSessions.set(effectiveSession, job.id);

  let child;
  try {
    child = spawn(args, configDir);
  } catch (e) {
    finish(job, { error: `Could not start copilot: ${e.message}` });
    return job;
  }
  job.child = child;

  child.stdin?.on?.("error", () => {});
  child.stdin?.end?.(stdin);

  let buffer = "";
  let stderr = "";
  child.stdout.on("data", (d) => {
    buffer += d;
    let i;
    while ((i = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, i).trim();
      buffer = buffer.slice(i + 1);
      if (line) handleLine(job, line);
    }
  });
  child.stderr?.on?.("data", (d) => {
    stderr = (stderr + d).slice(-4000);
  });
  child.on("error", (e) => finish(job, { error: `copilot failed: ${e.message}` }));
  child.on("close", (code) => {
    if (buffer.trim()) handleLine(job, buffer.trim());
    if (job.status !== "running") return;
    const run = job.run;
    if (run.final && run.final.exitCode === 0 && !run.error && run.text) {
      job.final = buildResult(run, { schema: job.schema });
      if (job.final.is_error) finish(job, { error: job.final.error });
      else finish(job, {});
    } else if (run.final || run.error) {
      finish(job, { error: String(run.error || stderr.trim() || "copilot returned no answer") });
    } else {
      finish(job, { error: stderr.trim() || `copilot exited with code ${code} before returning a result` });
    }
  });

  job.timer = setTimeout(() => {
    if (job.status !== "running") return;
    job.error = `Timed out after ${Math.round(timeoutMs / 1000)}s`;
    killProcessTree(job.child);
    finish(job, { error: job.error, status: "error" });
  }, timeoutMs);
  job.timer.unref?.();

  return job;
}

function handleLine(job, line) {
  if (!applyLine(job.run, line)) return;
  job.updatedAt = Date.now();
  job.stage = job.run.stage;
  if (job.run.sessionId) learnSession(job, job.run.sessionId);
}

// A new conversation only gets its session id from the CLI's first event.
// From then on that session counts as busy, so it cannot be driven from
// a second run at the same time.
// Resuming a session can hand back a NEW session id, so a job may hold
// several ids over its life: all of them are released together in finish().
function learnSession(job, sessionId) {
  if (job.sessionId === sessionId) return;
  job.sessionId = sessionId;
  job.heldSessions.add(sessionId);
  if (!job.finishedAt && !activeSessions.has(sessionId)) activeSessions.set(sessionId, job.id);
}

function finish(job, { error, status } = {}) {
  if (job.finishedAt) return;
  clearTimeout(job.timer);
  job.finishedAt = Date.now();
  job.updatedAt = job.finishedAt;
  if (error) {
    job.error = error;
    job.status = status || (job.cancelled ? "cancelled" : "error");
  } else {
    job.status = "done";
    job.stage = "done";
  }
  if (activeRuns.get(job.runId) === job.id) activeRuns.delete(job.runId);
  for (const id of job.heldSessions) {
    if (activeSessions.get(id) === job.id) activeSessions.delete(id);
  }
  if (job.sessionId && job.status === "done") {
    // The newest session id carries the whole conversation, so the run follows it.
    runSessions.set(job.runId, { sessionId: job.sessionId, touchedAt: job.finishedAt });
  } else if (runSessions.has(job.runId)) {
    runSessions.get(job.runId).touchedAt = job.finishedAt;
  }
}

export function getJob(id, uid) {
  const job = jobs.get(id);
  return job && job.uid === uid ? job : null;
}

/** Most recent job of a run for this owner (so a reloaded page can find it again). */
export function latestJobForRun(runId, uid) {
  let latest = null;
  for (const job of jobs.values()) {
    if (job.runId === runId && job.uid === uid && (!latest || job.startedAt > latest.startedAt)) latest = job;
  }
  return latest;
}

export function cancelJob(job) {
  if (job.status !== "running") return false;
  job.cancelled = true;
  killProcessTree(job.child);
  finish(job, { error: "Cancelled", status: "cancelled" });
  return true;
}

/** The JSON shape returned to clients. The result is included once the job is done. */
export function describeJob(job) {
  const out = {
    jobId: job.id,
    runId: job.runId,
    status: job.status,
    stage: job.stage,
    elapsedMs: (job.finishedAt || Date.now()) - job.startedAt,
    thinkingChars: job.run.thinkingChars,
    outputChars: job.run.outputChars,
    events: job.run.events,
    // How long since the CLI last sent anything: a number that keeps small means the job is alive.
    idleMs: job.finishedAt ? 0 : Date.now() - job.updatedAt,
    // Kept after a failure too: the tail of what the model wrote last shows whether the answer was cut off or malformed.
    preview: job.status === "done" ? "" : job.run.preview,
    sessionId: job.sessionId,
  };
  if (job.status === "done") out.result = job.final;
  if (job.error) out.error = job.error;
  return out;
}

/** Drops finished jobs and idle run bindings that are past their time limits. */
export function sweep(now = Date.now()) {
  for (const [id, job] of jobs) {
    if (job.finishedAt && now - job.finishedAt > env.jobs.finishedTtlMs) jobs.delete(id);
  }
  for (const [runId, b] of runSessions) {
    if (!activeRuns.has(runId) && now - b.touchedAt > env.jobs.runBindingTtlMs) runSessions.delete(runId);
  }
}

const sweeper = setInterval(sweep, 60_000);
sweeper.unref?.();

/** Test helper: forget everything. */
export function _resetForTests() {
  jobs.clear();
  activeRuns.clear();
  activeSessions.clear();
  runSessions.clear();
}
