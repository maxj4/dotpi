import assert from "node:assert/strict";
import { trimTools } from "../extensions/trim-tool-descriptions.ts";

const long = "x".repeat(3000);
const names = ["memory_add", "memory_replace", "memory_remove", "skill_manage", "read"];
const schema = { type: "object", properties: { action: { type: "string" } } };

// Anthropic shape: three tools shortened, name and schema untouched, other tools and fields as they were.
const payload = { model: "m", tools: names.map((name) => ({ name, description: long, input_schema: schema })) };
const trimmed = trimTools(payload);
assert.equal(trimmed.model, "m");
assert.deepEqual(trimmed.tools.map((t: any) => t.name), names);
assert.deepEqual(trimmed.tools.map((t: any) => t.description === long), [true, false, false, false, true]);
for (const tool of trimmed.tools) assert.deepEqual(tool.input_schema, schema);
assert.equal(payload.tools[3].description, long); // input not mutated
assert.deepEqual(trimTools(payload), trimmed); // deterministic, or the prompt cache breaks

// OpenAI shape.
const openai = trimTools({ tools: [{ type: "function", function: { name: "skill_manage", description: long } }] });
assert.equal(openai.tools[0].type, "function");
assert.equal(openai.tools[0].function.description, trimmed.tools[3].description);

// The short skill_manage text still names every action and what create needs.
for (const word of ["create", "view", "patch", "update", "delete", "scope", "when_to_use", "procedure_steps", "verification_steps", "pitfalls", "content"]) {
  assert.match(trimmed.tools[3].description, new RegExp(`\\b${word}\\b`));
}

// Nothing to do: undefined keeps the original payload.
assert.equal(trimTools({ tools: [{ name: "read", description: long }] }), undefined);
assert.equal(trimTools({ tools: [{ name: "skill_manage", description: "already short" }] }), undefined);
assert.equal(trimTools({ messages: [] }), undefined);
assert.equal(trimTools(undefined), undefined);

console.log("trim-tool-descriptions: all tests passed");
