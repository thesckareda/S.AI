import type { McpServerSpec } from "../core/config.ts";

/** The `--mcp-config` JSON Claude Code accepts. */
export function mcpForClaude(servers: Record<string, McpServerSpec>): string {
  const mcpServers = Object.fromEntries(
    Object.entries(servers).map(([name, s]) => [
      name,
      s.url ? { type: "http", url: s.url, headers: s.headers ?? {} } : { type: "stdio", command: s.command, args: s.args ?? [], env: s.env ?? {} },
    ]),
  );
  return JSON.stringify({ mcpServers });
}
