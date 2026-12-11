import { Router } from "express";
import { runCopilot } from "../services/copilotProcess.js";
import { reduceOutput, buildResult } from "../services/copilotEvents.js";
import { buildCopilotArgs, RequestError } from "../services/askArgs.js";
import { touchSession } from "../db/sessionRepository.js";

export const askRouter = Router();

// One-shot call: waits for the whole answer. For slow calls use POST /jobs
// (same body plus a required runId), which returns at once with a job id.
askRouter.post("/ask", async (req, res) => {
  let built;
  try {
    built = buildCopilotArgs(req.body);
  } catch (e) {
    if (e instanceof RequestError) return res.status(e.status).json({ error: e.message });
    throw e;
  }

  const { stdout, stderr, code } = await runCopilot(built.args, req.configDir, built.stdin);
  await touchSession(req.uid).catch(() => {});

  const run = reduceOutput(stdout);
  if (code !== 0 || run.error || !run.text) {
    return res.status(500).json({
      error: run.error || stderr.trim() || `copilot exited with code ${code} without an answer`,
    });
  }
  res.json(buildResult(run, { schema: built.schema }));
});