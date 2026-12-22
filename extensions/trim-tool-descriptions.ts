/**
 * trim-tool-descriptions.ts
 *
 * Shortens tool descriptions of pi-hermes-memory (checked against 0.14.2), which has no option for
 * it, by rewriting the provider payload:
 *
 *   - memory_add / memory_replace / memory_remove share the same ~2 KB description. memory_add keeps
 *     it, the other two get a short pointer.
 *   - skill_manage has a ~4 KB description that mostly repeats its own parameter descriptions and the
 *     guidelines the package adds to the system prompt. The short version keeps what only the
 *     description says.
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
	skill_manage:
		"Save and maintain reusable procedures as skills that survive across sessions: how to do something, not what happened. Not for finding skills that are already loaded. Create one after a task that took trial and error, when you found a non-obvious approach, or when the user teaches you a workflow. Actions: create (name, description, scope and a body), view (one skill_id, or the list without it), patch (one section), update (full rewrite), delete. For a body, pass when_to_use, procedure_steps and verification_steps (pitfalls is optional), or raw markdown in content. A global name already used in ~/.pi/agent/skills is rejected.",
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
