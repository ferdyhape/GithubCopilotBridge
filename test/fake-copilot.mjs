// Stand-in for the copilot CLI, used by the tests. It speaks just enough of
// --output-format json (JSONL) for the bridge: it reads the prompt from
// stdin and prints reasoning, then message, then a final result event.
const args = process.argv.slice(2);
const mode = process.env.FAKE_MODE || "ok";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const flag = (n) => {
  const i = args.indexOf(n);
  if (i >= 0) return args[i + 1];
  const eq = args.find((a) => a.startsWith(n + "="));
  return eq ? eq.slice(n.length + 1) : null;
};

let stdin = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) stdin += chunk;

// FAKE_MODE=fork mimics the CLI handing back a NEW session id when a session is resumed.
const resumed = flag("--resume");
const sessionId = resumed
  ? mode === "fork" ? "ffffffff-" + Date.now().toString(16).padStart(4, "0") + "-0000-0000-000000000000" : resumed
  : "11111111-2222-3333-4444-555555555555";
const out = (type, data = {}, extra = {}) => process.stdout.write(JSON.stringify({ type, data, ...extra }) + "\n");
const text = JSON.stringify({
  promptChars: stdin.length,
  promptInArgs: args.includes(stdin),
  effort: flag("--effort"),
  resumed,
  model: flag("--model"),
  hasSchemaBlock: stdin.includes("<output_format>"),
});

out("session.start", { sessionId, selectedModel: flag("--model") || "fake-model" });
if (mode === "hang") await sleep(60_000);
out("assistant.reasoning_delta", { deltaContent: "hmm hmm" });
if (mode === "slow") await sleep(400);
out("assistant.message_delta", { deltaContent: text.slice(0, 20) });
if (mode === "slow") await sleep(400);
if (mode === "error") {
  out("session.error", { message: "boom" });
  out("result", {}, { sessionId, exitCode: 1 });
  process.exit(1);
}
out("assistant.message", { content: mode === "json" ? '```json\n{"ok":true}\n```' : text });
out("result", {}, { sessionId, exitCode: 0, usage: { premiumRequests: 0.33 } });
