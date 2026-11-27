import assert from "node:assert/strict";

process.env.PI_HANDOFF_CONFIG = "/nonexistent/handoff.json";
const { parseConfig, DEFAULT_CONFIG } = await import("../extensions/handoff.ts");

// Empty object keeps every default.
assert.deepEqual(parseConfig({}), DEFAULT_CONFIG);

// Partial override keeps the rest.
const partial = parseConfig({ provider: "openrouter", hintTokens: 50_000 });
assert.equal(partial.provider, "openrouter");
assert.equal(partial.hintTokens, 50_000);
assert.equal(partial.warnTokens, DEFAULT_CONFIG.warnTokens);
assert.deepEqual(partial.models, DEFAULT_CONFIG.models);

// models replaces the whole guide.
const custom = parseConfig({ models: [{ alias: "fast", id: "x-fast", thinking: "low", use: "chores" }] });
assert.deepEqual(custom.models, [{ alias: "fast", id: "x-fast", thinking: "low", use: "chores" }]);

// Invalid values throw (the extension then falls back to defaults).
for (const bad of [null, [], { provider: "" }, { hintTokens: -1 }, { models: [] }, { models: [{ alias: "a", id: "b", thinking: "max", use: "c" }] }]) {
  assert.throws(() => parseConfig(bad), JSON.stringify(bad));
}

console.log("handoff config: all tests passed");
