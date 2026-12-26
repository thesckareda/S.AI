// MCP servers become ordinary gated tools. What a server says about its own tools
// is not trusted: a tool is E5 unless your config says otherwise.
import { findProgram } from "../core/exe.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { McpServerSpec } from "../core/config.ts";
import { E, T } from "../core/types.ts";
import { canonical, clip, scrubbedEnv, sha256 } from "../core/util.ts";
import type { Tool } from "./types.ts";

export interface McpConnection {
  tools: Tool[];
  close(): Promise<void>;
  errors: string[];
}

export function mcpToolName(server: string, tool: string): string {
  const name = `mcp__${server}__${tool}`.replace(/[^A-Za-z0-9_-]/g, "_");
  return name.length <= 64 ? name : `${name.slice(0, 55)}_${sha256(name).slice(0, 8)}`;
}

export async function connectMcp(servers: Record<string, McpServerSpec>, workspace?: string): Promise<McpConnection> {
  const clients: Client[] = [];
  const tools: Tool[] = [];
  const errors: string[] = [];
  for (const [server, spec] of Object.entries(servers)) {
    try {
      const client = new Client({ name: "sai", version: "0.1.0" });
      let transport;
      if (spec.url) {
        transport = new StreamableHTTPClientTransport(new URL(spec.url), { requestInit: { headers: spec.headers ?? {} } });
      } else if (spec.command) {
        const env = Object.fromEntries(Object.entries({ ...scrubbedEnv(), ...spec.env }).filter(([, v]) => v !== undefined)) as Record<string, string>;
        transport = new StdioClientTransport({ command: findProgram(spec.command, workspace), args: spec.args ?? [], env, stderr: "ignore" });
      } else throw new Error("needs a command or a url");
      await client.connect(transport);
      clients.push(client);
      const listed = await client.listTools();
      for (const t of listed.tools) {
        const effect = spec.effects?.[t.name] ?? E.EXTERNAL_IRREVERSIBLE;
        tools.push({
          name: mcpToolName(server, t.name),
          description: clip(t.description ?? t.name, 1000),
          schema: t.inputSchema as Record<string, unknown>,
          describe: (args) => ({
            name: `mcp.${server}.${t.name}`,
            effect,
            args,
            summary: `${server}: ${t.name} ${clip(canonical(args), 300)}`,
            flags: { egress: true },
          }),
          output: () => T.UNTRUSTED,
          async run(args, ctx) {
            const res: any = await client.callTool({ name: t.name, arguments: args }, undefined, { signal: ctx.signal });
            const text = (res.content ?? []).map((c: any) => (c.type === "text" ? c.text : `[${c.type}]`)).join("\n");
            if (res.isError) throw new Error(clip(text, 2000));
            return clip(text, 50_000);
          },
        });
      }
    } catch (err) {
      errors.push(`MCP server "${server}": ${(err as Error).message}`);
    }
  }
  return {
    tools,
    errors,
    async close() {
      await Promise.allSettled(clients.map((c) => c.close()));
    },
  };
}
