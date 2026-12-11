import { Router } from "express";
import { buildCopilotArgs, RequestError } from "../services/askArgs.js";
import {
  startJob,
  getJob,
  cancelJob,
  describeJob,
  boundSession,
  latestJobForRun,
} from "../services/jobManager.js";
import { touchSession } from "../db/sessionRepository.js";

export const jobsRouter = Router();

// Same body as POST /ask (plus `runId`, required here), but the call runs
// in the background: 202 + a job id now, progress and the result via
// GET /jobs/:id. See services/jobManager.js for the one-session-per-run rule.
jobsRouter.post("/jobs", async (req, res) => {
  try {
    const runId = req.body?.runId;
    // A run is bound to one Copilot session: later calls resume it
    // automatically, and naming a different session is refused.
    const bound = runId ? boundSession(String(runId)) : null;
    const built = buildCopilotArgs(req.body, { requireRunId: true, sessionIdOverride: req.body?.sessionId || bound || undefined });
    const job = startJob({
      uid: req.uid,
      runId: built.runId,
      args: built.args,
      stdin: built.stdin,
      configDir: req.configDir,
      sessionId: built.sessionId,
      schema: built.schema,
    });
    touchSession(req.uid).catch(() => {});
    res.status(202).json(describeJob(job));
  } catch (e) {
    if (e instanceof RequestError || e.status) {
      return res.status(e.status || 400).json({ error: e.message, ...(e.extra || {}) });
    }
    throw e;
  }
});

// Latest job of a run, so a page that was reloaded can pick it up again.
jobsRouter.get("/jobs", (req, res) => {
  const runId = String(req.query.runId || "");
  if (!runId) return res.status(400).json({ error: "Query 'runId' is required" });
  const job = latestJobForRun(runId, req.uid);
  if (!job) return res.status(404).json({ error: "No job for that run" });
  res.json(describeJob(job));
});

jobsRouter.get("/jobs/:id", (req, res) => {
  const job = getJob(req.params.id, req.uid);
  if (!job) return res.status(404).json({ error: "Job not found" });
  res.json(describeJob(job));
});

jobsRouter.delete("/jobs/:id", (req, res) => {
  const job = getJob(req.params.id, req.uid);
  if (!job) return res.status(404).json({ error: "Job not found" });
  cancelJob(job);
  res.json(describeJob(job));
});
