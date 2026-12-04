import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, symlinkSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ext, { classifyPath, bashSecretRefs, bashSweepRefs, parseEnvKeys, isEnvFileName } from "../extensions/protected-paths.ts";

const H = "/home/user", W = "/home/user/projects/shop";
const cases: [string, any][] = [
  [`${W}/.env.local`, "secret"], [`${W}/.env`, "secret"], [`${W}/.env.example`, undefined],
  [`${H}/.pi/agent/auth.json`, "secret"], [`${H}/.ssh/id_ed25519`, "secret"], [`${H}/.ssh/id_ed25519.pub`, undefined],
  [`${H}/.ssh/known_hosts`, undefined], [`${H}/.aws/credentials`, "secret"], [`${H}/.netrc`, "secret"],
  // legal pages are not protected (removed); make sure nothing still classifies them
  [`${W}/src/app/agb/page.tsx`, undefined], [`${W}/src/app/impressum/page.tsx`, undefined],
  [`${W}/public/privacypolicy.html`, undefined], [`${W}/src/app/page.tsx`, undefined], [`${W}/src/lib/environment.ts`, undefined],
];
for (const [p, want] of cases) assert.equal(classifyPath(p, H), want, p);

// relocated agent dir (PI_CODING_AGENT_DIR / --agent-dir): its auth.json is secret too
process.env.PI_CODING_AGENT_DIR = "/srv/pi-agent";
assert.equal(classifyPath("/srv/pi-agent/auth.json", H), "secret");
assert.equal(classifyPath(`${H}/.pi/agent/auth.json`, H), "secret");
assert.equal(bashSecretRefs("cat /srv/pi-agent/auth.json").length, 1);
delete process.env.PI_CODING_AGENT_DIR;
assert.equal(classifyPath("/srv/pi-agent/auth.json", H), undefined);

const bash: [string, number][] = [
  ["cat .env.local", 1], ["grep STRIPE ./.env", 1], ["source .env.local && npm run dev", 1],
  ["node --env-file=.env.local x.js", 1], ["cp .env.example .env.local", 1], ["cat ~/.pi/agent/auth.json", 1],
  ["cat .env.example", 0], ["rg 'process.env.FOO' src", 0], ["ls -a | grep -i '^\\.env'", 0],
  ["npm run lint", 0], ["echo $NODE_ENV", 0], ["cat src/environment.ts", 0],
  // unquoted globs expanding to .env files
  ["cat .env*", 1], ["head -n3 apps/*/.env*", 1], ["cat .*", 1], ["tail .e?v.local", 1],
  ["rg -g '!.env*' x", 0], ["ls *.ts", 0], ["cat .env.ex*", 0], ["echo '.env*'", 0],
];
for (const [c, n] of bash) assert.equal(bashSecretRefs(c).length, n, c);

assert.deepEqual(parseEnvKeys("# c\nA=1\nexport B='x y'\nC=\nD=\"\"\n\nbad line\n"), [
  { key: "A", set: true }, { key: "B", set: true }, { key: "C", set: false }, { key: "D", set: false } ]);
assert.equal(isEnvFileName(".envrc"), false);

// --- handler behaviour with a fake pi ---
const handlers: any = {}; let tool: any; const cmds: any = {};
ext({ on: (e: string, h: any) => (handlers[e] = h), registerTool: (t: any) => (tool = t), registerCommand: (n: string, o: any) => (cmds[n] = o) } as any);
const call = handlers.tool_call;
let answers: string[] = []; const asked: string[] = [];
const ui = { select: async (t: string) => { asked.push(t); return answers.shift(); }, notify: () => {} };
const tui = { hasUI: true, cwd: W, ui }, headless = { hasUI: false, cwd: W, ui };
const ev = (toolName: string, input: any) => ({ toolName, input });

assert.equal((await call(ev("read", { path: ".env.local" }), tui)).block, true);          // never asks
assert.equal((await call(ev("read", { path: "@.env.local" }), tui)).block, true);
assert.equal((await call(ev("grep", { pattern: "x", path: "~/.pi/agent/auth.json" }), tui)).block, true);
assert.equal(asked.length, 0);
assert.equal(await call(ev("read", { path: ".env.example" }), tui), undefined);
assert.equal(await call(ev("edit", { path: "src/app/page.tsx" }), tui), undefined);
assert.equal(await call(ev("grep", { pattern: "x" }), tui), undefined);
assert.equal(await call(ev("edit", { path: "src/app/agb/page.tsx" }), headless), undefined);  // legal pages not gated
assert.equal((await call(ev("write", { path: ".env.local" }), headless)).block, true);
assert.equal((await call(ev("bash", { command: "cat .env.local" }), headless)).block, true);
answers = ["No, block it"]; assert.equal((await call(ev("write", { path: ".env.local" }), tui)).block, true);
answers = [undefined as any]; assert.equal((await call(ev("edit", { path: ".env.local" }), tui)).block, true); // Esc
answers = ["Yes, allow"]; assert.equal(await call(ev("edit", { path: ".env.local" }), tui), undefined);
answers = ["Yes, run it"]; assert.equal(await call(ev("bash", { command: "cat .env.local" }), tui), undefined);
assert.equal(await call(ev("bash", { command: "npm run lint" }), tui), undefined);

