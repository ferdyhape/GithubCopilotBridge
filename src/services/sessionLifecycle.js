import fs from "node:fs/promises";
import { sessionConfigDir } from "../config/copilot.js";
import { killAndForget } from "./loginSessionManager.js";
import { clearModelsCache } from "./modelsService.js";
import { findStaleSessionIds, deleteSession } from "../db/sessionRepository.js";
import { env } from "../config/env.js";

// Wipes everything for a session: its
// isolated folder on disk and its row in MySQL. Currently only called by
// the idle auto-expiry sweep below.
export async function retireSession(id) {
  const configDir = sessionConfigDir(id);
  killAndForget(id);
  clearModelsCache(configDir);
  await fs.rm(configDir, { recursive: true, force: true }).catch(() => {});
  await deleteSession(id).catch(() => {});
}

export async function sweepStaleSessions() {
  try {
    const staleIds = await findStaleSessionIds(env.session.maxIdleDays);
    for (const id of staleIds) {
      console.log(`[cleanup] retiring idle session ${id} (>${env.session.maxIdleDays}d inactive)`);
      await retireSession(id);
    }
  } catch (err) {
    console.error("[cleanup] sweep failed:", err.message);
  }
}

export function scheduleCleanup() {
  sweepStaleSessions();
  setInterval(sweepStaleSessions, env.session.cleanupIntervalMs);
}
