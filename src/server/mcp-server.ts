// `sai mcp`: S.AI's gated tools for any MCP client. There is no way to ask a
// person over this link, so anything that would need approval is refused.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Harness } from "../agent/harness.ts";
import { newId } from "../core/util.ts";
import { validateArgs, type ToolContext } from "../tools/types.ts";

export async function serveMcp(harness: Harness): Promise<void> {
  const session = newId("mcp");
  const broker = harness.broker("mcp-client", { session });
  const ctx: ToolContext = { workspace: harness.workspace, config: harness.config, session, provenanceOf: (a) => broker.taint.provenanceOf(a) };
  const server = new Server({ name: "sai", version: "0.1.0" }, { capabilities: { tools: {} } });
  // Extraction needs a model call, which an MCP client didn't ask to pay for.
  const tools = () => [...harness.tools.values()].filter((t) => t.name !== "web_extract" && !t.name.startsWith("mcp__"));

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools().map((t) => ({ name: t.name, description: t.description, inputSchema: t.schema as any })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });
    const tool = tools().find((t) => t.name === request.params.name);
    if (!tool) return fail("no such tool");
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    const invalid = validateArgs(tool.schema, args);
    if (invalid) return fail(invalid);
    try {
      const outcome = await broker.run(() => tool.describe(args, ctx), newId("call"), (a) => tool.run(a, ctx));
      if (outcome.status !== "committed") return fail(`${outcome.status} (${outcome.rule}): ${outcome.reason}`);
      const text = String(outcome.result);
      if (tool.output(args, ctx) === 3) broker.taint.addUntrusted(text);
      return { content: [{ type: "text" as const, text }] };
    } catch (err) {
      return fail((err as Error).message);
    }
  });

  const transport = new StdioServerTransport();
  const closed = new Promise<void>((r) => {
    server.onclose = r;
    process.stdin.once("end", r);
  });
  await server.connect(transport);
  await closed;
}
