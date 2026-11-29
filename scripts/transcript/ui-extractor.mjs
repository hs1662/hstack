export const PRE_TOOL_USE_UI_TOOLS = new Set([
  "update_steps",
  "ask_question",
  "todo_write",
  "task_create",
  "task_update",
  "update_plan",
]);

const MAX_UNWRAP_DEPTH = 2;

// transcript_full.jsonl stores some tool args as JSON strings; unwrap up to two serialization layers so
// compact transcript.jsonl and transcript_full.jsonl yield the same UI texts.
function unwrapSerialized(value, depth = 0) {
  if (typeof value !== "string" || depth >= MAX_UNWRAP_DEPTH) {
    return value;
  }
  const trimmed = value.trim();
  const first = trimmed.charAt(0);
  if (first !== "[" && first !== "{" && first !== '"') {
    return value;
  }
  try {
    return unwrapSerialized(JSON.parse(trimmed), depth + 1);
  } catch {
    return value;
  }
}

function asObject(value) {
  const unwrapped = unwrapSerialized(value);
  return unwrapped && typeof unwrapped === "object" && !Array.isArray(unwrapped) ? unwrapped : null;
}

function asArray(value) {
  const unwrapped = unwrapSerialized(value);
  return Array.isArray(unwrapped) ? unwrapped : null;
}

export function extractUiTextsFromToolCall(toolCall) {
  if (!toolCall || typeof toolCall !== "object") {
    return [];
  }
  const name = typeof toolCall.name === "string" ? toolCall.name : "";
  const args = asObject(toolCall.args);
  if (!args) {
    return [];
  }

  const texts = [];
  const pushIfString = (raw) => {
    if (typeof raw !== "string") {
      return;
    }
    const unwrapped = unwrapSerialized(raw);
    const val = typeof unwrapped === "string" ? unwrapped : raw;
    if (val.trim().length > 0) {
      texts.push(val.trim());
    }
  };

  pushIfString(args.toolSummary);
  if (name === "update_steps" || name === "update_plan" || name === "todo_write") {
    const list = asArray(args.steps) ?? asArray(args.todos) ?? asArray(args.plan) ?? [];
    for (const rawItem of list) {
      const item = asObject(rawItem);
      if (item) {
        pushIfString(item.title ?? item.content ?? item.step ?? item.subject);
        pushIfString(item.activeForm);
      }
    }
  } else if (name === "task_create" || name === "task_update") {
    pushIfString(args.subject ?? args.title);
    pushIfString(args.activeForm);
  } else if (name === "ask_question") {
    for (const rawQ of asArray(args.questions) ?? []) {
      const q = asObject(rawQ);
      if (q) {
        pushIfString(q.question);
        for (const opt of asArray(q.options) ?? []) {
          // Claude Code sends {label, description} option objects; a string option stays a leaf even if it parses as JSON.
          if (opt && typeof opt === "object") {
            pushIfString(opt.label);
            pushIfString(opt.description);
          } else {
            pushIfString(opt);
          }
        }
      }
    }
  } else if (name === "invoke_subagent") {
    pushIfString(args.Role);
  } else if (name === "write_file" || name === "edit_file") {
    const metadata = asObject(args.ArtifactMetadata);
    if (metadata) {
      pushIfString(metadata.Summary);
    }
  } else if (name === "swarm") {
    pushIfString(args.title);
  } else if (name === "run_workflow") {
    pushIfString(args.Description);
  }

  return texts;
}

export function extractUiTextsFromToolCalls(toolCalls) {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) {
    return [];
  }
  const texts = [];
  for (const call of toolCalls) {
    texts.push(...extractUiTextsFromToolCall(call));
  }
  return texts;
}
