# Security policy

S.AI exists to stop an AI doing things you didn't allow, so a way round it is the most important bug there is.

## Reporting

Please **do not open a public issue**. Report it privately through [GitHub's security advisories](https://github.com/thesckareda/S.AI/security/advisories/new). Include what you did, what happened and what should have happened. A small script or test case helps most.

You should hear back within a week. This is a small project, so please allow reasonable time for a fix before publishing.

## What counts

- An action runs without the approval the rules say it needs.
- A model, a document, a repository or an agent loosens a rule, widens a capability or approves its own request.
- Files, secrets or network addresses are reached that should not be.
- An adapter rated `enforced` runs a tool that S.AI never saw, or runs it when the check is broken.

## What is already known

These are documented limits, not new findings. Ideas for closing them are welcome as normal issues.

- Provenance tracking is a text heuristic.
- Without Docker or bubblewrap there is no sandbox; shell commands ask, then run on the host.
- Claude Code's `PreToolUse` hook does not cover `@`-mentioned files or commands a skill injects.
- Cooperative and observe-only agents can act without asking, and may load project settings.
- An agent's shell commands can read the gate token from their environment. The gate cannot approve anything.
- The log is hash-chained: it shows edits, but someone who can rewrite the whole database can rebuild the chain.

## Status

The code has had one adversarial review by an AI agent, whose findings are fixed and covered by tests in `test/security.test.ts`. It has **not** had a professional audit.

Only the latest release on `main` receives fixes.
