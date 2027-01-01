import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "bw-"));
process.env.PI_CODING_AGENT_DIR = dir;
writeFileSync(join(dir, "settings.json"), JSON.stringify({ shellCommandPrefix: "PREFIX=from-settings" }));
const { default: activate, declaredWaitSec, orderedBash } = await import("../extensions/bash-watchdog.ts");

// --- default timeout ---
assert.equal(declaredWaitSec("sleep 45; tail log"), 45);
assert.equal(declaredWaitSec("timeout 280 npm install"), 280);

const start = async (active: string[], source: string) => {
  const handlers: any = {};
  const registered: any[] = [];
  activate({
    on: (e: string, h: any) => (handlers[e] = h),
    getAllTools: () => [{ name: "bash", sourceInfo: { source } }],
    getActiveTools: () => active,
    registerTool: (t: any) => registered.push(t),
  } as any);
  await handlers.session_start({ type: "session_start" }, ctx);
  return { handlers, registered };
};
const ctx: any = { cwd: dir, isProjectTrusted: () => true };

// --- in order ---
const normal = await start(["read", "bash"], "builtin");
assert.equal(normal.registered.length, 1);
assert.equal(normal.registered[0].name, "bash");
assert.equal(normal.registered[0].executionMode, "sequential");
// an agent without bash must not get it back, and another extension's bash (sandbox, ssh) stays in charge
assert.equal((await start(["read", "grep"], "builtin")).registered.length, 0);
assert.equal((await start(["read", "bash"], "npm:some-sandbox")).registered.length, 0);

// still pi's own tool: prompt texts, schema and the shell settings from settings.json
const bash = orderedBash(ctx);
assert.ok(bash.promptSnippet && bash.description.startsWith("Execute a bash command") && bash.parameters);
const session = { getSessionId: () => "session-1", getSessionFile: () => join(dir, "session.jsonl") };
const result: any = await bash.execute("id", { command: 'echo "$PREFIX $PI_SESSION_ID"' } as any, undefined, undefined, { ...ctx, sessionManager: session });
assert.equal(result.content[0].text.trim(), "from-settings session-1");

// --- the timeout still applies ---
const event: any = { toolName: "bash", input: { command: "sleep 5" } };
await normal.handlers.tool_call(event);
assert.equal(event.input.timeout, 35);

rmSync(dir, { recursive: true });
console.log("bash-watchdog: all tests passed");
