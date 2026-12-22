import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import {
  dropSections,
  formatTable,
  HEADLESS_DROPPED_SECTIONS,
  HEADLESS_EXCLUDED_EXTENSIONS,
  measureRequest,
  normalizePaths,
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

console.log("bench helpers: all tests passed");