// symlink to a secret file is caught
const d = mkdtempSync(join(tmpdir(), "pp-")); writeFileSync(join(d, ".env.local"), "SECRET_A=hunter2\nEMPTY=\n"); symlinkSync(join(d, ".env.local"), join(d, "notes.txt"));
assert.equal((await call(ev("read", { path: join(d, "notes.txt") }), tui)).block, true);

// env_keys never leaks values
const out = await tool.execute("id", { path: join(d, ".env.local") }, undefined, undefined, { cwd: d });
const dump = JSON.stringify(out);
assert.ok(!dump.includes("hunter2")); assert.ok(dump.includes("SECRET_A: set")); assert.ok(dump.includes("EMPTY: EMPTY"));
await assert.rejects(() => tool.execute("id", { path: join(d, "notes.txt") }, undefined, undefined, { cwd: d }));
// --- bash sweeps (fixture project, never a real .env) ---
const P = mkdtempSync(join(tmpdir(), "pp-proj-"));
for (const dir of ["src/app/agb", "src/app/impressum", "apps/web/src", "docs", "node_modules/pkg"]) mkdirSync(join(P, dir), { recursive: true });
for (const f of [".env.local", "apps/web/.env", "src/app/agb/page.tsx", "src/app/page.tsx", "docs/agb-notes.md", "node_modules/pkg/.env"]) writeFileSync(join(P, f), "X=1\n");

const sweepYes = [
  "grep -rn STRIPE .", "grep -r STRIPE", "grep -Rni key", "grep --recursive x .", "grep -r -e x apps",
  "grep -d recurse x .", "egrep -r x apps/web", "rg --hidden x", "rg -uu x", "rg -. x apps",
  'bash -c "grep -r x ."', "echo $(grep -r x .)", "cd . && grep -rn x .", "git grep --no-index x",
  "git -C . grep --untracked --no-exclude-standard x", "grep -rA3 x .",
];
const sweepNo = [
  "grep -rn x src", "grep -rl x .", "grep -rc x .", "grep -rq x .", "grep -r --exclude='.env*' x .",
  "grep x .env.example", "grep -n x src/app/page.tsx", "rg x", "rg -u x", "rg --hidden -g '!.env*' x",
  "rg --hidden --files", "git grep x", "git grep --untracked x", "grep -rn x apps/web/src", "grep -rn x node_modules/pkg/missing",
  "rg 'grep -r x .'",
];
for (const c of sweepYes) assert.ok(bashSweepRefs(c, P).length > 0, `sweep expected: ${c}`);
for (const c of sweepNo) assert.deepEqual(bashSweepRefs(c, P), [], `no sweep expected: ${c}`);
assert.ok(bashSweepRefs("grep -rn x .", P)[0].includes(".env.local") && !bashSweepRefs("grep -rn x .", P)[0].includes("X=1"));

// leading `cd <dir> &&` moves where relative paths resolve (session cwd P contains .env files)
const cdSweepNo = [
  `cd ${P}/src && grep -rn x .`, "cd src && grep -rn x .", "cd src && cd app && grep -r x .", `cd ${P}/apps/web/src && rg --hidden x`,
  "cd apps/web/src && grep -rn x . && cd .. && ls",
];
const cdSweepYes = [
  "cd apps && grep -rn x .",            // apps/web/.env
  "cd src && grep -r x ..",             // back up to P
  "cd src; grep -rn x .",               // cd may fail -> P still possible
  "cd src || true && grep -rn x .",     // not a plain && chain
  "cd $DIR && grep -rn x .",            // unknown target -> session cwd
  "cd src && (cd .. && grep -r x .)",   // subshell back to P
  'cd src && bash -c "cd .. && grep -r x ."', // nested code: every dir seen so far
  "grep -rn x . && cd src",             // grep runs before the cd
];
for (const c of cdSweepNo) assert.deepEqual(bashSweepRefs(c, P), [], `no sweep expected after cd: ${c}`);
for (const c of cdSweepYes) assert.ok(bashSweepRefs(c, P).length > 0, `sweep expected despite cd: ${c}`);

// handler: fresh instance with the fixture project as cwd
const h2: any = {};
ext({ on: (e: string, h: any) => (h2[e] = h), registerTool: () => {}, registerCommand: () => {} } as any);
const asked2: string[] = []; let answers2: any[] = [];
const ui2 = { select: async (t: string) => { asked2.push(t); return answers2.shift(); }, notify: () => {} };
const tui2 = { hasUI: true, cwd: P, ui: ui2 }, headless2 = { hasUI: false, cwd: P, ui: ui2 };
const sedAgb = "sed -i s/a/b/ src/app/agb/page.tsx";
assert.equal(await h2.tool_call(ev("bash", { command: sedAgb }), headless2), undefined); // legal pages not gated
assert.equal((await h2.tool_call(ev("bash", { command: "grep -rn x ." }), headless2)).block, true);
assert.equal(await h2.tool_call(ev("bash", { command: "grep -rn x src" }), headless2), undefined);
answers2 = ["No, block it"]; assert.equal((await h2.tool_call(ev("bash", { command: "grep -rn x ." }), tui2)).block, true);
assert.ok(asked2.at(-1)?.includes(".env.local") && !asked2.at(-1)?.includes("X=1"));
answers2 = ["Yes, run it"]; assert.equal(await h2.tool_call(ev("bash", { command: "grep -rn x ." }), tui2), undefined);
rmSync(P, { recursive: true, force: true });

console.log("protected-paths: all assertions passed");
