import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const PUBLIC_DIR = path.join(ROOT_DIR, "public");
export const SESSIONS_ROOT = path.join(ROOT_DIR, ".copilot-sessions");

// COPILOT_BIN wins; otherwise the copy installed in this project's
// node_modules (npm i @github/copilot), otherwise whatever is on PATH.
function resolveCopilotBin() {
  if (process.env.COPILOT_BIN) return process.env.COPILOT_BIN;
  const local = path.join(ROOT_DIR, "node_modules", ".bin", process.platform === "win32" ? "copilot.cmd" : "copilot");
  if (fs.existsSync(local)) return local;
  return process.platform === "win32" ? "copilot.cmd" : "copilot";
}
export const COPILOT_BIN = resolveCopilotBin();

// Only what Windows/Node needs to run a child process is passed through.
// The parent's GH_TOKEN / GITHUB_TOKEN / COPILOT_GITHUB_TOKEN must never
// leak in: the CLI prefers those over its own stored login, which would
// silently authenticate every account as whoever started this server.
const PASSTHROUGH_VARS = [
  "PATH",
  "SystemRoot",
  "windir",
  "TEMP",
  "TMP",
  "ComSpec",
  "PATHEXT",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "HOME",
  "LANG",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
];

// One isolated COPILOT_HOME per account: login token, settings, session
// history. Ids are per-account UUIDs (see middleware/sessionCookie.js).
export function sessionConfigDir(id) {
  return path.join(SESSIONS_ROOT, id);
}

// An empty directory used as the CLI's working directory, so no repo files,
// AGENTS.md or workspace MCP config can ever be picked up by a call.
export function sessionWorkDir(configDir) {
  return path.join(configDir, "workspace");
}

// Prepares a config dir before the CLI runs in it. storeTokenPlaintext keeps
// the login token inside this account's folder instead of the machine-wide
// credential store, which every account on this host would share.
export function ensureHome(configDir) {
  fs.mkdirSync(sessionWorkDir(configDir), { recursive: true });
  const settings = path.join(configDir, "settings.json");
  if (!fs.existsSync(settings)) {
    fs.writeFileSync(settings, JSON.stringify({ storeTokenPlaintext: true }, null, 2));
  }
}

export function copilotEnv(configDir) {
  const env = {};
  for (const key of PASSTHROUGH_VARS) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return {
    ...env,
    COPILOT_HOME: configDir,
    COPILOT_AUTO_UPDATE: "false",
    NO_COLOR: "1",
  };
}

// Flags on EVERY inference call; never relaxed.
//   --available-tools ""      no built-in tool at all (no shell, files, web)
//   --disable-builtin-mcps    drops the bundled GitHub MCP server
//   --no-custom-instructions  ignores AGENTS.md / instruction files
//   --no-ask-user             the model cannot stop and wait for a human
// The CLI has no flag for a custom system prompt, so callers' system prompts
// are sent at the top of the prompt instead (see services/askArgs.js).
export const LOCKDOWN_ARGS = [
  "--available-tools",
  "",
  "--disable-builtin-mcps",
  "--no-custom-instructions",
  "--no-ask-user",
  "--no-auto-update",
];

export const DEFAULT_SYSTEM_PROMPT =
  "You are called here as a general-purpose assistant for automated workflows and task automation. " +
  "Callers may send a data payload (JSON, logs, plain text, etc.) embedded in the prompt and ask you to " +
  "analyze, extract, summarize, or transform it, or ask for help with any other task. Respond directly " +
  "and concisely, focused on what was actually asked, without extra pleasantries. You have no tools or " +
  "file access in this session: work only from what is given in the prompt.";

export const DEFAULT_SYSTEM_PROMPT_WITH_TOOLS =
  "You are called here as a general-purpose assistant for automated workflows and task automation. " +
  "Callers may send a data payload (JSON, logs, plain text, etc.) embedded in the prompt and ask you to " +
  "analyze, extract, summarize, or transform it, or ask for help with any other task. Respond directly " +
  "and concisely, focused on what was actually asked, without extra pleasantries. Tools have been " +
  "provided to you for this session: use them to verify anything you are asked about rather than " +
  "guessing, and never report a result you did not actually get back from a tool.";
