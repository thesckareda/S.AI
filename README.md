<div align="center">

# S.AI

**One harness for any agent and any model, with one set of safety rules.**

*The AI proposes. Ordinary code decides.*

[![CI](https://github.com/thesckareda/S.AI/actions/workflows/ci.yml/badge.svg)](https://github.com/thesckareda/S.AI/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node 24.2+](https://img.shields.io/badge/node-%E2%89%A524.2-brightgreen)

[Quick start](#quick-start) · [Agents](#agents) · [Safety](#safety) · [Customise](#customise) · [Design](docs/architecture-overview.md)

</div>

---

Claude Code, OpenCode, Hermes, Codex and Gemini CLI each have their own permission system, their own settings and their own idea of what is safe. S.AI puts **one gate** in front of all of them, and in front of its own agent loop running on Claude, DeepSeek or any OpenAI-compatible model.

```mermaid
flowchart LR
    M["Models<br/>Claude · DeepSeek · OpenAI-compatible"] -- proposes --> G{"S.AI gate<br/>plain code, no AI"}
    A["Agents<br/>Claude Code · OpenCode · Hermes · Codex · Gemini"] -- proposes --> G
    G -- allow --> W["files · shell · web · MCP"]
    G -- ask --> U(["you"])
    U -- "approve the exact content" --> W
    G -- deny --> X["blocked"]
    G --> L[("hash-chained log")]
```

- **Any brain.** Swap models or agents per task, or make them work as a team: one does the work, another checks it.
- **One rulebook.** Allow, ask or deny, decided the same way for every agent.
- **Fails closed.** If the check can't run, the action doesn't either.
- **Everything is yours to change.** Models, agents, tools, rules, skills, hooks and plugins.

> **Status: early (0.1).** Tests cover the rules and the adapters, and Claude Code and OpenCode are checked with the real programs using a scripted model. It has not yet been run against real paid models, and it has not had a professional security audit. Read [the limits](#limits) before relying on it.

## Quick start

Needs [Node](https://nodejs.org) 24.2 or newer.

```sh
npm install -g https://github.com/thesckareda/S.AI/releases/latest/download/sai-harness.tgz
sai doctor        # what is installed, which models are ready, how safe each agent is
```

Or from a clone, to work on it:

```sh
git clone https://github.com/thesckareda/S.AI.git && cd S.AI
npm install && npm link
```

Give it a model, then a task:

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

Claude requests go out with Anthropic's server-side fallback switched on (if a safety check declines a request, another Claude model may answer it). Claude Opus 5.6 needs 30-day data retention on your account.

## Agents

| Agent | Level | How it is held | Checked with the real program |
|---|---|---|---|
| Claude Code | **enforced** | `PreToolUse` hook, set to block if it fails; your settings only | yes, 2.1.358 |
| OpenCode | **enforced** | plugin hook; the task is sent only after the plugin reports in; your settings only | yes, 1.19.5 |
| Hermes | **enforced** after `sai adapters install hermes`, else cooperative | `pre_tool_call` shell hook with `fail_closed` | hook and tool dispatch (0.23.6); not a whole session |
| Gemini CLI | cooperative | `BeforeTool` hook plus ACP prompts; Gemini runs the tool if a hook can't start | no |
| Codex | observe | started in Codex's read-only sandbox | no |
| OpenClaw | cooperative | ACP prompts | no |
| Any [ACP](https://agentclientprotocol.com) agent | cooperative | ACP prompts | with a stand-in agent |

- **enforced**: every tool call passes S.AI first, and a broken check blocks.
- **cooperative**: the agent asks when it decides to. It is limited to work inside the project unless you pass `--trust-agent`.
- **observe**: the agent may look, not change.

Check the two verified ones on your own machine. It uses a scripted model, so it costs nothing:

```sh
npm run verify -- claude
npm run verify -- opencode
```

Add any other ACP agent with config alone:

```json
{ "agents": { "my-agent": { "kind": "acp", "command": "my-agent", "args": ["acp"] } } }
```

## Safety

| Effect | Example | Default |
|---|---|---|
| E0–E1 | think, read a public page | automatic |
| E2 | read your files | automatic inside the project; secrets always ask |
| E3 | edit inside the project, sandboxed command | automatic |
| E4–E5 | anything outside, unsandboxed command, unknown tool | **asks** |
| E6 | delete, force-push, deploy | **asks, and you type a code** |

On top of that:

- S.AI's and other agents' settings can't be changed by an agent. No rule or grant lifts this.
- If an action's details came from a web page, email or tool output, it asks, even if a rule would have allowed it.
- After private files have been read, a web address you didn't name, picked up from something read, asks first. With another agent, whose reading S.AI can't see, that means any address you didn't name.
- Approval is tied to the exact content. If anything changes, it is asked again.
- With no terminal to ask on, the answer is no.
- Programs are looked up on your `PATH`, never in the project folder, so a repository can't slip in its own `docker` or `claude`.
- Claude Code and OpenCode are started without the project's own settings. Claude Code still gets the project notes (`AGENTS.md`, `CLAUDE.md`).

**Sandbox:** shell commands run inside Docker (with `node:24-alpine` pulled) or WSL2 / Linux with bubblewrap. Without either, every shell command asks and then runs directly on your machine.

Found a way round it? Please report it privately: see [SECURITY.md](SECURITY.md).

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

`sai --help` lists every option.

## Customise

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

A plugin is one `.ts` or `.js` file that exports `register(api)` and can add tools, model providers, agent adapters and pre-tool checks. It needs no imports from S.AI. See [the examples](examples/).

## Limits

- Tracking where information came from is a text match. Rewritten or encoded text can slip past it, so treat it as an extra net, not a wall.
- Claude Code's hook does not cover files you `@`-mention, or commands a skill injects.
- Gemini, Codex, OpenClaw and other ACP agents may still load settings from the project folder. Only run them on projects you trust.
- For another agent's web fetch, S.AI checks the address as written, not where the name resolves to.
- An agent's own shell commands can see the token S.AI's hooks use. It can only ask for decisions, never approve.
- Inside the sandbox `.git` is read-only, so commit outside it.
- In MCP mode there is no way to ask you, and in `sai acp` there is no way to type the code, so those actions are refused.
- OpenCode 2.x is untested. If its plugin format differs, S.AI refuses to send the task.
- Self-improvement stops at "you approve it". Automatic replay, shadow and canary testing are not built.
- The multi-tenant cloud design (Kubernetes, Temporal, NATS) is a design only.

## Contributing

```sh
npm run check     # type check and tests; no network or model credits needed
```

Start with [CONTRIBUTING.md](CONTRIBUTING.md). Real-model reports, Linux and macOS experience, and new agent adapters are especially welcome.

## License

[MIT](LICENSE). The other products named here belong to their owners; S.AI is not affiliated with or endorsed by them.
