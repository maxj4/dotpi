/**
 * compaction-check.ts
 *
 * Context limits per model (`compaction.modelOverrides` in settings.json) are keyed by the exact model id. A new
 * model version has no entry, so pi silently falls back to the default: with a 1M-token model it then summarises a
 * session only at about 984k tokens, and until then sends the whole history again with every request (found
 * 2026-12-27: ten of 17 sessions with a new model version had grown past the intended limit).
 *
 * Shows a warning when a session starts with such a model or switches to it, once per model.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { agentDir } from "./_shared/agent-dir.ts";

/** pi starting to summarise later than this is worth a warning. */
const WARN_ABOVE_TOKENS = 500_000;

type ModelInfo = { provider: string; id: string; contextWindow: number };

/** The warning for a model whose sessions grow past WARN_ABOVE_TOKENS, or undefined when its limit is fine. */
export function missingLimitWarning(model: ModelInfo, compaction: { enabled: boolean; reserveTokens: number }): string | undefined {
  const start = model.contextWindow - compaction.reserveTokens;
  if (!compaction.enabled || start <= WARN_ABOVE_TOKENS) return undefined;
  const key = `${model.provider}/${model.id}`;
  return (
    `No context limit for ${key}: pi summarises long sessions only at about ${Math.round(start / 1000)}k tokens. ` +
    `Add "${key}" to compaction.modelOverrides in settings.json; "reserveTokens": ${model.contextWindow - 400_000} starts at 400k.`
  );
}

export default function (pi: ExtensionAPI) {
  const checked = new Set<string>();

  const check = (model: ModelInfo | undefined, ctx: ExtensionContext) => {
    if (!model || !ctx.hasUI) return;
    const key = `${model.provider}/${model.id}`;
    if (checked.has(key)) return;
    checked.add(key);
    const settings = SettingsManager.create(ctx.cwd, agentDir(), { projectTrusted: ctx.isProjectTrusted() });
    const warning = missingLimitWarning(model, settings.getCompactionSettings(model));
    if (warning) ctx.ui.notify(warning, "warning");
  };

  pi.on("session_start", async (_event, ctx) => check(ctx.model, ctx));
  pi.on("model_select", async (event, ctx) => check(event.model, ctx));
}
