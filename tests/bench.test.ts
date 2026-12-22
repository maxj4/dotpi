import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import {
  dropSections,
  formatTable,
  HEADLESS_DROPPED_SECTIONS,
  HEADLESS_EXCLUDED_EXTENSIONS,
  measureRequest,
  normalizePaths,
  summarizeTrials,
  trialFromResult,
} from "../bench/lib.ts";

// dropSections: whole `## ` sections incl. `###` children, everything else untouched.
const markdown = "intro\n\n## Keep\n- a\n\n## Drop\n- b\n### Child\n- c\n\n## Also keep\n- d\n";
assert.deepEqual(dropSections(markdown, ["Drop"]), { text: "intro\n\n## Keep\n- a\n\n## Also keep\n- d\n", missing: [] });
assert.deepEqual(dropSections(markdown, ["Also keep", "Nope"]).missing, ["Nope"]);
assert.equal(dropSections(markdown, ["Child"]).text, markdown);

// The headless profile must match the real files; a renamed section would silently stay in.
const root = new URL("../", import.meta.url);
const append = readFileSync(new URL("dotfiles/APPEND_SYSTEM.md", root), "utf8");
const headless = dropSections(append, HEADLESS_DROPPED_SECTIONS);
assert.deepEqual(headless.missing, []);
assert.match(headless.text, /^## Coding work$/m);
assert.doesNotMatch(headless.text, /go-ahead|questionnaire|\/handoff/);
for (const pattern of HEADLESS_EXCLUDED_EXTENSIONS) assert.ok(existsSync(new URL(pattern.slice(1), root)), pattern);

// normalizePaths: longest path first, so nested paths keep their own replacement.
assert.equal(
  normalizePaths("/repo/x /repo/bench/.cache/y", { "/repo": "/dotpi", "/repo/bench/.cache": "/packages" }),
  "/dotpi/x /packages/y",
);

// measureRequest: deferred tools don't count, sections add up to the system prompt.
const tool = { name: "read", description: "/long/checkout/path" };
const [rules, docs] = ["<rules>\n- one\n</rules>", "<docs>\nx\n</docs>"];
const sizes = measureRequest(
  {
    system: [{ text: `Intro\n\n${rules}\n` }, { text: docs }],
    tools: [tool, { name: "later", defer_loading: true }],
    messages: [],
  },
  { "/long/checkout/path": "/p" },
);
assert.equal(sizes.toolCount, 1);
assert.equal(sizes.tools, JSON.stringify({ ...tool, description: "/p" }).length);
assert.deepEqual(sizes.bySection, { rules: rules.length, docs: docs.length, "(other)": "Intro\n\n\n".length });
assert.equal(sizes.system, `Intro\n\n${rules}\n${docs}`.length);
assert.equal(sizes.total, sizes.system + sizes.tools + sizes.messages);
assert.equal(measureRequest({ system: "abc" }).system, 3);

assert.equal(formatTable([["name", "n"], ["a", "100"]]), "name    n\na     100");

// trialFromResult / summarizeTrials
const result = (kwargs: object, reward: number | null, cost: number | null, extra: object = {}) => ({
  task_name: "org/some-task",
  config: { agent: { model_name: "anthropic/claude-x", kwargs } },
  agent_info: { name: "dotpi" },
  agent_result: { cost_usd: cost, n_input_tokens: 100, n_cache_tokens: 50, n_output_tokens: 10 },
  agent_execution: { started_at: "2026-01-01T00:00:00Z", finished_at: "2026-01-01T00:03:00Z" },
  verifier_result: reward === null ? null : { rewards: { reward, types: 1 } },
  ...extra,
});
const solved = trialFromResult(result({ profile: "headless", ref: "v0.4.0" }, 1, 0.2));
assert.deepEqual(solved, {
  setup: "pi headless@v0.4.0 (claude-x)", task: "some-task", solved: true, error: false,
  cost: 0.2, inputTokens: 100, cachedTokens: 50, outputTokens: 10, minutes: 3,
});
const timeout = trialFromResult(result({ profile: "headless", ref: "v0.4.0" }, null, 0.4, { exception_info: {} }));
assert.equal(timeout.solved, false);
assert.equal(timeout.error, true);
const other = trialFromResult({ task_name: "t", config: { agent: {} }, agent_info: { name: "opencode" }, agent_result: null });
assert.equal(other.setup, "opencode");
assert.equal(other.cost, null);

const [headlessRow, otherRow] = summarizeTrials([solved, timeout, other]);
assert.equal(headlessRow.solved, 1);
assert.equal(headlessRow.trials, 2);
assert.equal(headlessRow.errors, 1);
assert.ok(Math.abs(headlessRow.costPerSolved! - 0.6) < 1e-9); // the failed run's cost counts too
assert.equal(headlessRow.cachedShare, 0.5);
assert.equal(otherRow.costPerTrial, null); // unknown cost is not zero
assert.equal(summarizeTrials([timeout])[0].costPerSolved, null);

console.log("bench helpers: all tests passed");
