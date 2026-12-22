import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const d = mkdtempSync(join(tmpdir(), "vg-"));
const proj = join(d, "proj"); mkdirSync(join(proj, "src"), { recursive: true });
const cfgPath = join(d, "verify-gate.json");
process.env.PI_VERIFY_GATE_CONFIG = cfgPath;
const mod = await import("../extensions/verify-gate.ts");
const { parseConfig, findProject, tailOutput, formatReport } = mod;

// --- pure helpers ---
assert.throws(() => parseConfig('{"projects":{"rel/path":{"checks":[{"name":"a","command":"b"}]}}}'));
assert.throws(() => parseConfig('{"projects":{"/p":{"checks":[]}}}'));
assert.throws(() => parseConfig('{"projects":{"/p":{"checks":[{"name":"a","command":"b","args":"x"}]}}}'));
const c = parseConfig(JSON.stringify({ projects: { "/p": { checks: [{ name: "a", command: "b" }], ignore: ["docs/", ".md"] }, "/p/sub": { checks: [{ name: "s", command: "b" }] } } }));
assert.equal(c.enabled, true); assert.equal(c.maxFixRounds, 2);
assert.equal(findProject("/p/src/a.ts", c), "/p");
assert.equal(findProject("/p/sub/a.ts", c), "/p/sub");
assert.equal(findProject("/p/docs/plan.txt", c), undefined);
assert.equal(findProject("/p/README.md", c), undefined);
assert.equal(findProject("/pp/a.ts", c), undefined);
assert.equal(findProject("/other/a.ts", c), undefined);
assert.equal(tailOutput("a\nb\nc\n", 2), "[earlier output omitted]\nb\nc");
assert.equal(tailOutput("a\nb", 5), "a\nb");
assert.ok(tailOutput("x".repeat(10000), 5, 100).length < 140);

// --- handlers with a fake pi that really executes commands ---
const handlers: any = {}; const cmds: any = {}; let execCount = 0;
const pi = {
  on: (e: string, h: any) => (handlers[e] = h),
  registerCommand: (n: string, o: any) => (cmds[n] = o),
  exec: (command: string, args: string[], o: any) => new Promise((res) => { execCount++;
    execFile(command, args, { cwd: o.cwd, timeout: o.timeout }, (err: any, stdout, stderr) => res({ stdout, stderr, code: err ? (typeof err.code === "number" ? err.code : 1) : 0, killed: !!err?.killed, truncated: false })); }),
};
mod.default(pi as any);
const notes: string[] = []; const status: any[] = [];
const ui = { notify: (m: string) => notes.push(m), setStatus: (_k: string, v: any) => status.push(v) };
const ctx: any = { mode: "tui", hasUI: true, cwd: proj, ui, signal: undefined };
const settle = (o: any = {}) => handlers.agent_before_settle({ entries: [{ type: "custom", customType: "other" }], continue: false, outcome: "completed", ...o }, o.ctx ?? ctx);
const edited = (path: string, isError = false, toolName = "edit") => handlers.tool_result({ toolName, input: { path }, isError }, ctx);
const setChecks = (script: string, extra: any = {}) => writeFileSync(cfgPath, JSON.stringify({ maxFixRounds: 2, ...extra, projects: { [proj]: { checks: [{ name: "quick", command: "bash", args: ["-c", script] }], ignore: [".md"] } } }));

// no config file -> inert
await edited("src/a.ts"); assert.equal(await settle(), undefined); assert.equal(execCount, 0);

// nothing edited / ignored file / failed edit / bash -> no run
setChecks("echo ok");
assert.equal(await settle(), undefined);
await edited("README.md"); await edited("src/a.ts", true); await edited("src/a.ts", false, "bash"); await edited("/elsewhere/a.ts");
assert.equal(await settle(), undefined); assert.equal(execCount, 0);

