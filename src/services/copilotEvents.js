// Turns the CLI's `--output-format json` JSONL stream into one run state.
// The same reducer serves /ask (feed every line, read the result at the end)
// and /jobs (feed lines as they arrive, read stage/progress any time).
//
// Event types used (everything else is ignored):
//   session.start / result      session id, exit code, usage
//   assistant.reasoning_delta   thinking
//   assistant.message_delta     writing
//   assistant.message           the full text of one model message
//   session.error / error       a failure reported by the CLI

export function newRun() {
  return {
    stage: "starting",
    sessionId: null,
    model: null,
    text: "",
    thinkingChars: 0,
    outputChars: 0,
    events: 0,
    preview: "",
    final: null,
    error: null,
  };
}

const PREVIEW_CHARS = 600;

export function applyLine(run, line) {
  let ev;
  try {
    ev = JSON.parse(line);
  } catch {
    return false;
  }
  if (!ev || typeof ev.type !== "string") return false;
  run.events += 1;
  const d = ev.data || {};

  switch (ev.type) {
    case "session.start":
      if (d.sessionId) run.sessionId = d.sessionId;
      if (d.selectedModel) run.model = d.selectedModel;
      break;
    case "session.tools_updated":
      if (d.model) run.model = d.model;
      break;
    case "assistant.reasoning_delta":
      run.stage = "thinking";
      run.thinkingChars += (d.deltaContent || "").length;
      break;
    case "assistant.message_delta": {
      const chunk = d.deltaContent || "";
      run.stage = "writing";
      run.outputChars += chunk.length;
      run.preview = (run.preview + chunk).slice(-PREVIEW_CHARS);
      break;
    }
    case "assistant.message":
      if (typeof d.content === "string" && d.content) run.text = d.content;
      break;
    case "session.error":
    case "error":
      run.error = d.message || d.error || "Copilot reported an error";
      break;
    case "result":
      run.final = ev;
      if (ev.sessionId) run.sessionId = ev.sessionId;
      break;
    default:
      break;
  }
  return true;
}

/** Feeds a whole stdout capture (used by /ask). */
export function reduceOutput(stdout) {
  const run = newRun();
  for (const line of stdout.split("\n")) {
    const t = line.trim();
    if (t) applyLine(run, t);
  }
  return run;
}

/**
 * The object /ask and finished jobs return. Field names follow the shape the
 * Claude bridge returned, so existing callers keep working: `result` is the
 * answer text, `session_id` resumes the conversation.
 */
export function buildResult(run, { schema } = {}) {
  const out = {
    type: "result",
    subtype: "success",
    is_error: false,
    result: run.text,
    session_id: run.sessionId,
    model: run.model,
    usage: run.final?.usage ?? null,
  };

  if (schema) {
    const parsed = extractJson(run.text);
    if (parsed.ok) {
      out.structured_output = parsed.value;
    } else {
      out.is_error = true;
      out.subtype = "error_invalid_json";
      out.error = parsed.error;
    }
  }
  return out;
}

/** Pulls a JSON object out of an answer that may be wrapped in a code fence or prose. */
export function extractJson(text) {
  const candidates = [];
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) candidates.push(fenced[1]);
  candidates.push(text);
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first >= 0 && last > first) candidates.push(text.slice(first, last + 1));

  for (const c of candidates) {
    try {
      const value = JSON.parse(c.trim());
      if (value && typeof value === "object") return { ok: true, value };
    } catch {
      /* try the next candidate */
    }
  }
  return { ok: false, error: "The model did not return valid JSON" };
}
