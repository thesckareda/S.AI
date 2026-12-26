// Runs inside another agent's hook. Reads the hook's JSON, asks S.AI, answers in
// that agent's dialect. Any failure exits 2, which all of them treat as "block".
// Outside an S.AI run (no SAI_GATE_URL) it does nothing.

export function parseHookInput(raw: string): { tool: string; args: Record<string, unknown>; callId?: string } {
  const data = JSON.parse(raw);
  const tool = data.tool_name;
  if (typeof tool !== "string" || !tool) throw new Error("hook input has no tool_name");
  return { tool, args: data.tool_input ?? {}, callId: data.tool_use_id ?? data.tool_call_id ?? data.extra?.tool_call_id };
}

export function formatAnswer(dialect: string, allow: boolean, reason: string): string {
  if (dialect === "claude" || dialect === "codex") {
    return JSON.stringify({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: allow ? "allow" : "deny", permissionDecisionReason: reason },
    });
  }
  if (dialect === "hermes") return JSON.stringify(allow ? {} : { action: "block", message: reason });
  return JSON.stringify({ decision: allow ? "allow" : "deny", reason });
}

async function main(): Promise<void> {
  // Given on the command line, the address can't be blanked through the environment.
  const url = process.argv[3] || process.env.SAI_GATE_URL;
  const token = process.env.SAI_GATE_TOKEN;
  if (!url && !token) return;
  const dialect = process.argv[2] ?? "generic";
  if (!url?.startsWith("http://127.0.0.1:") || !token) throw new Error("gate settings are incomplete");
  let raw = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) raw += chunk;
  const res = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(parseHookInput(raw)),
    // Shorter than the host's own hook timeout, so we are the ones who decide.
    signal: AbortSignal.timeout(Number(process.env.SAI_GATE_TIMEOUT_MS) || 280_000),
  });
  const answer: any = await res.json();
  if (!res.ok || (answer.decision !== "allow" && answer.decision !== "deny")) throw new Error("gate gave no decision");
  process.stdout.write(formatAnswer(dialect, answer.decision === "allow", String(answer.reason ?? "")));
}

if (import.meta.main) {
  main().catch((err) => {
    process.stderr.write(`S.AI gate unavailable, blocking: ${err.message}\n`);
    process.exitCode = 2;
  });
}
