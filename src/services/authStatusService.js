import fs from "node:fs/promises";
import path from "node:path";
import { updateSessionAuth } from "../db/sessionRepository.js";

const GITHUB_API = "https://api.github.com";
const TOKEN_PATTERN = /^(gho|ghu|github_pat)_[A-Za-z0-9_]+$/;

// The CLI keeps a login in <COPILOT_HOME>/config.json when
// storeTokenPlaintext is on (see config/copilot.js). Its exact layout is
// not documented, so the token is found by shape rather than by key name.
export async function readToken(configDir) {
  let data;
  try {
    data = JSON.parse(await fs.readFile(path.join(configDir, "config.json"), "utf8").then(stripComments));
  } catch {
    return null;
  }
  return findToken(data);
}

function stripComments(text) {
  return text.replace(/^\s*\/\/.*$/gm, "");
}

function findToken(node) {
  if (typeof node === "string") return TOKEN_PATTERN.test(node) ? node : null;
  if (node && typeof node === "object") {
    for (const v of Object.values(node)) {
      const t = findToken(v);
      if (t) return t;
    }
  }
  return null;
}

// There is no `copilot auth status`, so a session counts as logged in when
// its folder holds a token that api.github.com accepts. The result is
// mirrored into MySQL so the admin view can list accounts without calling
// GitHub per row.
export async function getAuthStatus(uid, configDir) {
  const token = await readToken(configDir);
  if (!token) {
    await updateSessionAuth(uid, { loggedIn: false, email: null, orgName: null }).catch(() => {});
    return { ok: true, data: { loggedIn: false } };
  }

  let res;
  try {
    res = await fetch(`${GITHUB_API}/user`, {
      headers: { Authorization: `Bearer ${token}`, "User-Agent": "copilot-bridge" },
    });
  } catch (e) {
    return { ok: false, error: `Could not reach GitHub: ${e.message}` };
  }

  if (res.status === 401) {
    await updateSessionAuth(uid, { loggedIn: false, email: null, orgName: null }).catch(() => {});
    return { ok: true, data: { loggedIn: false } };
  }
  if (!res.ok) return { ok: false, error: `GitHub returned ${res.status}` };

  const user = await res.json();
  const data = { loggedIn: true, authMethod: "github-device-code", login: user.login, email: user.email || user.login, orgName: null };
  await updateSessionAuth(uid, { loggedIn: true, email: data.email, orgName: null });
  return { ok: true, data };
}