#!/usr/bin/env node
const argv = process.argv.slice(2);
const emit = (m: object) => process.stdout.write(`${JSON.stringify(m)}\n`);
for await (const _ of process.stdin);
emit({ type: "item.completed", item: { type: "agent_message", text: argv.join(" ") } });
