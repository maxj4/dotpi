import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "cc-"));
process.env.PI_CODING_AGENT_DIR = dir;
const { default: activate, missingLimitWarning } = await import("../extensions/compaction-check.ts");

const model = (id: string, contextWindow = 1_000_000) => ({ provider: "anthropic", id, contextWindow });
const DEFAULT_RESERVE = 16_384;

// --- when to warn ---
const warning = missingLimitWarning(model("new-model"), { enabled: true, reserveTokens: DEFAULT_RESERVE });
assert.match(warning ?? "", /anthropic\/new-model: .* about 984k tokens/);
assert.match(warning ?? "", /"reserveTokens": 600000 starts at 400k/);
assert.equal(missingLimitWarning(model("limited"), { enabled: true, reserveTokens: 600_000 }), undefined);
assert.equal(missingLimitWarning(model("small", 200_000), { enabled: true, reserveTokens: DEFAULT_RESERVE }), undefined);
assert.equal(missingLimitWarning(model("switched-off"), { enabled: false, reserveTokens: DEFAULT_RESERVE }), undefined);

// --- handlers read the real settings file ---
writeFileSync(
  join(dir, "settings.json"),
  JSON.stringify({ compaction: { modelOverrides: { "anthropic/known": { reserveTokens: 600_000 } } } }),
);
const handlers: any = {};
activate({ on: (e: string, h: any) => (handlers[e] = h) } as any);
const notes: string[] = [];
const ctx = (current: any, hasUI = true): any => ({ hasUI, cwd: dir, model: current, isProjectTrusted: () => true, ui: { notify: (m: string) => notes.push(m) } });

await handlers.session_start({}, ctx(model("unseen"), false)); // print mode, subagents: nobody to tell
await handlers.session_start({}, ctx(undefined));
await handlers.session_start({}, ctx(model("known")));
assert.equal(notes.length, 0);
await handlers.model_select({ model: model("known-2") }, ctx(model("known")));
await handlers.model_select({ model: model("known-2") }, ctx(model("known"))); // cycling past it again
assert.equal(notes.length, 1);
assert.match(notes[0], /anthropic\/known-2/);

rmSync(dir, { recursive: true });
console.log("compaction-check: all tests passed");
