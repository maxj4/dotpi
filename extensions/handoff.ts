/**
 * Derived from pi (https://github.com/earendil-works/pi), examples/extensions/handoff.ts.
 * Copyright (c) 2026 Earendil Inc. Licensed under the MIT License;
 * see THIRD_PARTY_NOTICES.md in the repository root.
 * Changes: model recommendation, configurable model guide, context-size hint.
 */

/**
 * Handoff extension - transfer context to a new focused session
 *
 * Instead of compacting (which is lossy), handoff extracts what matters
 * for your next task and creates a new session with a generated prompt.
 *
 * Usage:
 *   /handoff now implement this for teams as well
 *   /handoff execute phase one of the plan
 *   /handoff implement the agreed plan · suggested: sonnet-5.5, medium
 *
 * The generated prompt appears as a draft in the editor for review/editing.
 *
 * Model recommendation: the new session is preselected with a model and
 * thinking level for the next step (change with Ctrl+P before submitting).
 * A trailing "· suggested: <model>, <thinking>" in the args is used as-is;
 * otherwise the generator picks one from the model guide. If your system
 * prompt also recommends models, keep its use-lists in sync with the guide.
 *
 * Context-size hint: a footer status suggests /handoff once the context grows
 * past hintTokens (warning style past warnTokens). Footer only, no alerts.
 *
 * Optional config in ~/.pi/agent/handoff.json (pi's agent dir, so PI_CODING_AGENT_DIR
 * moves it; PI_HANDOFF_CONFIG overrides the path); every key is optional and missing keys keep the defaults below:
 *
 *   {
 *     "provider": "anthropic",
 *     "handoffModel": "claude-haiku-5-5",
 *     "hintTokens": 100000,
 *     "warnTokens": 200000,
 *     "models": [
 *       { "alias": "opus-5.5", "id": "claude-opus-5-5", "thinking": "high", "use": "planning, reviews" }
 *     ]
 *   }
 *
 * `models` replaces the whole default guide. An invalid file is ignored with a
 * warning and the defaults apply.
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { type Message, uuidv7 } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { BorderedLoader, convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";
import { agentDir } from "./_shared/agent-dir.ts";

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;
type Thinking = (typeof THINKING_LEVELS)[number];
type GuideEntry = { alias: string; id: string; thinking: Thinking; use: string };

export interface HandoffConfig {
	provider: string;
	/** Cheap model for generating the handoff prompt; falls back to the active model. */
	handoffModel: string;
	hintTokens: number;
	warnTokens: number;
	models: GuideEntry[];
}

export const DEFAULT_CONFIG: HandoffConfig = {
	provider: "anthropic",
	handoffModel: "claude-haiku-5-5",
	hintTokens: 100_000,
	warnTokens: 200_000,
	models: [
		{ alias: "opus-5.5", id: "claude-opus-5-5", thinking: "high", use: "planning, security/auth, payments/pricing, DB migrations, legal-adjacent work, unclear bugs, reviews" },
		{ alias: "sonnet-5.5", id: "claude-sonnet-5-5", thinking: "medium", use: "implementing an approved plan/batch, UI/copy, refactors, docs, routine fixes" },
		{ alias: "haiku-5.5", id: "claude-haiku-5-5", thinking: "low", use: "mechanical work: test runs, lint fixes, git chores, doc tweaks" },
	],
};

