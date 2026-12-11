import spawn from "cross-spawn";
import { spawnSync } from "node:child_process";
import { COPILOT_BIN, copilotEnv, ensureHome, sessionWorkDir } from "../config/copilot.js";

// The only module that knows how to invoke the `copilot` binary. Everything
// else depends on this small contract: args + a config dir in, a child
// process or its collected output out.

export function spawnCopilot(args, configDir) {
  ensureHome(configDir);
  return spawn(COPILOT_BIN, args, { cwd: sessionWorkDir(configDir), env: copilotEnv(configDir) });
}

export function runCopilot(args, configDir, stdin) {
  return new Promise((resolve, reject) => {
    const child = spawnCopilot(args, configDir);
    if (stdin !== undefined) {
      child.stdin.on("error", () => {});
      child.stdin.end(stdin);
    }

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ stdout, stderr, code }));
  });
}

// cross-spawn runs the .cmd shim through cmd.exe on Windows, so child.kill()
// only kills the wrapper. taskkill /T kills the whole tree.
export function killProcessTree(child) {
  if (!child || child.killed) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"]);
  } else {
    child.kill("SIGTERM");
  }
}
