# hitl-agent

A **human-in-the-loop (HITL) agent** built on the [Claude Agent SDK](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk).

The agent works autonomously, but every time it wants to do something
consequential — write a file, edit a file, run a shell command — it **pauses and
asks you**. For each gated action you can:

| Key   | Action        | What happens |
|-------|---------------|--------------|
| `a`   | **allow**     | The tool runs exactly as the agent proposed |
| `e`   | **edit**      | You change the tool's input as JSON, then it runs |
| `d`   | **deny**      | You refuse and give a reason; the agent adapts and tries another way |
| `all` | **allow all** | Stop prompting for the rest of the session (destructive commands stay blocked) |

Read-only tools (`Read`, `Glob`, `Grep`) run automatically so the agent can
explore freely. Only side-effecting tools (`Write`, `Edit`, `Bash`) are gated.

**Destructive commands are hard-blocked.** Shell commands matching
`DESTRUCTIVE_PATTERNS` in `src/index.ts` (e.g. `rm -rf`, `mkfs`, `dd of=...`,
fork bombs) are refused automatically — they're never offered for approval, even
in "allow all" mode — and the reason is sent back so the agent picks another
approach.

## How it works

The whole HITL mechanism is one callback — `canUseTool` — passed to the SDK's
`query()`:

```ts
import { query } from "@anthropic-ai/claude-agent-sdk";

for await (const message of query({
  prompt,
  options: {
    model: "claude-opus-4-8",
    allowedTools: ["Read", "Glob", "Grep"], // auto-run, never prompts
    permissionMode: "default",              // everything else -> canUseTool
    canUseTool: async (toolName, input) => {
      // ...ask the human...
      return { behavior: "allow", updatedInput: input };
      // or:   { behavior: "deny",  message: "why not" };
    },
  },
})) { /* render messages */ }
```

- Any tool **not** in `allowedTools` is routed to `canUseTool` (because
  `permissionMode` is `"default"`).
- The callback returns one of two shapes:
  - `{ behavior: "allow", updatedInput }` — run it, optionally with edited input.
  - `{ behavior: "deny", message }` — refuse; `message` is fed back to the agent.

That's the entire pattern. `src/index.ts` just wraps it in a terminal UI.

## Setup

```bash
npm install
cp .env.example .env   # then put your ANTHROPIC_API_KEY in it
```

> The SDK reads `ANTHROPIC_API_KEY` from the environment. If you already use
> Claude Code and are logged in, it can reuse that login instead.

## Run

```bash
# pass the task as an argument
npm run dev -- "Add a CHANGELOG.md summarizing recent git history"

# or run with no args and type the task when prompted
npm run dev
```

To build and run the compiled version:

```bash
npm run build
node dist/index.js "your task"
```

## Example session

```
What should the agent do? rename old_name to new_name across the src folder

I'll search for occurrences first, then edit each file.

>> Agent wants to use: Edit
│ edit src/app.ts
│     - old_name
│     + new_name
   [a]llow / [e]dit / [d]eny ? a
   ✓ allowed

✓ Done.
```

## Extending it

- **Gate more or fewer tools** — move tool names in/out of `AUTO_ALLOWED_TOOLS`
  in `src/index.ts`.
- **Tune the destructive-command policy** — edit `DESTRUCTIVE_PATTERNS` in
  `src/index.ts` to add or relax the patterns that are hard-blocked.
- **Non-interactive policy** — replace the terminal prompt with rules
  (allowlist/denylist) for CI or server use.
- **Richer UI** — the callback is just async; swap the readline prompt for a
  web UI, Slack approval, etc.
