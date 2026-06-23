/**
 * Human-in-the-loop agent built on the Claude Agent SDK.
 *
 * The agent works autonomously, but every time it wants to do something
 * consequential — write a file, edit a file, run a shell command — it pauses
 * and asks YOU. You can:
 *
 *   [a]   allow      run the tool call exactly as proposed
 *   [e]   edit       change the tool's input before it runs
 *   [d]   deny       refuse, and tell the agent why (it adapts and tries again)
 *   [all] allow all  stop prompting for the rest of the session
 *
 * Read-only tools (Read / Glob / Grep) run automatically without prompting, so
 * the agent can explore freely; only side-effecting actions are gated.
 * Destructive shell commands (rm -rf, mkfs, dd of=..., ...) are hard-blocked
 * and never offered for approval, even in "allow all" mode.
 *
 * Usage:
 *   npm run dev -- "your task here"
 *   npm run dev          # then type the task when prompted
 */

import { query } from "@anthropic-ai/claude-agent-sdk";
import * as readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

const MODEL = "claude-opus-4-8";

// Tools the agent may run on its own — read-only, no side effects.
const AUTO_ALLOWED_TOOLS = ["Read", "Glob", "Grep"];

// One shared readline interface for the whole session. canUseTool awaits the
// user here while the agent loop is paused, so there's no contention on stdin.
const rl = readline.createInterface({ input, output });

// Once the user picks "allow all", non-destructive tools stop prompting for the
// rest of the session. Destructive commands are still hard-blocked regardless.
let allowAll = false;

// ANSI colors — small helpers, no dependency.
const c = {
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
};

/** Render a tool call as a readable one-liner for the approval prompt. */
function describeToolCall(toolName: string, toolInput: Record<string, unknown>): string {
  switch (toolName) {
    case "Bash":
      return `$ ${String(toolInput.command ?? "")}`;
    case "Write":
      return `write ${String(toolInput.file_path ?? "")} ` +
        c.dim(`(${String(toolInput.content ?? "").length} chars)`);
    case "Edit":
      return `edit ${String(toolInput.file_path ?? "")}\n` +
        c.dim(`    - ${String(toolInput.old_string ?? "")}\n`) +
        c.dim(`    + ${String(toolInput.new_string ?? "")}`);
    default:
      return JSON.stringify(toolInput, null, 2);
  }
}

// Shell commands that are refused outright — never even offered for approval.
// Keep this conservative: each entry is [pattern, human-readable reason].
const DESTRUCTIVE_PATTERNS: Array<[RegExp, string]> = [
  [/\brm\b[^\n]*\s-{1,2}[a-z]*[rf]/i, "recursive/forced file deletion (rm -rf)"],
  [/\bmkfs\b/i, "filesystem format (mkfs)"],
  [/\bdd\b[^\n]*\bof=/i, "raw disk write (dd of=...)"],
  [/>\s*\/dev\/(sd|nvme|disk|hd)/i, "write to a raw block device"],
  [/:\s*\(\s*\)\s*\{[^}]*\|[^}]*&\s*\}/, "fork bomb"],
  [/\bchmod\s+-R\s+0*777\s+\//, "world-writable recursive chmod on /"],
];

/** Returns a reason string if the tool call is hard-blocked by policy, else null. */
function destructiveReason(toolName: string, toolInput: Record<string, unknown>): string | null {
  if (toolName !== "Bash") return null;
  const command = String(toolInput.command ?? "");
  for (const [pattern, reason] of DESTRUCTIVE_PATTERNS) {
    if (pattern.test(command)) return reason;
  }
  return null;
}

/**
 * The approval gate. The SDK calls this for any tool NOT in `allowedTools`.
 * Returning { behavior: "allow", updatedInput } runs the tool (optionally with
 * edited input); returning { behavior: "deny", message } refuses and feeds the
 * message back to the agent so it can change course.
 */
async function canUseTool(
  toolName: string,
  toolInput: Record<string, unknown>,
): Promise<
  | { behavior: "allow"; updatedInput: Record<string, unknown> }
  | { behavior: "deny"; message: string }
