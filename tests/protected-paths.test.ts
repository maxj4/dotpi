import assert from "node:assert/strict";
import { mkdtempSync as mkdtemp, writeFileSync, symlinkSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ext, { classifyPath, bashSecretRefs, bashSweepRefs, parseEnvKeys, isEnvFileName, grepToolSweepRef, resolveToolPath } from "../extensions/protected-paths.ts";

// Every temp dir is removed on exit, also when an assertion aborts the run.
const madeDirs: string[] = [];
const mkdtempSync = (prefix: string) => { const dir = mkdtemp(prefix); madeDirs.push(dir); return dir; };
process.on("exit", () => { for (const dir of madeDirs) rmSync(dir, { recursive: true, force: true }); });

const H = "/home/user", W = "/home/user/projects/shop";
const cases: [string, any][] = [
  [`${W}/.env.local`, "secret"], [`${W}/.env`, "secret"], [`${W}/.env.example`, undefined],
  [`${H}/.pi/agent/auth.json`, "secret"], [`${H}/.ssh/id_ed25519`, "secret"], [`${H}/.ssh/id_ed25519.pub`, undefined],
  [`${H}/.ssh/known_hosts`, undefined], [`${H}/.aws/credentials`, "secret"], [`${H}/.netrc`, "secret"],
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

// lexed tokens: quoting, escapes, braces, literal cd, globs over the agent dir (audit finding 2)
const tokenYes = [
  "cat ~/.pi/agent/aut*", "jq . ~/.pi/agent/*.json", "cd ~/.pi/agent && cat auth.json", "cd ~/.pi && cat agent/auth.json",
  "cat .e''nv", "cat \\.env", "cat {.env,}", "cat .env{,}", 'cat "$HOME"/.pi/agent/a*', "cat ~/.pi/*/auth.json",
  "cat ~/.pi/agent/{auth,x}.json", "cd ~/.pi/agent; cat < auth.json", "cd ~/.pi/agent && cat *", `cat '${H}/.pi/agent/'*`,
  'bash -c "cd ~/.pi/agent && cat auth.json"', "cd ~/.pi/agent || exit; cat auth.json",
];
const tokenNo = [
  "cat ~/.pi/agent/settings.json", "ls ~/.pi/agent", "cd ~/.pi/agent && cat settings.json", "cat auth.json",
  "jq '{a,b}' x.json", "echo {a,b}{c,d}{e,f}{g,h}{i,j}{k,l}{m,n}", "cat {src,docs}/*.md", "cd src && cat *.ts",
];
for (const c of tokenYes) assert.ok(bashSecretRefs(c, W, H).length > 0, `secret ref expected: ${c}`);
for (const c of tokenNo) assert.deepEqual(bashSecretRefs(c, W, H), [], `no secret ref expected: ${c}`);
assert.deepEqual(bashSecretRefs("cat ~/.pi/agent/auth.json", W, H), [".pi/agent/auth.json"]); // no duplicate refs
// review fixes: nested braces, empty alternatives past the old 64 cap, eval moving the shell
for (const c of ["cat {x,{.env,y}}", "cat {,}{,}{,}{,}{,}{,}{.env,}", 'eval "cd ~/.pi/agent" && cat auth.json', "eval cd ~/.pi/agent && cat auth.json"])
  assert.ok(bashSecretRefs(c, W, H).length > 0, `secret ref expected: ${c}`);
for (const c of ["{ echo a; echo b; } > out", "f() { cat x; }", "git show HEAD@{1}", "echo {", 'bash -c "cd /tmp" && cat auth.json'])
  assert.deepEqual(bashSecretRefs(c, W, H), [], `no secret ref expected: ${c}`);
// globs and braces after a quoted part are still active (`"".env*`); fully quoted ones are not
for (const c of ['cat "".env*', "cat '.e'nv*", 'cat ""{.env,x}', "cat ''.env.l*"]) assert.ok(bashSecretRefs(c, W, H).length > 0, `secret ref expected: ${c}`);
for (const c of ["find . -name '.env*'", "grep -r --exclude='.env*' x .", "echo x'{.env,y}'", 'ls "src/"*.ts'])
  assert.deepEqual(bashSecretRefs(c, W, H), [], `no secret ref expected: ${c}`);
// a reversed range is no valid JavaScript class: read as any character instead of throwing (a script passed to
// `node -e` had one by accident: `[]).test("next-server") ... x[0]` contains t-s)
for (const c of ["cat notes/[z-a]*.txt", "cat notes/[!z-a].txt", `node -e 'const a = x ?? []; if ("next-server" in b[0]) y()'`])
  assert.deepEqual(bashSecretRefs(c, W, H), [], `no secret ref expected: ${c}`);
for (const c of ["cat ~/.pi/agent/[z-a]uth.json", "cat ~/.pi/agent/[!z-a]*.json"]) assert.ok(bashSecretRefs(c, W, H).length > 0, `secret ref expected: ${c}`);
// more than 1024 brace alternatives: counted, and fast (the old expander overflowed the stack at 18 groups)
const t0 = Date.now();
assert.match(bashSecretRefs(`echo ${"{a,b}".repeat(11)}`, W, H)[0], /too many brace alternatives/);
assert.match(bashSecretRefs(`echo ${"{a,b}".repeat(40)}`, W, H)[0], /too many brace alternatives/);
assert.deepEqual(bashSecretRefs(`echo ${"{,}".repeat(40)}x`, W, H), []);
assert.ok(Date.now() - t0 < 1000, "brace expansion must stay bounded");
// tool paths resolve like pi's resolveToCwd (file:// URLs, unicode spaces)
assert.equal(resolveToolPath(`file://${H}/.pi/agent/auth.json`, W, H), `${H}/.pi/agent/auth.json`);
assert.equal(resolveToolPath("my\u00A0dir", W, H), `${W}/my dir`);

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
assert.equal((await call(ev("write", { path: ".env.local" }), headless)).block, true);
assert.equal((await call(ev("bash", { command: "cat .env.local" }), headless)).block, true);
answers = ["No, block it"]; assert.equal((await call(ev("write", { path: ".env.local" }), tui)).block, true);
answers = [undefined as any]; assert.equal((await call(ev("edit", { path: ".env.local" }), tui)).block, true); // Esc
answers = ["Yes, allow"]; assert.equal(await call(ev("edit", { path: ".env.local" }), tui), undefined);
answers = ["Yes, run it"]; assert.equal(await call(ev("bash", { command: "cat .env.local" }), tui), undefined);
assert.equal(await call(ev("bash", { command: "npm run lint" }), tui), undefined);
// the dialog and block hint name the secret a glob can reach, and the hint fits the file type
assert.deepEqual(bashSecretRefs("jq . ~/.pi/agent/*.json", W, H), ["~/.pi/agent/*.json (can match pi's auth.json)"]);
answers = ["No, block it"];
const authBlock = await call(ev("bash", { command: "rg -l x ~/.pi/agent/*.json" }), tui);
assert.match(asked.at(-1)!, /can match pi's auth\.json/);
assert.match(authBlock.reason, /rg -g '!auth\.json'/);
assert.doesNotMatch(authBlock.reason, /env_keys/);
assert.match((await call(ev("bash", { command: "cat .env.local" }), headless)).reason, /env_keys/);
assert.ok(tool.promptGuidelines.some((g: string) => g.includes("auth.json")));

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
for (const dir of ["src/app", "apps/web/src", "docs", "node_modules/pkg"]) mkdirSync(join(P, dir), { recursive: true });
for (const f of [".env.local", "apps/web/.env", "src/app/page.tsx", "docs/notes.md", "node_modules/pkg/.env"]) writeFileSync(join(P, f), "X=1\n");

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
assert.equal(await h2.tool_call(ev("bash", { command: "sed -i s/a/b/ src/app/page.tsx" }), headless2), undefined);
assert.equal((await h2.tool_call(ev("bash", { command: "grep -rn x ." }), headless2)).block, true);
assert.equal(await h2.tool_call(ev("bash", { command: "grep -rn x src" }), headless2), undefined);
answers2 = ["No, block it"]; assert.equal((await h2.tool_call(ev("bash", { command: "grep -rn x ." }), tui2)).block, true);
assert.ok(asked2.at(-1)?.includes(".env.local") && !asked2.at(-1)?.includes("X=1"));
answers2 = ["Yes, run it"]; assert.equal(await h2.tool_call(ev("bash", { command: "grep -rn x ." }), tui2), undefined);

// --- grep tool over a directory (pi runs rg --hidden) ---
const grepYes: any[] = [
  { pattern: "x" }, { pattern: "x", path: "." }, { pattern: "x", path: "" }, { pattern: "x", path: P }, { pattern: "x", path: "apps" },
  { pattern: "x", glob: ".env*" }, { pattern: "x", glob: "*" }, { pattern: "x", glob: "apps/**/.env" }, { pattern: "x", glob: "*.{ts,env}" },
  { pattern: "x", glob: "!*.tsx" }, { pattern: "x", glob: "!src/.env*" }, { pattern: "x", glob: "{bad" },
];
const grepNo: any[] = [
  { pattern: "x", path: "src" }, { pattern: "x", path: "apps/web/src" }, { pattern: "x", path: "src/app/page.tsx" }, { pattern: "x", path: "missing" },
  { pattern: "x", glob: "*.tsx" }, { pattern: "x", glob: "src/**/*.{ts,tsx}" }, { pattern: "x", glob: "!.env*" }, { pattern: "x", glob: "!**/.env*" },
  { pattern: "x", glob: "apps" }, { pattern: "x", glob: ".env.production" }, { pattern: "x", path: "node_modules/pkg", glob: "*.md" },
];
for (const i of grepYes) assert.ok(grepToolSweepRef(i, P), `grep sweep expected: ${JSON.stringify(i)}`);
for (const i of grepNo) assert.equal(grepToolSweepRef(i, P), null, `no grep sweep expected: ${JSON.stringify(i)}`);
assert.equal(grepToolSweepRef({ glob: ".env.local" }, P), "grep over . with glob .env.local (contains .env.local)");
// review fixes: rg escapes and nested braces, file:// paths, huge brace globs, deep trees
for (const i of [{ glob: "\\.env*" }, { glob: "{x,{.env,y}}" }, { glob: "{a,b}".repeat(40) }, { path: `file://${P}` }, { path: `file://${P}/apps` }])
  assert.ok(grepToolSweepRef(i, P), `grep sweep expected: ${JSON.stringify(i)}`);
const D = mkdtempSync(join(tmpdir(), "pp-deep-")); mkdirSync(join(D, "a/b/c/d/e/f/g/h/i/j/k"), { recursive: true });
assert.equal(grepToolSweepRef({}, D), null); // depth > 8 used to report "(too large to check)"
writeFileSync(join(D, "a/b/c/d/e/f/g/h/i/j/k/.env"), "X=1\n");
assert.match(grepToolSweepRef({}, D) ?? "", /a\/b\/c\/d\/e\/f\/g\/h\/i\/j\/k\/\.env/);
rmSync(D, { recursive: true, force: true });
// pi's auth.json under the search root (also through a symlinked root)
const T = mkdtempSync(join(tmpdir(), "pp-home-")); mkdirSync(join(T, ".pi/agent/extensions"), { recursive: true });
writeFileSync(join(T, ".pi/agent/auth.json"), "{}\n"); symlinkSync(join(T, ".pi/agent"), join(T, "agent-link"));
for (const path of ["~/.pi/agent", "~/.pi", "~", join(T, "agent-link")]) assert.match(grepToolSweepRef({ path }, "/", T) ?? "", /auth\.json/, path);
assert.equal(grepToolSweepRef({ path: "~/.pi/agent", glob: "*.ts" }, "/", T), null);
assert.equal(grepToolSweepRef({ path: "~/.pi/agent", glob: "!auth.json" }, "/", T), null);
assert.equal(grepToolSweepRef({ path: "~/.pi/agent/extensions" }, "/", T), null);
// bash recursive searches reaching auth.json (rg reads it without --hidden when the root is at/below ~/.pi)
const authSweepYes = ["grep -r key ~/.pi/agent", "grep -rn key ~/.pi", "rg key ~/.pi/agent", "rg key ~/.pi", "rg --hidden key ~", "cd ~/.pi && grep -R key agent",
  "rg -g '*.json' key ~/.pi/agent", "rg -t json key ~/.pi/agent", "grep -r --exclude='.env*' key ~/.pi/agent", `rg key ${join(T, "agent-link")}`];
const authSweepNo = ["rg key ~", "rg key ~/.pi/agent/extensions", "grep -rl key ~/.pi/agent", "rg -g '*.ts' key ~/.pi/agent", "rg -g '!auth.json' key ~/.pi",
  "rg -t ts key ~/.pi/agent", "grep -r --include='*.ts' key ~/.pi/agent", "grep -r --exclude=auth.json key ~/.pi/agent", "grep key ~/.pi/agent/settings.json"];
for (const c of authSweepYes) assert.ok(bashSweepRefs(c, "/", T).some((r) => r.includes("auth.json")), `auth sweep expected: ${c}`);
for (const c of authSweepNo) assert.deepEqual(bashSweepRefs(c, "/", T), [], `no auth sweep expected: ${c}`);
// $HOME in a search root expands like in bashSecretRefs
for (const c of ["grep -r key $HOME/.pi/agent", "grep -r key ${HOME}/.pi", 'grep -r key "$HOME/.pi/agent"', "rg key $HOME/.pi/agent", "rg --hidden key $HOME"])
  assert.ok(bashSweepRefs(c, "/", T).some((r) => r.includes("auth.json")), `$HOME search root: ${c}`);
for (const c of ["grep -r key $HOME/.pi/agent/extensions", "rg key $HOME", "grep -rl key $HOME/.pi/agent"]) assert.deepEqual(bashSweepRefs(c, "/", T), [], `no $HOME sweep expected: ${c}`);
// recursion through symlinked dirs: grep -R, grep --dereference-recursive and rg -L/--follow read through them
const F = mkdtempSync(join(tmpdir(), "pp-follow-")); mkdirSync(join(F, "ext")); mkdirSync(join(F, "proj/sub"), { recursive: true }); mkdirSync(join(F, "clean/x"), { recursive: true });
writeFileSync(join(F, "ext/.env.local"), "X=1\n"); writeFileSync(join(F, "ext/real.txt"), "x\n"); writeFileSync(join(F, "clean/x/a.ts"), "x\n");
symlinkSync(join(F, "ext"), join(F, "proj/link")); symlinkSync(join(T, ".pi/agent"), join(F, "proj/sub/agent"));
mkdirSync(join(F, "loop")); symlinkSync(join(F, "loop"), join(F, "loop/self")); symlinkSync(join(F, "clean/x"), join(F, "loop/cl"));
mkdirSync(join(F, "fl")); symlinkSync(join(F, "ext/.env.local"), join(F, "fl/notes.txt")); symlinkSync(join(T, ".pi/agent/auth.json"), join(F, "fl/keys.txt"));
const followYes = ["grep -R x .", "grep --dereference-recursive x .", "rg -L --hidden x .", "rg --follow --hidden x ."];
for (const c of followYes) assert.ok(bashSweepRefs(c, join(F, "proj"), T).some((r) => r.includes(".env.local")), `follow env: ${c}`);
for (const c of ["grep -R x sub", "grep -R x sub/agent", "rg -L x sub", "rg --follow x ."]) assert.ok(bashSweepRefs(c, join(F, "proj"), T).some((r) => r.includes("auth.json")), `follow auth: ${c}`);
for (const c of ["grep -R x .", "rg -L --hidden x ."]) assert.ok(bashSweepRefs(c, join(F, "fl"), T).some((r) => r.includes("notes.txt")), `symlinked file: ${c}`);
assert.ok(bashSweepRefs("grep -R x .", join(F, "fl"), T).some((r) => r.includes("keys.txt")), "symlinked auth.json file");
for (const c of ["grep -r x .", "rg --hidden x .", "rg x .", "grep -R --exclude='.env*' x link", "rg -L --no-follow --hidden x .", "rg -L -g '!.env*' --hidden x link", "grep -Rl x ."])
  assert.deepEqual(bashSweepRefs(c, join(F, "proj"), T).filter((r) => r.includes(".env.local")), [], `no follow env expected: ${c}`);
assert.deepEqual(bashSweepRefs("grep -r x .", join(F, "proj/sub"), T), [], "grep -r does not follow");
for (const c of ["grep -R x .", "rg -L --hidden x .", "grep -R x loop"]) assert.deepEqual(bashSweepRefs(c, join(F, "loop"), T), [], `symlink loop, clean: ${c}`);
rmSync(F, { recursive: true, force: true });
// POSIX bracket classes: bash expands them; rg support varies by version, so rg/grep-tool globs with them never narrow
for (const c of ["cat ~/.pi/agent/{a..c}uth.json", "cat ~/.pi/agent/auth.{i..k}son", "cat ~/.pi/agent/auth.{j..j..0}son"])
  assert.ok(bashSecretRefs(c, "/", T).length > 0, `bash sequence reaching auth.json: ${c}`);
assert.deepEqual(bashSweepRefs("rg -g '!{a..c}uth.json' key ~/.pi/agent", "/", T).filter((r) => r.includes("auth.json")).length, 1, "rg reads sequences literally: no exclusion");
for (const c of ["cat ~/.pi/agent/[[:alpha:]]uth.json", "cat ~/.pi/agent/[[:lower:]]ut[!0-9]?json", "cat ~/.pi/agent/[]a]uth.json"])
  assert.ok(bashSecretRefs(c, "/", T).length > 0, `POSIX/bracket glob reaching auth.json: ${c}`);
assert.deepEqual(bashSecretRefs("cat ~/.pi/agent/[[:digit:]]uth.json", "/", T), [], "[[:digit:]] cannot match auth.json");
// negated classes starting/ending with `-` or `+` must compile (was: "Range out of order" from `[^/-+]`)
for (const c of ["cat ~/.pi/agent/[!-+]uth.json", "cat ~/.pi/agent/[^-+]uth.json", "cat ~/.pi/agent/[!x-]uth.json", "cat ~/.pi/agent/[^+-]uth.json", "grep '^[-+][^-+]' ~/.pi/agent/auth.json"])
  assert.ok(bashSecretRefs(c, "/", T).length > 0, `negated -/+ class compiles and matches a: ${c}`);
for (const c of ["cat ~/.pi/agent/[!-+a]uth.json", "cat ~/.pi/agent/[!a-]uth.json", "cat ~/.pi/agent/[^+-a]uth.json"])
  assert.deepEqual(bashSecretRefs(c, "/", T), [], `negated class with -/+ still rejects a: ${c}`);
// symlinks count as their target (bash reads through them)
for (const c of ["cd ~/agent-link && cat auth.json", "cat ~/agent-link/auth.json", "cat ~/agent-link/aut*", "cd ~/agent-link && cat aut?.json", "cd ~/agent-link && cat '[a]uth.json'"])
  assert.ok(bashSecretRefs(c, "/", T).length > 0, `symlinked auth.json: ${c}`);
assert.deepEqual(bashSecretRefs("cat ~/agent-link/settings.json", "/", T), [], "other file through the link");
symlinkSync(join(P, ".env.local"), join(P, "envlink"));
assert.ok(bashSecretRefs("cat envlink", P).length > 0, "link to .env.local");
assert.deepEqual(bashSecretRefs("cat docs/notes.md", P), [], "plain file");
rmSync(join(P, "envlink"));
// search roots are expanded like bash does (braces incl. sequences, globs without dotfiles)
for (const c of ["grep -r key ~/.pi/agen?", "grep -r key ~/.pi/{agent,agent}", "rg key ~/.pi/agen?", "rg key ~/.pi/{a..a}gent", "grep -r key ~/.p[i]/*", "rg key ~/.pi/ag*/"])
  assert.ok(bashSweepRefs(c, "/", T).some((r) => r.includes("auth.json")), `auth sweep via expanded root: ${c}`);
for (const c of ["rg key ~/.pi/agent/ext*", "grep -r key ~/[!.a]*", "rg key ~/.pi/nomatch*"])
  assert.deepEqual(bashSweepRefs(c, "/", T), [], `no auth sweep via expanded root: ${c}`);
// a hidden default auth.json must not mask a visible relocated one (rg without --hidden reads the latter)
mkdirSync(join(T, "visible-agent")); writeFileSync(join(T, "visible-agent/auth.json"), "{}\n");
process.env.PI_CODING_AGENT_DIR = join(T, "visible-agent");
assert.ok(bashSweepRefs("rg key ~", "/", T).some((r) => r.includes(join("visible-agent", "auth.json"))), "relocated visible auth.json found past hidden default");
delete process.env.PI_CODING_AGENT_DIR;
rmSync(join(T, "visible-agent"), { recursive: true });
// a positive rg glob whitelists hidden entries even without --hidden
assert.ok(bashSweepRefs("rg -g '*' key ~", "/", T).some((r) => r.includes("auth.json")), "rg -g '*' over ~ reaches auth.json");
assert.ok(bashSweepRefs("rg -g '.env*' x", P).length > 0, "rg -g '.env*' reads .env without --hidden");
assert.ok(bashSweepRefs("rg -g '*' x", P).length > 0, "rg -g '*' reads .env without --hidden");
assert.deepEqual(bashSweepRefs("rg -g '*.ts' x", P), [], "rg -g '*.ts' does not reach .env");
assert.deepEqual(bashSweepRefs("rg -g '!.env*' x", P), [], "negated glob only");
assert.ok(bashSecretRefs("cat .e[[:alpha:]]v.local", P).length > 0, "bash POSIX class glob reaching .env.local");
{
  const r = bashSweepRefs("grep -r x *", P);
  assert.ok(r.length > 0 && !r[0].includes(".env.local"), "`*` root expands to apps/node_modules (bash skips the dotfile .env.local)");
}
assert.ok(bashSweepRefs("grep -r x {src,apps}", P).length > 0, "brace roots");
assert.deepEqual(bashSweepRefs("grep -r x src/* docs", P), [], "glob root without .env");
assert.deepEqual(bashSweepRefs("grep -r x {src,docs}", P), [], "brace roots without .env");
assert.ok(bashSweepRefs("grep -r x x{1..2000}", P).some((r) => r.includes("too many")), "too many roots count (brace words)");
// the path cap spans all roots (bash makes x{1..300} 300 roots); repeated paths are walked once
assert.ok(bashSweepRefs("grep -r x x{1..300}", P).some((r) => r.includes("too many")), "too many paths across roots");
assert.deepEqual(bashSweepRefs("grep -r x {1..300}/../docs", P), [], "same root repeated counts once");
assert.deepEqual(bashSweepRefs(`grep -r x ${"docs ".repeat(300)}`, P), [], "literal root repeated counts once");
// bash sequence expressions (rg globs read them literally, so they stay off there)
for (const c of ["cat .e{n..n}v.local", "cat .env.{j..m}ocal", "cat .env.{p..l..2}ocal", "cat .env{.local,{0..2}}", "cat .env.lo{b..d}al"])
  assert.ok(bashSecretRefs(c, P).length > 0, `bash sequence reaching .env: ${c}`);
assert.ok(bashSecretRefs("cat x{1..5000}", P).some((r) => r.includes("too many")), "huge sequence counts");
for (const c of ["cat .e{a..3}v", "echo {1..3}", "cat '.e{n..n}v.local'", "cat .e{a..c}v.local"]) assert.deepEqual(bashSecretRefs(c, P), [], `no secret ref: ${c}`);
assert.ok(grepToolSweepRef({ path: P, glob: "[[:punct:]]env*" }, P) !== null, "grep tool POSIX glob over .env dir");
assert.ok(bashSweepRefs("rg --hidden -g '![[:punct:]]env*' x", P).length > 0, "negated POSIX glob does not exempt .env (rg 15 ignores it)");
// case-insensitive rg globs (--iglob, --glob-case-insensitive; last of it / --no-... wins)
for (const c of ["rg --iglob '*.JSON' key ~/.pi/agent", "rg --glob-case-insensitive -g '*.JSON' key ~/.pi/agent", "rg --iglob 'AUTH.*' key ~/.pi/agent"])
  assert.ok(bashSweepRefs(c, "/", T).some((r) => r.includes("auth.json")), `ci auth sweep expected: ${c}`);
for (const c of ["rg -g '*.JSON' key ~/.pi/agent", "rg --glob-case-insensitive --no-glob-case-insensitive -g '*.JSON' key ~/.pi/agent"])
  assert.deepEqual(bashSweepRefs(c, "/", T), [], `case-sensitive glob, no auth sweep: ${c}`);
assert.ok(bashSweepRefs("rg --hidden -g '!.ENV*' x", P).length > 0, "case-sensitive negation does not exclude .env");
assert.deepEqual(bashSweepRefs("rg --hidden --iglob '!.ENV*' x", P), [], "ci negation excludes .env");
assert.ok(bashSweepRefs("rg --iglob '.ENV*' x", P).length > 0, "ci positive glob whitelists .env");
// GNU grep --include/--exclude: last matching option wins; unmatched names searched unless the first option is --include
for (const c of ["grep -r --exclude=auth.json --include=auth.json key ~/.pi/agent", "grep -r --exclude='*.md' --include='*.ts' key ~/.pi/agent",
  "grep -r --include auth.json key ~/.pi/agent", "grep -r --exclude '*.ts' key ~/.pi/agent"])
  assert.ok(bashSweepRefs(c, "/", T).some((r) => r.includes("auth.json")), `grep filter auth sweep expected: ${c}`);
for (const c of ["grep -r --include=auth.json --exclude=auth.json key ~/.pi/agent", "grep -r --include='*.md' --exclude='*.ts' key ~/.pi/agent", "grep -r --exclude auth.json key ~/.pi/agent"])
  assert.deepEqual(bashSweepRefs(c, "/", T), [], `grep filter excludes auth.json: ${c}`);
assert.ok(bashSweepRefs("grep -r --exclude='.env*' --include='.env*' x .", P).length > 0, "last --include re-adds .env");
assert.deepEqual(bashSweepRefs("grep -r --exclude '.env*' x .", P), [], "separate-value --exclude");
// rg -t: `all`, --type-add/--type-clear and a matching positive glob re-include auth.json
for (const c of ["rg -t all key ~/.pi/agent", "rg --type-add 'creds:*.json' -t creds key ~/.pi/agent", "rg -t ts --type-add 'ts:*.json' key ~/.pi/agent",
  "rg -t ts -g '*.json' key ~/.pi/agent", "rg --type all key ~/.pi/agent"])
  assert.ok(bashSweepRefs(c, "/", T).some((r) => r.includes("auth.json")), `rg type auth sweep expected: ${c}`);
for (const c of ["rg -t ts -g '*.md' key ~/.pi/agent", "rg -t ts -g '!*.md' key ~/.pi/agent", "rg -t js key ~/.pi/agent"])
  assert.deepEqual(bashSweepRefs(c, "/", T), [], `rg type excludes auth.json: ${c}`);
// huge sequence endpoints (past 2^53 `v += step` stops advancing): give up instead of looping
for (const c of ["echo {9007199254740992..9007199254740992}", "echo {1..9007199254740993}", "echo {1..5..9007199254740992}"])
  assert.ok(bashSecretRefs(c, "/", T).some((r) => r.includes("too many")), `unsafe sequence endpoint: ${c}`);
// grep --include/--exclude: brace words expand into separate options, `\.` escapes
for (const c of ["grep -r --include=*.{json,ts} key ~/.pi/agent", "grep -r --include='auth\\.json' key ~/.pi/agent", "grep -r --exclude='other\\.json' key ~/.pi/agent"])
  assert.ok(bashSweepRefs(c, "/", T).some((r) => r.includes("auth.json")), `grep include syntax: ${c}`);
assert.deepEqual(bashSweepRefs("grep -r --exclude='auth\\.json' key ~/.pi/agent", "/", T), [], "escaped --exclude excludes auth.json");
// brace words expand before grep parses them; a quoted root is that literal directory
{
  const E = mkdtempSync(join(tmpdir(), "pp-empty-"));
  assert.ok(bashSweepRefs("grep -r {key,~/.pi/agent}", E, T).some((r) => r.includes("auth.json")), "brace word spans pattern and root");
  assert.ok(bashSweepRefs("grep -r x {a,b}{1..2000}", E, T).some((r) => r.includes("too many")), "too many brace words");
  rmSync(E, { recursive: true });
  mkdirSync(join(P, "cfg{a,b}")); writeFileSync(join(P, "cfg{a,b}/.env.local"), "X=1\n");
  assert.ok(bashSweepRefs("grep -r x 'cfg{a,b}'", P).some((r) => r.includes(".env.local")), "quoted root is literal");
  assert.deepEqual(bashSweepRefs("grep -r x cfg{a,b}", P), [], "unquoted brace root expands (no such dirs)");
  // escaped or partly quoted brace syntax keeps the word literal, as in bash
  for (const c of ["grep -r x cfg\\{a,b\\}", "grep -r x cfg{a,'b}'", "grep -r x cfg{a','b}"])
    assert.ok(bashSweepRefs(c, P).some((r) => r.includes(".env.local")), `literal brace root: ${c}`);
  // bash keeps `{x}` literal, keeps duplicate words and drops empty ones
  for (const c of ["grep -r --exclude={auth.json} key ~/.pi/agent", "grep -r --include {,auth.json} key ~/.pi/agent"])
    assert.ok(bashSweepRefs(c, "/", T).some((r) => r.includes("auth.json")), `bash brace word: ${c}`);
  assert.ok(bashSweepRefs("grep -r {.,.} docs", P).some((r) => r.includes(".env.local")), "duplicate brace word stays a root");
  assert.deepEqual(bashSweepRefs("grep -r --exclude={auth.json,x} key ~/.pi/agent", "/", T), [], "brace group still expands into options");
}
// rg globs: a negated glob drops only the files it matches; the last matching glob decides
{
  const Q = mkdtempSync(join(tmpdir(), "pp-rg-"));
  for (const f of [".env.local", ".env.production"]) writeFileSync(join(Q, f), "X=1\n");
  for (const c of ["rg --hidden --iglob '!.ENV.local' x .", "rg --hidden -g '!.env.local' -g '.env.local' x ."])
    assert.ok(bashSweepRefs(c, Q).length > 0, `rg glob leaves an .env file: ${c}`);
  for (const c of ["rg --hidden -g '!.env*' x .", "rg --hidden -g '!.env.local' -g '!.env.production' x .", "rg --hidden -g '.env.local' -g '!.env*' x .", "rg --hidden -g '*.ts' x ."])
    assert.deepEqual(bashSweepRefs(c, Q), [], `rg glob excludes every .env file: ${c}`);
  rmSync(Q, { recursive: true });
}
// auth.json as a symlink: filters apply to the name grep/rg meet, i.e. the link target's
{
  const L = mkdtempSync(join(tmpdir(), "pp-link-")); mkdirSync(join(L, ".pi/agent"), { recursive: true }); mkdirSync(join(L, "keys"));
  writeFileSync(join(L, "keys/token.json"), "{}\n"); symlinkSync(join(L, "keys/token.json"), join(L, ".pi/agent/auth.json"));
  const keys = join(L, "keys");
  for (const c of [`grep -r --exclude=auth.json key ${keys}`, `rg -g '!auth.json' key ${keys}`])
    assert.ok(bashSweepRefs(c, "/", L).some((r) => r.includes("token.json")), `alias name is filtered, not the target: ${c}`);
  assert.ok(grepToolSweepRef({ path: keys, glob: "!auth.json" }, "/", L), "grep tool: !auth.json leaves token.json");
  for (const c of [`grep -r --exclude=token.json key ${keys}`, `rg -g '!token.json' key ${keys}`])
    assert.deepEqual(bashSweepRefs(c, "/", L), [], `target excluded: ${c}`);
  assert.equal(grepToolSweepRef({ path: keys, glob: "!token.json" }, "/", L), null, "grep tool: !token.json");
  rmSync(L, { recursive: true });
}
// agent dir whose name starts with two dots is not a parent path
{
  const D2 = mkdtempSync(join(tmpdir(), "pp-dots-")); mkdirSync(join(D2, "..agent"));
  writeFileSync(join(D2, "..agent/auth.json"), "{}\n");
  process.env.PI_CODING_AGENT_DIR = join(D2, "..agent");
  assert.ok(bashSweepRefs(`grep -r key ${D2}`, "/", D2).some((r) => r.includes("..agent/auth.json")), "bash grep over dir holding ..agent");
  assert.ok(grepToolSweepRef({ path: D2 }, "/", D2), "grep tool over dir holding ..agent");
  delete process.env.PI_CODING_AGENT_DIR;
  rmSync(D2, { recursive: true });
}
rmSync(T, { recursive: true, force: true });

asked2.length = 0;
assert.match((await h2.tool_call(ev("grep", { pattern: "x", path: "." }), headless2)).reason, /\.env\.local/);
assert.equal((await h2.tool_call(ev("grep", { pattern: "x" }), headless2)).block, true);
assert.equal((await h2.tool_call(ev("grep", { pattern: "x", glob: ".env*" }), headless2)).block, true);
assert.ok(!(await h2.tool_call(ev("grep", { pattern: "x" }), headless2)).reason.includes("X=1"));
assert.equal(await h2.tool_call(ev("grep", { pattern: "x", path: "src" }), headless2), undefined);
assert.equal(await h2.tool_call(ev("grep", { pattern: "x", glob: "!.env*" }), headless2), undefined);
assert.equal(asked2.length, 0);
answers2 = ["No, block it"]; assert.equal((await h2.tool_call(ev("grep", { pattern: "x" }), tui2)).block, true);
answers2 = [undefined]; assert.equal((await h2.tool_call(ev("grep", { pattern: "x" }), tui2)).block, true); // Esc
answers2 = ["Yes, run it"]; assert.equal(await h2.tool_call(ev("grep", { pattern: "x", path: "." }), tui2), undefined);
assert.equal(asked2.length, 3); assert.ok(asked2.every((t) => t.includes(".env.local") && !t.includes("X=1")));
// single-file cases unchanged: secret file always blocked without asking, plain file allowed
assert.equal((await h2.tool_call(ev("grep", { pattern: "x", path: ".env.local" }), tui2)).block, true);
assert.equal((await h2.tool_call(ev("grep", { pattern: "x", path: "apps/web/.env", glob: "*.ts" }), tui2)).block, true);
assert.equal(await h2.tool_call(ev("grep", { pattern: "x", path: "src/app/page.tsx" }), tui2), undefined);
assert.equal(asked2.length, 3);
// root without any .env* file: allowed with and without a path
const C = mkdtempSync(join(tmpdir(), "pp-clean-")); mkdirSync(join(C, "src")); writeFileSync(join(C, "src/a.ts"), "x\n"); writeFileSync(join(C, ".env.example"), "X=\n");
assert.equal(await h2.tool_call(ev("grep", { pattern: "x" }), { hasUI: false, cwd: C, ui: ui2 }), undefined);
assert.equal(await h2.tool_call(ev("grep", { pattern: "x", path: C, glob: ".env*" }), headless2), undefined);
rmSync(C, { recursive: true, force: true });
rmSync(P, { recursive: true, force: true });

console.log("protected-paths: all assertions passed");
