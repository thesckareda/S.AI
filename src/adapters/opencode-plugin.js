// Loaded into OpenCode by S.AI for one run. Reports that it is running, then asks
// the gate before every tool; throwing stops the call. Does nothing outside S.AI.
export const SaiGate = async () => {
  const url = process.env.SAI_GATE_URL;
  const token = process.env.SAI_GATE_TOKEN;
  if (!url || !token) return {};
  const ask = async (body) => {
    const res = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return res.json();
  };
  // S.AI does not send the task until it has heard this.
  await ask({ hello: "opencode" }).catch(() => {});
  return {
    "tool.execute.before": async (input, output) => {
      let answer;
      try {
        answer = await ask({ tool: input.tool, args: output?.args ?? {}, callId: input.callID });
      } catch (err) {
        throw new Error(`S.AI gate unavailable, blocking: ${err.message}`);
      }
      if (answer?.decision !== "allow") throw new Error(answer?.reason || "blocked by S.AI");
    },
  };
};
