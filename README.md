# CopilotBridge

A self-hosted API gateway that turns individual Copilot logins into a multi-account API service. Each person signs in once with their own Copilot subscription; everything after that — chat, keys, quotas — is scoped to that account and never touches anyone else's.

> Personal project. Not affiliated with or endorsed by GitHub.

## Why

GitHub Copilot CLI is built around one human, one terminal, one login. CopilotBridge sits in front of it and turns that into something a team can share: every account gets its own isolated credentials and session history on disk, a MySQL registry tracks who's who, and an API key stands in for a login so scripts and services can call in without a browser.

## Features

- **Browser login, per account** — GitHub device-code login (`copilot login --device-code`), streamed live to the UI. No API keys required to authenticate.
- **Full isolation** — each account's credentials, conversation history, and settings live in their own folder. Nothing is shared.
- **API keys** — any number per account, named, individually revocable, hashed at rest.
- **Idle auto-expiry** — accounts untouched for 30+ days get logged out and cleaned up automatically.
- **Live model list** — real model ids pulled from the Copilot API, not a hardcoded guess.
- **Locked-down inference** — every `/ask` call runs with no tool or file access on Copilot's side, text in and text out.

## How it works

```
Browser  ──login──▶  GitHub device login  ──token──▶  .copilot-sessions/<account-id>/
                                                        │
API key ──Bearer──▶  resolves to account-id ──▶  copilot (prompt on stdin)  ──▶  response
```

Every account's login state lives under `.copilot-sessions/<id>/`, which is also what gets handed to `copilot` as its config directory — so the CLI itself never mixes accounts up. MySQL only holds metadata (who's logged in, when, which keys exist); it never sees a raw credential.

## Stack

Node.js, Express, MySQL, and the `copilot` CLI (`@github/copilot`, installed as a dependency) as the actual inference engine. No frontend framework — the UI is plain HTML/CSS/JS, served as static files.

## Getting started

Requires Node 18+, a running MySQL server, (the Copilot CLI is installed by `npm install`; set `COPILOT_BIN` to use another one).

```bash
git clone <this repo>
cd copilot-bridge
npm install
cp .env.example .env   # fill in your MySQL credentials
npm start
```

Open `http://localhost:4577`, log in, and generate an API key from the Account page.

## Using the API

```bash
curl -X POST http://localhost:4577/ask \
  -H "Authorization: Bearer cpk_..." \
  -H "Content-Type: application/json" \
  -d '{"prompt": "Summarize this in one sentence: ..."}'
```

### Slow or large calls: background jobs

`POST /ask` waits for the whole answer. A big prompt with reasoning can take minutes, so there is also a job mode: same body, plus a required `runId`, answered at once with a job id.

```bash
curl -X POST http://localhost:4577/jobs -H "Authorization: Bearer cpk_..." -H "Content-Type: application/json"   -d '{"runId": "migration-123", "effort": "low", "prompt": "...", "jsonSchema": {"type": "object"}}'
# 202 {"jobId": "...", "status": "running", "stage": "starting", ...}
curl http://localhost:4577/jobs/<jobId> -H "Authorization: Bearer cpk_..."
# {"status": "running", "stage": "thinking" | "writing", "elapsedMs": ..., "thinkingChars": ..., "outputChars": ...}
# when done: {"status": "done", "result": { ...same object /ask returns... }}
```

`GET /jobs?runId=...` returns the latest job of a run; `DELETE /jobs/<jobId>` cancels it.

- **One session per run.** A `runId` can have only one job in flight, and it is bound to one Copilot session: later jobs of the run resume that session automatically, and naming a different `sessionId` is refused (409). This holds for the same user and the same API key too.
- **`effort`** (`low`, `medium`, `high`, `xhigh`, `max`) sets the reasoning effort for `/ask` and `/jobs`; `DEFAULT_EFFORT` in `.env` sets it when a request does not. Reasoning is most of the time and cost of an extraction-style call.
- **`jsonSchema`** asks the CLI for structured output validated against a JSON Schema.
- The prompt is sent to the CLI on stdin, so size is limited by `BODY_LIMIT` (default 8mb), not by the command line.
- Jobs and run bindings are kept in memory only (`JOB_FINISHED_TTL_MS`, `RUN_BINDING_TTL_MS`, `JOB_TIMEOUT_MS`); a restart drops them, so send everything a call needs each time instead of relying on a resumed session.

Run the tests with `npm test`.

Full endpoint reference — including model selection, multi-turn sessions, and key management — is at `/docs.html` on a running instance.

## Layout

```
server.js              entry point
src/
  config/               env + copilot CLI settings
  db/                    MySQL access (sessions, API keys)
  middleware/            cookie + API key auth
  services/              process spawning, login flow, model list, cleanup
  routes/                HTTP endpoints
public/                  the UI (Account, Docs)
```

## A few things worth knowing

- Every account needs its own active GitHub Copilot subscription. Every call consumes that account's premium requests; do not share one account across people (Copilot terms).
- Login only happens through the web UI; there's no way to authenticate a new account purely over the API.
- Nothing here is exposed publicly out of the box — if you deploy it beyond localhost, put it behind your own network access controls.

## Notes on the Copilot CLI

- `jsonSchema` is enforced by prompt only (the CLI has no schema flag): the answer is parsed into `structured_output`, or the call returns `is_error` with `subtype: error_invalid_json`
- There is no logout command, so logout deletes the account's stored config.
- MCP servers (`MCP_SERVERS_JSON`) use `--additional-mcp-config`; this path is not yet verified against a real server.
