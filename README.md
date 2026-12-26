# S.AI

One harness that runs any agent and any model, with one set of safety rules.

**The AI proposes. Ordinary code decides.** Every action, whether it comes from S.AI's own loop or from another agent, goes through the same checkpoint: allow, ask you, or deny. Everything is written to a log that can't be edited without it showing.

## Start

Needs Node 24 or newer.

```sh
npm install
npm link          # puts `sai` on your PATH (or use: node bin/sai.js)
sai doctor        # what is installed, which models are ready, how safe each agent is
```

Give it at least one model:

| Model | Set up |
|---|---|
| Claude (default) | `ant auth login`, or set `ANTHROPIC_API_KEY`. The `ant` CLI: <https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart> |
| DeepSeek | set `DEEPSEEK_API_KEY`, use `--model deepseek` or `deepseek-pro` |
| OpenRouter (incl. Nous Hermes) | set `OPENROUTER_API_KEY`, use `--model openrouter` |
| Ollama, on your machine | `--model local` |
| Anything OpenAI- or Claude-compatible | add it under `models` in your config |

If Claude Code says its own `/login` is expiring or has ended, run `/login` before using `ant auth login`, or it can switch to that sign-in without asking, which sends the conversation to your Console organization and bills it.

```sh
sai run "add a test for the date parser"
sai run "review this repo" --agent claude
sai chat
```

Claude notes: requests go out with Anthropic's server-side fallback switched on (if a safety check declines a request, another Claude model may answer it). Claude Opus 5.6 needs 30-day data retention on your account.

## Agents it can drive

| Agent | Level | How it is held | Checked against the real program |
|---|---|---|---|
| Claude Code | enforced | `PreToolUse` hook, set to block if it fails; your settings only | yes, 2.1.358, including "S.AI unreachable", `bypassPermissions` and a hostile project folder |
| OpenCode | enforced | plugin hook; the task is sent only after the plugin reports in; your settings only | yes, 1.19.5, including MCP tools and a hostile project folder |
| Hermes | enforced after `sai adapters install hermes`, else cooperative | `pre_tool_call` shell hook with `fail_closed` | tool dispatch and hook yes (0.23.6); a whole chat session no |
| Gemini CLI | cooperative | `BeforeTool` hook plus ACP prompts; Gemini runs the tool if a hook can't start | no (needs a Gemini key) |
| Codex | observe | started in Codex's read-only sandbox | no |
| OpenClaw | cooperative | ACP prompts | no (not installed here) |
| Any ACP agent | cooperative | ACP prompts | with a stand-in agent |

- **enforced**: every tool call passes S.AI first, and a broken check blocks.
- **cooperative**: the agent asks when it decides to. It is limited to work inside the project unless you pass `--trust-agent`.
- **observe**: the agent may look, not change.

"Checked" means the real program ran with a scripted stand-in model on this machine, so no model credits were used. **No agent has yet been run against its real model through S.AI.**

Add your own ACP agent with config only:

```json
{ "agents": { "my-agent": { "kind": "acp", "command": "my-agent", "args": ["acp"] } } }
```

## What needs your approval

| Effect | Example | Default |
|---|---|---|
| E0–E1 | think, read a public page | automatic |
| E2 | read your files | automatic inside the project; secrets always ask |
| E3 | edit inside the project, sandboxed command | automatic |
| E4–E5 | anything outside, unsandboxed command, unknown tool | **asks** |
| E6 | delete, force-push, deploy | **asks, and you type a code** |

On top of that:

- S.AI's and other agents' settings can't be changed by an agent. Ever.
- If an action's details came from a web page, email or tool output, it asks, even if a rule would have allowed it.
- After private files have been read, a web address that you didn't name, and that came from something read, asks first. With another agent, whose reading S.AI can't see, that means any address you didn't name.
- Programs are looked up on your `PATH`, never in the project folder, so a repository can't slip in its own `docker` or `claude`.
- Claude Code and OpenCode are started without the project's own settings, so a repository can't switch the checks off or run code at start-up. Claude Code still gets the project notes (`AGENTS.md`, `CLAUDE.md`).
- Approval is tied to the exact content. If anything changes, it is asked again.
- With no terminal to ask on, the answer is no.

**Sandbox:** shell commands run inside Docker (with `node:24-alpine` pulled) or WSL2 with bubblewrap. Without either, every shell command asks and runs directly on your machine.

## Commands

```
sai run "task" [--model NAME | --agent NAME]
sai chat
sai team parallel "model:claude=write tests" "agent:hermes=write docs"
sai team review "task" --actor agent:claude --verifier model:deepseek
sai team best "task" --member model:claude --member model:deepseek --judge model:claude
sai serve                  dashboard for approvals and replay, task API, OpenAI-compatible endpoint
sai acp | sai mcp          use S.AI from an editor (ACP) or as a tool server (MCP)
sai watch | sai proposals  it suggests work; nothing runs until you accept
sai memory | sai skills    what it remembers; SKILL.md skills from all your agents
sai log [--verify]         the record of what happened
sai grant add shell.run --where "npm test" --days 7
sai learn                  improvements it proposes; you approve, and can roll back
```

`sai --help` has all options.

## Customising

Settings stack: built-in defaults → yours (`~/.sai/config.json`) → project (`.sai/config.json`) → profile → command flags.

A project file arrives with the repository, so it can **tighten** safety rules but never loosen them. Its models, agents, MCP servers, hooks and plugins run code or receive keys, so they are ignored until you read the file and run `sai trust`.

```json
{
  "model": "deepseek",
  "fallback": ["claude-fast"],
  "roles": { "verifier": "claude" },
  "budget": { "maxCostUsd": 1, "maxActions": 50 },
  "policy": {
    "deny": [{ "action": "shell.run", "where": "git push" }],
    "ask": [{ "action": "web.*" }]
  },
  "mcpServers": { "github": { "command": "my-github-mcp", "effects": { "list_issues": 1 } } },
  "hooks": { "preTool": [{ "matcher": "shell_run", "command": "node check.js" }] },
  "triggers": [{ "name": "weekly", "everyMinutes": 10080, "suggest": "Write the status report?", "task": "write it" }],
  "profiles": { "careful": { "policy": { "autoEffect": 1 }, "budget": { "maxCostUsd": 0.5 } } }
}
```

A plugin is a module listed under `plugins`, exporting `default (api) => {…}`, that can add tools, model providers, adapters and pre-tool checks.

## Limits worth knowing

- Tracking where information came from is a text match. Rewritten or encoded text can slip past it, so treat it as an extra net, not a wall.
- Claude Code's hook does not cover files you `@`-mention, or commands a skill injects.
- Gemini, Codex, OpenClaw and other ACP agents may still load settings from the project folder. Only run them on projects you trust.
- For another agent's web fetch, S.AI checks the address as written, not where the name resolves to.
- In `sai acp`, destructive actions are refused, because an editor's dialog can't ask you to type the code.
- Inside the sandbox `.git` is read-only, so commit outside it.
- An agent's own shell commands can see the token S.AI's hooks use. It can only ask for decisions, never approve.
- In MCP mode there is no way to ask you, so anything that would need approval is refused.
- OpenCode 2.x is untested. If its plugin format differs, S.AI refuses to send the task.
- Self-improvement stops at "you approve it". Automatic replay, shadow and canary testing are not built.
- The multi-tenant cloud design (Kubernetes, Temporal, NATS) is a design only.

## Develop

```sh
npm run check     # type check and tests; no network or model credits needed
```

Design: [`docs/architecture-overview.md`](docs/architecture-overview.md) and `docs/sai-architecture.puml`.