/** Merges a parsed handoff.json over the defaults; throws on invalid values. */
export function parseConfig(raw: unknown): HandoffConfig {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("config must be a JSON object");
	const r = raw as Record<string, unknown>;
	const str = (k: string, d: string) => {
		if (r[k] === undefined) return d;
		if (typeof r[k] !== "string" || !r[k]) throw new Error(`"${k}" must be a non-empty string`);
		return r[k] as string;
	};
	const num = (k: string, d: number) => {
		if (r[k] === undefined) return d;
		if (typeof r[k] !== "number" || !Number.isFinite(r[k]) || (r[k] as number) <= 0) throw new Error(`"${k}" must be a positive number`);
		return r[k] as number;
	};
	let models = DEFAULT_CONFIG.models;
	if (r.models !== undefined) {
		if (!Array.isArray(r.models) || r.models.length === 0) throw new Error(`"models" must be a non-empty array`);
		models = r.models.map((m, i) => {
			const e = (m ?? {}) as Record<string, unknown>;
			for (const k of ["alias", "id", "use"]) {
				if (typeof e[k] !== "string" || !e[k]) throw new Error(`models[${i}].${k} must be a non-empty string`);
			}
			if (!THINKING_LEVELS.includes(e.thinking as Thinking)) {
				throw new Error(`models[${i}].thinking must be one of ${THINKING_LEVELS.join(", ")}`);
			}
			return { alias: e.alias, id: e.id, thinking: e.thinking, use: e.use } as GuideEntry;
		});
	}
	return {
		provider: str("provider", DEFAULT_CONFIG.provider),
		handoffModel: str("handoffModel", DEFAULT_CONFIG.handoffModel),
		hintTokens: num("hintTokens", DEFAULT_CONFIG.hintTokens),
		warnTokens: num("warnTokens", DEFAULT_CONFIG.warnTokens),
		models,
	};
}

const CONFIG_PATH = process.env.PI_HANDOFF_CONFIG ?? resolve(agentDir(), "handoff.json");
let configError: string | undefined;
function loadConfig(): HandoffConfig {
	if (!existsSync(CONFIG_PATH)) return DEFAULT_CONFIG;
	try {
		return parseConfig(JSON.parse(readFileSync(CONFIG_PATH, "utf8")));
	} catch (err) {
		configError = `Handoff: ignoring ${CONFIG_PATH} (${err instanceof Error ? err.message : String(err)}); using defaults`;
		return DEFAULT_CONFIG;
	}
}
const CONFIG = loadConfig();
const PROVIDER = CONFIG.provider;
const HANDOFF_MODEL_ID = CONFIG.handoffModel;
const MODEL_GUIDE = CONFIG.models;
const HINT_TOKENS = CONFIG.hintTokens;
const WARN_TOKENS = CONFIG.warnTokens;
const STATUS_KEY = "handoff-hint";

interface Suggestion {
	id: string;
	thinking: Thinking;
	reason?: string;
}

// Handed from the old extension instance to the new one across newSession();
// module state does not survive the session replacement, globalThis does.
const PENDING_KEY = "__piHandoffPendingModel";
interface PendingModel extends Suggestion {
	parentSession?: string;
	createdAt: number;
}

