import { readToken } from "./authStatusService.js";

const COPILOT_API = "https://api.githubcopilot.com";
const CACHE_TTL_MS = 10 * 60 * 1000;

// keyed by configDir, so cache lifetime naturally follows session lifetime
const cache = new Map();

// The CLI has no "list models" command, so this calls the same endpoint it
// uses itself, with the account's stored token. Only models offered in the
// Copilot model picker are returned.
export async function listModels(configDir) {
  const cached = cache.get(configDir);
  if (cached && cached.expiresAt > Date.now()) return cached.data;

  const token = await readToken(configDir);
  if (!token) throw new Error("Not logged in");

  const res = await fetch(`${COPILOT_API}/models`, {
    headers: { Authorization: `Bearer ${token}`, "Copilot-Integration-Id": "copilot-developer-cli" },
  });
  if (!res.ok) throw new Error(`Copilot API returned ${res.status}`);

  const json = await res.json();
  const models = (json.data || [])
    .filter((m) => m.model_picker_enabled)
    .map((m) => ({ id: m.id, displayName: m.name }));
  cache.set(configDir, { data: models, expiresAt: Date.now() + CACHE_TTL_MS });
  return models;
}

export function clearModelsCache(configDir) {
  cache.delete(configDir);
}