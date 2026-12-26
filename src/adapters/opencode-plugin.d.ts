export declare const SaiGate: () => Promise<{
  "tool.execute.before"?: (input: { tool: string; callID: string }, output: { args: Record<string, unknown> }) => Promise<void>;
}>;