function parseSuggestion(model: string, thinking: string, reason?: string): Suggestion | undefined {
	const m = model
		.trim()
		.toLowerCase()
		.replace(/^anthropic\//, "")
		.replace(/^claude-/, "")
		.replace(/-(\d+)-(\d+)$/, "-$1.$2");
	const entry = MODEL_GUIDE.find((g) => g.alias === m || g.alias.split("-")[0] === m);
	const t = thinking.trim().toLowerCase() as Thinking;
	if (!entry || !THINKING_LEVELS.includes(t)) return undefined;
	return { id: entry.id, thinking: t, reason: reason?.trim() || undefined };
}

/** Splits "goal · suggested: sonnet-5.5, medium" into goal and suggestion. */
function splitArgs(args: string): { goal: string; suggestion?: Suggestion } {
	const match = /\s*[·|-]?\s*suggested:\s*([\w./-]+)\s*,\s*(\w+)\s*$/i.exec(args);
	if (!match) return { goal: args.trim() };
	return { goal: args.slice(0, match.index).trim(), suggestion: parseSuggestion(match[1], match[2]) };
}

/** Strips the generator's trailing "NEXT_MODEL: alias | thinking | reason" line. */
function splitGenerated(text: string): { prompt: string; suggestion?: Suggestion } {
	const match = /\n?\s*NEXT_MODEL:\s*([^|\n]+)\|\s*([^|\n]+)(?:\|\s*([^\n]*))?\s*$/.exec(text);
	if (!match) return { prompt: text.trim() };
	return {
		prompt: text.slice(0, match.index).trim(),
		suggestion: parseSuggestion(match[1], match[2], match[3]),
	};
}

function updateContextHint(ctx: ExtensionContext): void {
	if (!ctx.hasUI) return;
	const tokens = ctx.getContextUsage()?.tokens;
	if (tokens == null || tokens < HINT_TOKENS) {
		ctx.ui.setStatus(STATUS_KEY, undefined);
		return;
	}
	const k = `${Math.round(tokens / 1000)}k`;
	const theme = ctx.ui.theme;
	ctx.ui.setStatus(
		STATUS_KEY,
		tokens >= WARN_TOKENS
			? theme.fg("warning", `ctx ${k} · /handoff recommended`)
			: theme.fg("dim", `ctx ${k} · consider /handoff`),
	);
}

const SYSTEM_PROMPT = `You are a context transfer assistant. Given a conversation history and the user's goal for a new thread, generate a focused prompt that:

1. Summarizes relevant context from the conversation (decisions made, approaches taken, key findings)
2. Lists any relevant files that were discussed or modified
3. Clearly states the next task based on the user's goal
4. Is self-contained - the new thread should be able to proceed without the old conversation

Format your response as a prompt the user can send to start the new thread. Be concise but include all necessary context. Do not include any preamble like "Here's the prompt" - just output the prompt itself.

Example output format:
## Context
We've been working on X. Key decisions:
- Decision 1
- Decision 2

Files involved:
- path/to/file1.ts
- path/to/file2.ts

## Task
[Clear description of what to do next based on user's goal]

NEXT_MODEL: <alias> | <thinking> | <short reason>

The very last line must be NEXT_MODEL, choosing the model for the next task from this guide (alias | default thinking | use for):
${MODEL_GUIDE.map((g) => `- ${g.alias} | ${g.thinking} | ${g.use}`).join("\n")}
Pick the cheapest model that can do the next task well. Deviate from the default thinking only with a clear reason.`;

function entryToMessage(entry: SessionEntry): AgentMessage | undefined {
	if (entry.type === "message") {
		return entry.message;
	}
	if (entry.type === "compaction") {
		return {
			role: "compactionSummary",
			summary: entry.summary,
			tokensBefore: entry.tokensBefore,
			timestamp: new Date(entry.timestamp).getTime(),
		};
	}
	return undefined;
}

function getHandoffMessages(branch: SessionEntry[]): AgentMessage[] {
	let compactionIndex = -1;
	for (let i = branch.length - 1; i >= 0; i--) {
		if (branch[i].type === "compaction") {
			compactionIndex = i;
			break;
		}
	}
	if (compactionIndex < 0) {
		return branch.map(entryToMessage).filter((message) => message !== undefined);
	}

	const compaction = branch[compactionIndex];
	const firstKeptIndex =
		compaction.type === "compaction" ? branch.findIndex((entry) => entry.id === compaction.firstKeptEntryId) : -1;
	const compactedBranch = [
		compaction,
		...(firstKeptIndex >= 0 ? branch.slice(firstKeptIndex, compactionIndex) : []),
		...branch.slice(compactionIndex + 1),
	];
	return compactedBranch.map(entryToMessage).filter((message) => message !== undefined);
}

export default function (pi: ExtensionAPI) {
	// Apply the model/thinking chosen by /handoff in the previous session.
	pi.on("session_start", async (event, ctx) => {
		const store = globalThis as Record<string, unknown>;
		const pending = store[PENDING_KEY] as PendingModel | undefined;
		if (
			pending &&
			event.reason === "new" &&
			Date.now() - pending.createdAt < 60_000 &&
			(!pending.parentSession || pending.parentSession === event.previousSessionFile)
		) {
			delete store[PENDING_KEY];
			const model = ctx.modelRegistry.find(PROVIDER, pending.id);
			if (!model || !(await pi.setModel(model))) {
				if (ctx.hasUI) ctx.ui.notify(`Handoff: could not select ${pending.id}`, "warning");
			} else {
				pi.setThinkingLevel(pending.thinking);
			}
		}
		if (configError && ctx.hasUI) {
			ctx.ui.notify(configError, "warning");
			configError = undefined;
		}
		updateContextHint(ctx);
	});
	pi.on("agent_settled", (_event, ctx) => updateContextHint(ctx));
	pi.on("model_select", (_event, ctx) => updateContextHint(ctx));

	pi.registerCommand("handoff", {
		description: "Transfer context to a new focused session",
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify("handoff requires interactive mode", "error");
				return;
			}

			if (!ctx.model) {
				ctx.ui.notify("No model selected", "error");
				return;
			}

			const cheapModel = ctx.modelRegistry.find(PROVIDER, HANDOFF_MODEL_ID);
			const handoffModel =
				cheapModel && ctx.modelRegistry.hasConfiguredAuth(cheapModel) ? cheapModel : ctx.model;

			const { goal, suggestion: argsSuggestion } = splitArgs(args);
			if (!goal) {
				ctx.ui.notify("Usage: /handoff <goal for new thread> [· suggested: <model>, <thinking>]", "error");
				return;
			}

			// Gather conversation context from current branch. If the branch was compacted,
			// include the compaction summary plus entries from firstKeptEntryId onward.
			const messages = getHandoffMessages(ctx.sessionManager.getBranch());

			if (messages.length === 0) {
				ctx.ui.notify("No conversation to hand off", "error");
				return;
			}

			// Convert to LLM format and serialize
			const llmMessages = convertToLlm(messages);
			const conversationText = serializeConversation(llmMessages);
			const currentSessionFile = ctx.sessionManager.getSessionFile();

			// Generate the handoff prompt with loader UI
			const result = await ctx.ui.custom<string | null>((tui, theme, _kb, done) => {
				const loader = new BorderedLoader(tui, theme, `Generating handoff prompt (${handoffModel.id})...`);
				loader.onAbort = () => done(null);

				const doGenerate = async () => {
					const userMessage: Message = {
						role: "user",
						content: [
							{
								type: "text",
								text: `## Conversation History\n\n${conversationText}\n\n## User's Goal for New Thread\n\n${goal}`,
							},
						],
						timestamp: Date.now(),
					};

					const response = await ctx.modelRegistry.complete(
						handoffModel,
						{ systemPrompt: SYSTEM_PROMPT, messages: [userMessage] },
						{
							signal: loader.signal,
							cacheRetention: "none",
							sessionId: uuidv7(),
						},
					);

					if (response.stopReason === "aborted") {
						return null;
					}

					return response.content
						.filter((c): c is { type: "text"; text: string } => c.type === "text")
						.map((c) => c.text)
						.join("\n");
				};

				doGenerate()
					.then(done)
					.catch((err) => {
						console.error("Handoff generation failed:", err);
						done(null);
					});

				return loader;
			});

			if (result === null) {
				ctx.ui.notify("Cancelled", "info");
				return;
			}

			// Prefer the model named in the args (from the phase-boundary hint) over the generator's pick.
			const generated = splitGenerated(result);
			const suggestion = argsSuggestion ?? generated.suggestion;

			// Let user edit the generated prompt
			const editedPrompt = await ctx.ui.editor("Edit handoff prompt", generated.prompt);

			if (editedPrompt === undefined) {
				ctx.ui.notify("Cancelled", "info");
				return;
			}

			// The new extension instance applies this in its session_start handler.
			const store = globalThis as Record<string, unknown>;
			if (suggestion) {
				store[PENDING_KEY] = { ...suggestion, parentSession: currentSessionFile, createdAt: Date.now() } satisfies PendingModel;
			}
			const modelNote = suggestion
				? ` Preselected ${suggestion.id}, thinking ${suggestion.thinking}${suggestion.reason ? ` (${suggestion.reason})` : ""}. Ctrl+P to change.`
				: "";

			// Create new session with parent tracking. Use the replacement-session
			// context for post-switch UI work; the original ctx is stale after a
			// successful session replacement.
			const newSessionResult = await ctx.newSession({
				parentSession: currentSessionFile,
				withSession: async (replacementCtx) => {
					replacementCtx.ui.setEditorText(editedPrompt);
					replacementCtx.ui.notify(`Handoff ready. Submit when ready.${modelNote}`, "info");
				},
			});

			if (newSessionResult.cancelled) {
				delete store[PENDING_KEY];
				ctx.ui.notify("New session cancelled", "info");
			}
		},
	});
}