// pass: evidence appended, no continuation, earlier entries preserved, cwd is project root
setChecks("pwd");
await edited("src/a.ts");
let r = await settle();
assert.equal(r.entries.length, 2); assert.equal(r.entries[0].customType, "other");
assert.equal(r.continue, undefined); assert.equal(r.entries[1].type, "custom_message"); assert.equal(r.entries[1].details.outcome, "passed");
assert.match(r.entries[1].content, /passed in \d+s/); assert.equal(execCount, 1);
assert.equal(status.at(-1), undefined);                       // status cleared
assert.equal(await settle(), undefined); assert.equal(execCount, 1);  // not re-run without new edits

// other modes / non-completed outcomes -> no run, stays pending
await edited("src/a.ts");
assert.equal(await settle({ ctx: { ...ctx, mode: "print" } }), undefined);
assert.equal(await settle({ outcome: "error" }), undefined); assert.equal(execCount, 1);
r = await settle(); assert.equal(r.entries[1].details.outcome, "passed");

// "headless": true runs the gate in other modes too; anything but `true` does not
assert.equal(c.headless, false);
setChecks("pwd", { headless: "yes" }); await edited("src/a.ts");
assert.equal(await settle({ ctx: { ...ctx, mode: "json", hasUI: false } }), undefined);
setChecks("pwd", { headless: true });
r = await settle({ ctx: { ...ctx, mode: "json", hasUI: false } }); assert.equal(r.entries[1].details.outcome, "passed");

// fail: continue for maxFixRounds rounds, then give up; no endless loop
setChecks("echo 'src/a.ts(3,1): error TS1'; exit 2");
await handlers.before_agent_start({ messageType: "user" });
await edited("src/a.ts"); r = await settle();
assert.equal(r.continue, true); assert.match(r.entries[1].content, /FAILED \(exit 2\)/); assert.match(r.entries[1].content, /error TS1/);
assert.equal(await settle(), undefined);                      // model made no edits -> no re-run, settles
await edited("src/a.ts"); r = await settle(); assert.equal(r.continue, true);
await edited("src/a.ts"); r = await settle(); assert.equal(r.continue, undefined); assert.equal(r.entries[1].details.outcome, "giveup");
assert.match(r.entries[1].content, /fix limit/); assert.ok(notes.some((n) => n.includes("fix limit")));
await handlers.before_agent_start({ messageType: "custom" });  // custom-triggered run does not refill the budget
await edited("src/a.ts"); r = await settle(); assert.equal(r.entries[1].details.outcome, "giveup");
await handlers.before_agent_start({ messageType: "user" });    // new user prompt does
await edited("src/a.ts"); r = await settle(); assert.equal(r.continue, true);

// command missing -> reported as failure, not a crash
writeFileSync(cfgPath, JSON.stringify({ projects: { [proj]: { checks: [{ name: "x", command: "definitely-not-a-command-xyz" }] } } }));
await handlers.before_agent_start({ messageType: "user" });
await edited("src/a.ts"); r = await settle(); assert.equal(r.entries[1].details.results[0].passed, false);

// enabled:false, /verify off, invalid config -> inert (invalid config warns once)
setChecks("echo ok", { enabled: false }); await edited("src/a.ts"); assert.equal(await settle(), undefined);
setChecks("echo ok"); await cmds.verify.handler("off", ctx); assert.equal(await settle(), undefined);
await cmds.verify.handler("on", ctx);
writeFileSync(cfgPath, "{ not json"); const before = execCount; assert.equal(await settle(), undefined); assert.equal(execCount, before);
assert.ok(notes.some((n) => n.includes("is invalid")));

// /verify run + status
setChecks("echo manual-ok"); notes.length = 0; await edited("src/a.ts");
await cmds.verify.handler("", ctx); assert.match(notes.at(-1)!, /Checks run on request/); assert.match(notes.at(-1)!, /passed/);
await cmds.verify.handler("status", ctx); assert.match(notes.at(-1)!, /not yet verified: none/);
await cmds.verify.handler("bogus", ctx); assert.match(notes.at(-1)!, /Usage/);
rmSync(d, { recursive: true });
console.log("verify-gate: all assertions passed");
