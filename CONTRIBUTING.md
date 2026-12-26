# Contributing

Thank you for helping. Bug reports, adapters for more agents, and reports from real use are all valuable.

## Set up

Needs Node 24.2 or newer.

```sh
git clone https://github.com/thesckareda/S.AI.git && cd S.AI
npm install
npm run check                 # type check and tests
npm run verify -- claude      # optional: the real Claude Code, scripted model, no cost
npm run verify -- opencode
```

Tests need no network, no API keys and no installed agents.

## Where things are

| Folder | What lives there |
|---|---|
| `src/core/` | the rules: policy, broker, capabilities, paths, command classification, config, event log |
| `src/agent/` | S.AI's own loop, teams, the reader for untrusted text |
| `src/adapters/` | other agents: the gate, their hooks and protocols |
| `src/models/` | model providers |
| `src/tools/` | files, shell and sandbox, web, MCP |
| `src/server/` | dashboard, API, ACP and MCP servers, approval prompts |
| `test/` | tests; `test/mocks/` are stand-in agents |
| `docs/` | the design and its diagrams |

## Rules for changes

1. **The AI never decides what is allowed.** Decisions are plain, testable code.
2. **When unsure, ask.** An unknown tool, argument or agent is treated as risky.
3. **Fail closed.** If a check can't run, the action doesn't.
4. **A change to the rules or an adapter needs a test that shows the bad thing did not happen**, not only that a function returned "deny".
5. Keep dependencies few. Say why in the pull request if you add one.

## Adding an agent

If it speaks ACP, users need only config. A built-in adapter is worth it when the agent has a **blocking** hook. Add it in `src/adapters/`, and rate it `enforced` only after showing with the real program that:

- a denied call does not happen,
- it still does not happen when S.AI is unreachable,
- a hostile project folder cannot switch the hook off.

Otherwise rate it `cooperative`. `scripts/verify/` shows how to check this without model credits.

## Pull requests

Keep them focused, run `npm run check`, and describe what you tested and what you did not. By contributing you agree your work is under the [MIT license](LICENSE) and that you follow the [code of conduct](CODE_OF_CONDUCT.md).
