// Create the release PR: npm run release -- <patch|minor|major|X.Y.Z> [--dry-run]
//
// From a clean, up-to-date main: bumps package.json/package-lock.json, updates
// the README install pins, turns CHANGELOG ## [Unreleased] into
// ## [X.Y.Z] - date, then (after y/N) commits "Release X.Y.Z" on
// release/vX.Y.Z, pushes that branch and opens the PR. Never pushes to main.
// Tag, npm publish and GitHub release happen in .github/workflows/release.yml
// after the PR is merged.

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { changelogSection, nextVersion, rollChangelog, updateReadmePins } from "./release-lib.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const usage = "usage: npm run release -- <patch|minor|major|X.Y.Z> [--dry-run]";

function run(cmd: string, args: string[], opts: { input?: string; inherit?: boolean } = {}): string {
  const out = execFileSync(cmd, args, {
    cwd: root,
    encoding: "utf8",
    input: opts.input,
    stdio: opts.inherit ? ["pipe", "inherit", "inherit"] : ["pipe", "pipe", "pipe"],
  });
  return (out ?? "").trim();
}

function ok(cmd: string, args: string[]): boolean {
  try {
    run(cmd, args);
    return true;
  } catch {
    return false;
  }
}

function fail(msg: string): never {
  console.error(`release: ${msg}`);
  process.exit(1);
}

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const positional = args.filter((a) => !a.startsWith("--"));
const unknown = args.filter((a) => a.startsWith("--") && a !== "--dry-run");
if (positional.length !== 1 || unknown.length) fail(usage);

// Preconditions
const branch = run("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
if (branch !== "main") fail(`must run on main (current: ${branch})`);
if (run("git", ["status", "--porcelain", "--untracked-files=no"]) !== "") fail("working tree has uncommitted changes");
run("git", ["fetch", "--quiet", "--tags", "origin", "main"]);
if (run("git", ["rev-parse", "HEAD"]) !== run("git", ["rev-parse", "origin/main"])) {
  fail("local main differs from origin/main; run: git pull --ff-only");
}
if (!ok("gh", ["auth", "status"])) fail("gh is not authenticated; run: gh auth login");

const pkg = JSON.parse(readFileSync(`${root}package.json`, "utf8")) as { version: string };
let version: string;
try {
  version = nextVersion(pkg.version, positional[0]);
} catch (e) {
  fail((e as Error).message);
}
const tag = `v${version}`;
const releaseBranch = `release/${tag}`;

if (ok("git", ["rev-parse", "-q", "--verify", `refs/tags/${tag}`])) fail(`tag ${tag} already exists locally`);
if (run("git", ["ls-remote", "--tags", "origin", `refs/tags/${tag}`]) !== "") fail(`tag ${tag} already exists on origin`);
if (ok("git", ["rev-parse", "-q", "--verify", `refs/heads/${releaseBranch}`])) fail(`branch ${releaseBranch} already exists locally`);
if (run("git", ["ls-remote", "--heads", "origin", releaseBranch]) !== "") fail(`branch ${releaseBranch} already exists on origin`);

const now = new Date();
const pad = (n: number) => String(n).padStart(2, "0");
const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`; // local date
const changelogPath = `${root}CHANGELOG.md`;
const readmePath = `${root}README.md`;
let changelog: string;
try {
  changelog = rollChangelog(readFileSync(changelogPath, "utf8"), version, date);
} catch (e) {
  fail((e as Error).message);
}
const notes = changelogSection(changelog, version) ?? "";
const readme = updateReadmePins(readFileSync(readmePath, "utf8"), pkg.version, version);
if (readme.count === 0) fail(`no README install pins for ${pkg.version} found; check README.md`);

console.log(`Release ${pkg.version} -> ${version}${dryRun ? " (dry run)" : ""}

Branch:   ${releaseBranch} (from main ${run("git", ["rev-parse", "--short", "HEAD"])})
Files:    package.json, package-lock.json, README.md (${readme.count} pins), CHANGELOG.md
Commit:   Release ${version}
PR:       Release ${version} -> main

Release notes (CHANGELOG ## [${version}] - ${date}):
${notes}
`);

if (dryRun) {
  console.log("Dry run: nothing changed.");
  process.exit(0);
}
if (!process.stdin.isTTY) fail("needs an interactive terminal for the confirmation (use --dry-run to preview)");
const rl = createInterface({ input: process.stdin, output: process.stdout });
const answer = (await rl.question("Create branch, commit, push and open the PR? [y/N] ")).trim().toLowerCase();
rl.close();
if (answer !== "y" && answer !== "yes") fail("aborted, nothing changed");

let step = "create branch";
try {
  run("git", ["switch", "--quiet", "-c", releaseBranch]);
  step = "update files";
  writeFileSync(changelogPath, changelog);
  writeFileSync(readmePath, readme.text);
  run("npm", ["version", version, "--no-git-tag-version"]);
  step = "commit";
  run("git", ["add", "package.json", "package-lock.json", "README.md", "CHANGELOG.md"]);
  run("git", ["commit", "--quiet", "-m", `Release ${version}`]);
  step = "push";
  run("git", ["push", "--quiet", "-u", "origin", releaseBranch], { inherit: true });
  step = "open PR";
  run("gh", ["pr", "create", "--base", "main", "--head", releaseBranch, "--title", `Release ${version}`, "--body-file", "-"], {
    input: `${notes}\n`,
    inherit: true,
  });
} catch (e) {
  const err = e as { stderr?: string; message: string };
  console.error(`release: failed at "${step}": ${(err.stderr || err.message).trim()}`);
  console.error(`State: on branch ${releaseBranch}. To start over: git switch main && git branch -D ${releaseBranch}`);
  process.exit(1);
}

console.log(`
Next: wait for CI, merge the PR, then start the Release workflow (Actions ->
Release -> Run workflow, branch main) and approve the "npm" deployment. It tags ${tag}, publishes to npm and creates the GitHub release.`);
