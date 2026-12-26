// Loaded into OpenCode by S.AI for one run. Asks the gate before every tool;
// throwing stops the call. Does nothing outside an S.AI run.
export const SaiGate = async () => {
  const url = process.env.SAI_GATE_URL;
  const token = process.env.SAI_GATE_TOKEN;
  if (!url || !token) return {};
  return {
    "tool.execute.before": async (input, output) => {
      let answer;
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ tool: input.tool, args: output?.args ?? {}, callId: input.callID }),
        });
        answer = await res.json();
      } catch (err) {
        throw new Error(`S.AI gate unavailable, blocking: ${err.message}`);
      }
      if (answer?.decision !== "allow") throw new Error(answer?.reason || "blocked by S.AI");
    },
  };
};
