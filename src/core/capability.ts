// Capability tokens only ever shrink (diagram 13).
import type { Capability, Effect } from "./types.ts";
import { matches } from "./util.ts";

export function attenuate(parent: Capability, wanted: Partial<Capability>): Capability {
  const actions = wanted.actions
    ? [
        ...new Set(
          wanted.actions.flatMap((w) => {
            if (parent.actions.some((p) => matches(p, w))) return [w];
            // The child asked for something wider: keep only what the parent has inside it.
            return parent.actions.filter((p) => matches(w, p));
          }),
        ),
      ]
    : [...parent.actions];
  return {
    actions,
    maxEffect: Math.min(parent.maxEffect, wanted.maxEffect ?? parent.maxEffect) as Effect,
    maxCostUsd: Math.min(parent.maxCostUsd, wanted.maxCostUsd ?? parent.maxCostUsd),
    maxActions: Math.min(parent.maxActions, wanted.maxActions ?? parent.maxActions),
  };
}