> {
  console.log();
  console.log(c.yellow(c.bold(`>> Agent wants to use: ${toolName}`)));
  console.log(c.yellow("│ ") + describeToolCall(toolName, toolInput).split("\n").join("\n" + c.yellow("│ ")));

  // Hard safety policy: destructive shell commands are refused outright, even
  // in "allow all" mode. The reason is fed back so the agent can adjust.
  const blocked = destructiveReason(toolName, toolInput);
  if (blocked) {
    console.log(c.red(`   ✗ auto-denied by safety policy: ${blocked}`));
    return {
      behavior: "deny",
      message: `Blocked by safety policy: ${blocked}. Take a safer, more targeted approach (avoid this command).`,
    };
  }

  // "Allow all" mode: skip the prompt for everything that isn't hard-blocked.
  if (allowAll) {
    console.log(c.green("   ✓ allowed (allow-all mode)"));
    return { behavior: "allow", updatedInput: toolInput };
  }

  // Loop until we get a valid decision.
  for (;;) {
    const answer = (await rl.question(c.bold("   [a]llow / [e]dit / [d]eny / [all] allow-all ? "))).trim().toLowerCase();

    if (answer === "all") {
      allowAll = true;
      console.log(c.green("   ✓ allowed — auto-allowing the rest of this session (destructive commands still blocked)"));
      return { behavior: "allow", updatedInput: toolInput };
    }

    if (answer === "a" || answer === "allow" || answer === "") {
      console.log(c.green("   ✓ allowed"));
      return { behavior: "allow", updatedInput: toolInput };
    }

    if (answer === "d" || answer === "deny") {
      const reason =
        (await rl.question("   Reason to send back to the agent: ")).trim() ||
        "The user denied this action.";
      console.log(c.red("   ✗ denied"));
      return { behavior: "deny", message: reason };
    }

    if (answer === "e" || answer === "edit") {
      console.log(c.dim("   Current input:"));
      console.log(c.dim("   " + JSON.stringify(toolInput)));
      const edited = (await rl.question("   New input as JSON (blank to keep): ")).trim();
      if (!edited) {
        return { behavior: "allow", updatedInput: toolInput };
      }
      try {
        const parsed = JSON.parse(edited) as Record<string, unknown>;
        console.log(c.green("   ✓ allowed with edited input"));
        return { behavior: "allow", updatedInput: parsed };
      } catch {
        console.log(c.red("   ! not valid JSON — try again"));
        continue;
      }
    }

    console.log(c.dim("   Please answer a, e, d, or all."));
  }
}

async function main(): Promise<void> {
  const promptFromArgs = process.argv.slice(2).join(" ").trim();
  const prompt =
    promptFromArgs || (await rl.question(c.bold("What should the agent do? "))).trim();

  if (!prompt) {
    console.error("No task given. Exiting.");
    rl.close();
    process.exit(1);
  }

  console.log(c.dim(`\nRunning on ${MODEL}. Read-only tools auto-run; writes/commands need your OK.\n`));

  try {
    for await (const message of query({
      prompt,
      options: {
        model: MODEL,
        systemPrompt:
          "You are a careful coding assistant operating with a human in the loop. " +
          "Work in small, reviewable steps. Before a write or command, briefly say what " +
          "you're about to do and why.",
        // Read-only tools run automatically; the rest hit canUseTool.
        allowedTools: AUTO_ALLOWED_TOOLS,
        // "default" => tools not in allowedTools are routed to canUseTool.
        permissionMode: "default",
        canUseTool,
      },
    })) {
      switch (message.type) {
        case "assistant": {
          // Stream the agent's natural-language output as it arrives.
          for (const block of message.message.content) {
            if (block.type === "text") {
              process.stdout.write(block.text);
            }
          }
          break;
        }
        case "result": {
          console.log();
          if (message.subtype === "success") {
            console.log(c.green(c.bold("\n✓ Done.")));
            if (typeof message.total_cost_usd === "number") {
              console.log(c.dim(`  cost: $${message.total_cost_usd.toFixed(4)}`));
            }
          } else {
            console.log(c.red(`\n■ Stopped: ${message.subtype}`));
          }
          break;
        }
        default:
          break;
      }
    }
  } finally {
    rl.close();
  }
}

main().catch((err) => {
  console.error("\nFatal error:", err);
  rl.close();
  process.exit(1);
});
