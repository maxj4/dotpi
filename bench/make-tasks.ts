// Generate the repo snapshot and reference solution for every task in bench/tasks/.
//   npm run bench:tasks -- <path to a clone of the tasks' repo> [task...]
//
// A task's source.json says which fix it is based on:
//   { "fix": "<commit>", "solution": ["src/a.ts"], "exclude": ["docs/big-assets"] }
// The snapshot is the parent of `fix` without `exclude`, as a plain tar without
// git history, so the agent can't look up the solution. The solution is the diff of
// `fix` limited to `solution`; Harbor's oracle agent applies it to validate the task.
//
// bench/tasks/ is gitignored: tasks can be based on private code, this repo is public.

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const tasksDir = fileURLToPath(new URL("tasks/", import.meta.url));
const [repoArg, ...only] = process.argv.slice(2);
if (!repoArg) {
  console.error("usage: npm run bench:tasks -- <path to a clone of the tasks' repo> [task...]");
  process.exit(1);
}
const repo = resolve(repoArg);

function git(args: string[]): Buffer {
  return execFileSync("git", ["-C", repo, ...args], { maxBuffer: 512 * 1024 * 1024 });
}

const names = readdirSync(tasksDir).filter((name) => existsSync(join(tasksDir, name, "source.json")));
for (const name of only.length ? only : names) {
  const dir = join(tasksDir, name);
  const source = JSON.parse(readFileSync(join(dir, "source.json"), "utf8")) as {
    fix: string;
    solution: string[];
    exclude?: string[];
  };
  const base = git(["rev-parse", "--verify", "--end-of-options", `${source.fix}^`]).toString().trim();
  const exclude = (source.exclude ?? []).map((path) => `:(exclude)${path}`);
  writeFileSync(join(dir, "environment", "repo.tar"), git(["archive", "--format=tar", base, "--", ".", ...exclude]));

  const patch = git(["diff", "--binary", base, source.fix, "--", ...source.solution]);
  if (patch.length === 0) throw new Error(`${name}: the fix doesn't touch ${source.solution.join(", ")}`);
  writeFileSync(join(dir, "solution", "fix.patch"), patch);
  console.log(`${name}: snapshot of ${base.slice(0, 7)}, solution from ${source.fix}`);
}
