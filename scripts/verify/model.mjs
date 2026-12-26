// A scripted model on 127.0.0.1 speaking both the Anthropic and OpenAI wire formats.
import { createServer } from "node:http";

/** steps(format, toolNames) returns the tool calls to make, in order. */
export async function startModel(steps) {
  const seen = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    const path = req.url.split("?")[0];
    seen.push({ path, tools: (body.tools ?? []).map((t) => t.name ?? t.function?.name) });
    if (path.endsWith("/count_tokens")) return json(res, { input_tokens: 10 });
    if (path.endsWith("/v1/messages")) return anthropic(res, body, steps);
    if (path.endsWith("/chat/completions")) return openai(res, body, steps);
    res.writeHead(404).end("{}");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, seen, close: () => (server.closeAllConnections(), server.close()) };
}

const json = (res, body) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
const sse = (res) => res.writeHead(200, { "content-type": "text/event-stream" });

function anthropic(res, body, steps) {
  const names = (body.tools ?? []).map((t) => t.name);
  const done = (body.messages ?? []).flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((b) => b.type === "tool_result").length;
  const call = names.includes("Write") ? steps("anthropic", names)[done] : undefined;
  const block = call ? { type: "tool_use", id: `toolu_${done}`, name: call.name, input: call.args } : { type: "text", text: "all done" };
  const stop = call ? "tool_use" : "end_turn";
  const message = { id: `msg_${done}`, type: "message", role: "assistant", model: body.model, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } };
  if (!body.stream) return json(res, { ...message, content: [block], stop_reason: stop });
  sse(res);
  const emit = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  emit("message_start", { message: { ...message, content: [], stop_reason: null } });
  emit("content_block_start", { index: 0, content_block: call ? { ...block, input: {} } : { type: "text", text: "" } });
  emit("content_block_delta", { index: 0, delta: call ? { type: "input_json_delta", partial_json: JSON.stringify(call.args) } : { type: "text_delta", text: block.text } });
  emit("content_block_stop", { index: 0 });
  emit("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } });
  emit("message_stop", {});
  res.end();
}

function openai(res, body, steps) {
  const names = (body.tools ?? []).map((t) => t.function.name);
  const done = (body.messages ?? []).filter((m) => m.role === "tool").length;
  const call = names.includes("write") ? steps("openai", names)[done] : undefined;
  const delta = call
    ? { role: "assistant", tool_calls: [{ index: 0, id: `call_${done}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
    : { role: "assistant", content: "all done" };
  const finish = call ? "tool_calls" : "stop";
  const base = { id: `c${done}`, created: 0, model: body.model };
  if (!body.stream) return json(res, { ...base, object: "chat.completion", choices: [{ index: 0, message: delta, finish_reason: finish }] });
  sse(res);
  const emit = (choices, extra) => res.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices, ...extra })}\n\n`);
  emit([{ index: 0, delta, finish_reason: null }]);
  emit([{ index: 0, delta: {}, finish_reason: finish }], { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
  res.end("data: [DONE]\n\n");
}
