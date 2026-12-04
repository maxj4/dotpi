/**
 * trim-tool-descriptions.ts
 *
 * pi-hermes-memory (0.11.0) registers memory_add / memory_replace / memory_remove, each with the
 * same ~2 KB description (~500 tokens each). The package has no option to shorten them, so this
 * rewrites the provider payload: memory_add keeps the full text, the other two get a short
 * pointer. Saves ~1k input tokens per request.
 *
 * Deterministic rewrite -> prompt caching stays intact. Payloads without a `tools` array
 * (e.g. incremental thread continuations) are passed through unchanged.
 * Remove this file if a future pi-hermes-memory version shortens the descriptions itself.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const SHORT: Record<string, string> = {
	memory_replace:
		"Replace one existing persistent-memory entry (same rules and targets as memory_add). The target, old_text, and content fields are required.",
	memory_remove:
		"Remove one existing persistent-memory entry (same targets as memory_add). The target and old_text fields are required.",
};

export function trimTools(payload: any): any {
	if (!payload || !Array.isArray(payload.tools)) return undefined;
	let changed = false;
	const tools = payload.tools.map((t: any) => {
		// Anthropic: { name, description }; OpenAI-style: { function: { name, description } }
		const fn = t?.function ?? t;
		const short = fn && SHORT[fn.name];
		if (!short || typeof fn.description !== "string" || fn.description.length <= short.length) return t;
		changed = true;
		return t.function ? { ...t, function: { ...fn, description: short } } : { ...t, description: short };
	});
	return changed ? { ...payload, tools } : undefined;
}

export default function (pi: ExtensionAPI) {
	pi.on("before_provider_request", (event) => trimTools(event.payload));
}
