/**
 * Structural Git safety analysis used by ../git-safety.ts.
 *
 * Rules:
 *  - plain `git commit` is NOT flagged (commits are left to the user's own
 *    instructions); `git commit --amend` is flagged as history rewrite;
 *  - `git push` is flagged and carries the arguments needed to block pushes to
 *    main or master (explicit refspec, --all/--mirror, or a branch-dependent refspec while on
 *    main/master; master added 2026-11 for repos whose default branch is master);
 *  - `git branch -D` / `--delete --force` and worktree `git restore` are flagged;
 *  - `git reset --hard` / `git clean -f` stay with the guard's git-discard rule;
 *  - `gh pr merge` is flagged (it lands commits on the PR's base branch, usually main).
 *
 * Detection walks lexed shell segments, so `git -C dir checkout x`, chains,
 * `bash -c "..."`, `eval`, heredocs to shells and `$(...)` are all seen, while
 * quoted text such as `rg 'git commit'` never triggers.
 */

import { basename, resolve } from "node:path";
import { effectiveArgv } from "./analysis.ts";
import { lex, segmentSource, type Token } from "./lexer.ts";

export type GitSafetyKind = "commit" | "branch" | "history" | "discard" | "push" | "pr-merge";

export interface GitPushInfo {
  /** Refspec arguments after the remote (empty = push current branch). */
  refspecs: string[];
  /** Refspec explicitly targets main or master (e.g. `main`, `HEAD:master`, `+refs/heads/main`). */
  explicitMain: boolean;
  /** `--all` or `--mirror`, which include main. */
  pushAll: boolean;
  /** A refspec pushes the checked-out branch by name: `HEAD`, `@` (optionally `+`), no destination. */
  currentBranch: boolean;
  /** A refspec contains a shell expansion (`$BRANCH`, `$(git branch --show-current)`), so its target is unknown. */
  unresolved: boolean;
  /** Directory given via `git -C`, resolved against the base cwd by the caller. */
  dir?: string;
}

export interface GitSafetyFinding {
  kind: GitSafetyKind;
  label: string;
  detail: string;
  push?: GitPushInfo;
  /** `git switch -c` / `git checkout -b`: creates a new branch from HEAD (worktree changes are carried over). */
  createsBranch?: boolean;
  /** Source text of the git/gh invocation (innermost payload for `sh -c`, `eval`, `$(...)`, heredocs). */
  source?: string;
}

interface GitInvocation {
  subcommand: string;
  args: string[];
  /** Values of argument tokens that contained `$VAR` / `$(...)` expansion. */
  expanded: Set<string>;
  dir?: string;
}

interface ParsedOptions {
  options: Set<string>;
  positionals: string[];
  hadSeparator: boolean;
}

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash", "busybox"]);
const GLOBAL_VALUE_OPTIONS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
]);

const SUBCOMMAND_VALUE_OPTIONS = {
  commit: new Set([
    "-m", "--message", "-F", "--file", "-C", "--reuse-message", "-c", "--reedit-message",
    "--fixup", "--squash", "--author", "--date", "--cleanup", "--trailer", "--pathspec-from-file",
  ]),
  merge: new Set(["-m", "--message", "-s", "--strategy", "-X", "--strategy-option"]),
  "cherry-pick": new Set(["-m", "--mainline", "-s", "--strategy", "-X", "--strategy-option"]),
  revert: new Set(["-m", "--mainline", "-s", "--strategy", "-X", "--strategy-option"]),
  rebase: new Set(["--onto", "--exec", "-x", "--strategy", "-s", "--strategy-option", "-X"]),
  checkout: new Set(["-b", "-B", "--orphan", "--conflict", "--pathspec-from-file"]),
  switch: new Set(["-c", "-C", "--create", "--force-create", "--orphan"]),
  restore: new Set(["-s", "--source", "--pathspec-from-file"]),
  push: new Set(["--repo", "-o", "--push-option", "--receive-pack", "--exec"]),
} satisfies Record<string, Set<string>>;

const MAIN_REFSPEC = /(?:^|:|\+)(?:refs\/heads\/)?(?:main|master)$/;
/** Refspec without destination that names the checked-out branch (`git push origin HEAD`). */
const CURRENT_BRANCH_REFSPEC = /^\+?(?:HEAD|@)$/;

function commandName(token: Token | undefined): string {
  return basename(token?.value ?? "").toLowerCase();
}

/** Find the exact git subcommand after global options such as `-C` and `-c`. */
function gitInvocation(argv: Token[]): GitInvocation | null {
  if (commandName(argv[0]) !== "git") return null;

  let dir: string | undefined;
  let i = 1;
  for (; i < argv.length; ) {
    const value = argv[i].value;
    if (value === "--help" || value === "-h" || value === "--version" || value === "-v") return null;
    if (value === "--") {
      i += 1;
      break;
    }
    if (GLOBAL_VALUE_OPTIONS.has(value)) {
      if (value === "-C" && argv[i + 1]) dir = dir ? resolve(dir, argv[i + 1].value) : argv[i + 1].value;
      i += 2;
      continue;
    }
    if (
      /^(?:-C|-c).+/.test(value) ||
      /^(?:--git-dir|--work-tree|--namespace|--super-prefix|--config-env)=/.test(value)
    ) {
      i += 1;
      continue;
    }
    if (value.startsWith("-")) {
      i += 1;
      continue;
    }
    break;
  }

  const subcommand = argv[i]?.value.toLowerCase();
  if (!subcommand) return null;
  const rest = argv.slice(i + 1);
  return {
    subcommand,
    args: rest.map((token) => token.value),
    expanded: new Set(rest.filter((token) => token.expanded).map((token) => token.value)),
    dir,
  };
}

/** Parse option positions while excluding values consumed by known options. */
function parseOptions(subcommand: string, args: string[]): ParsedOptions {
  const options = new Set<string>();
  const positionals: string[] = [];
  const valueOptions = (SUBCOMMAND_VALUE_OPTIONS as Record<string, Set<string>>)[subcommand] ?? new Set<string>();
  let hadSeparator = false;

  for (let i = 0; i < args.length; i += 1) {
    const value = args[i];
    if (hadSeparator) {
      positionals.push(value);
      continue;
    }
    if (value === "--") {
      hadSeparator = true;
      continue;
    }
    if (!value.startsWith("-") || value === "-") {
      positionals.push(value);
      continue;
    }

    if (value.startsWith("--")) {
      const name = value.split("=", 1)[0];
      options.add(value.includes("=") ? value : name);
      if (value.includes("=")) options.add(name);
      if (valueOptions.has(name) && !value.includes("=")) i += 1;
      continue;
    }

    const first = `-${value[1]}`;
    if (valueOptions.has(first)) {
      options.add(first);
      if (value.length === 2) i += 1;
      continue;
    }
    for (const flag of value.slice(1)) options.add(`-${flag}`);
  }

  return { options, positionals, hadSeparator };
}

function hasAny(options: Set<string>, ...flags: string[]): boolean {
  return flags.some((flag) => options.has(flag));
}

function classifyGit(argv: Token[]): GitSafetyFinding | null {
  const invocation = gitInvocation(argv);
  if (!invocation) return null;
  const { subcommand, args, expanded } = invocation;
  const parsed = parseOptions(subcommand, args);
  const { options } = parsed;
  if (hasAny(options, "--help", "-h")) return null;

  if (subcommand === "push") {
    if (hasAny(options, "--dry-run", "-n")) return null; // `-n` is --dry-run for push
    // First positional is the remote, unless --repo supplied it (then treat all as refspecs: conservative).
    const refspecs = hasAny(options, "--repo") ? parsed.positionals : parsed.positionals.slice(1);
    return {
      kind: "push",
      label: "Git push",
      detail: "publishes commits to a remote",
      push: {
        refspecs,
        explicitMain: refspecs.some((r) => MAIN_REFSPEC.test(r)),
        pushAll: hasAny(options, "--all", "--mirror"),
        currentBranch: refspecs.some((r) => CURRENT_BRANCH_REFSPEC.test(r)),
        unresolved: refspecs.some((r) => expanded.has(r)),
        dir: invocation.dir,
      },
    };
  }

  if (subcommand === "commit") {
    // Plain commits are governed by the user's instruction rule, not by this gate.
    if (options.has("--dry-run") || !options.has("--amend")) return null;
    return { kind: "history", label: "Git commit --amend", detail: "rewrites the last commit" };
  }

  if (subcommand === "merge") {
    if (hasAny(options, "--abort", "--quit", "--squash")) return null;
    if (options.has("--no-commit") && options.has("--no-ff")) return null;
    return { kind: "commit", label: "Git merge", detail: "may create a commit or fast-forward the current branch" };
  }

  if (subcommand === "cherry-pick" || subcommand === "revert") {
    if (hasAny(options, "--abort", "--quit", "--no-commit", "-n")) return null;
    return {
      kind: "commit",
      label: subcommand === "cherry-pick" ? "Git cherry-pick" : "Git revert",
      detail: `may create ${subcommand === "revert" ? "a revert commit" : "one or more commits"}`,
    };
  }

  if (subcommand === "am") {
    if (hasAny(options, "--abort", "--quit", "--show-current-patch")) return null;
    return { kind: "commit", label: "Git am", detail: "applies patches as commits" };
  }

  if (subcommand === "rebase") {
    if (hasAny(options, "--abort", "--quit", "--show-current-patch")) return null;
    return { kind: "history", label: "Git rebase", detail: "rewrites commit history" };
  }

  if (subcommand === "switch") {
    if (hasAny(options, "-c", "-C", "--create", "--force-create")) {
      return { kind: "branch", label: "Git branch create", detail: "creates and checks out a new branch", createsBranch: true };
    }
    return { kind: "branch", label: "Git branch switch", detail: "changes the checked-out branch" };
  }

  if (subcommand === "checkout") {
    if (parsed.hadSeparator) {
      return {
        kind: "discard",
        label: "Git checkout of paths",
        detail: "may overwrite uncommitted worktree changes",
      };
    }
    if (hasAny(options, "-b", "-B")) {
      return { kind: "branch", label: "Git branch create", detail: "creates and checks out a new branch", createsBranch: true };
    }
    return {
      kind: "branch",
      label: "Git checkout",
      detail: "may switch branches or overwrite worktree paths",
    };
  }

  if (subcommand === "restore") {
    // `--staged` alone only unstages; anything touching the worktree discards edits.
    const staged = hasAny(options, "--staged", "-S");
    const worktree = hasAny(options, "--worktree", "-W");
    if (staged && !worktree) return null;
    return { kind: "discard", label: "Git restore", detail: "overwrites uncommitted worktree changes" };
  }

  if (subcommand === "branch") {
    if (hasAny(options, "-D") || (hasAny(options, "-d", "--delete") && hasAny(options, "-f", "--force"))) {
      return { kind: "history", label: "Git branch force-delete", detail: "deletes a branch even if unmerged" };
    }
    if (hasAny(options, "--move", "--copy", "-m", "-M", "-c", "-C")) {
      return { kind: "branch", label: "Git branch change", detail: "renames or copies a branch" };
    }
  }

  return null;
}

/** `gh pr merge` (any flags, incl. `--auto`); `--help` and every other gh command stay silent. */
function classifyGh(argv: Token[]): GitSafetyFinding | null {
  const args = argv.slice(1).map((token) => token.value);
  if (args.some((arg) => arg === "--help" || arg === "-h")) return null;
  // Positional words, skipping the value of `-R/--repo` (allowed between `pr` and `merge`).
  const words = args.filter((arg, i) => !arg.startsWith("-") && args[i - 1] !== "-R" && args[i - 1] !== "--repo");
  if (words[0]?.toLowerCase() !== "pr" || words[1]?.toLowerCase() !== "merge") return null;
  return { kind: "pr-merge", label: "GitHub PR merge", detail: "merges a pull request into its base branch (usually main)" };
}

function inspectNested(command: string, depth: number, out: GitSafetyFinding[]): void {
  if (depth > 4) {
    out.push({ kind: "history", label: "Nested Git operation", detail: "shell nesting is too deep to verify safely" });
    return;
  }

  for (const segment of lex(command)) {
    for (const substitution of segment.substitutions) inspectNested(substitution, depth + 1, out);

    const { argv } = effectiveArgv(segment);
    if (!argv.length) continue;
    const name = commandName(argv[0]);
    const args = argv.slice(1).map((token) => token.value);

    if (SHELLS.has(name)) {
      const commandFlag = args.findIndex((arg) => /^-[a-zA-Z]*c$/.test(arg));
      if (commandFlag !== -1 && args[commandFlag + 1] !== undefined) {
        inspectNested(args[commandFlag + 1], depth + 1, out);
      }
      for (const heredoc of segment.heredocs) inspectNested(heredoc, depth + 1, out);
      continue;
    }

    if (name === "eval") {
      inspectNested(args.join(" "), depth + 1, out);
      continue;
    }

    const direct = name === "gh" ? classifyGh(argv) : classifyGit(argv);
    if (direct) out.push({ ...direct, source: segmentSource(command, segment) });
  }
}

/** Return every Git operation in the command that requires approval (or a main-push block). */
export function inspectGitSafetyAll(command: string): GitSafetyFinding[] {
  const out: GitSafetyFinding[] = [];
  inspectNested(command, 0, out);
  return out;
}

/** Return the first Git operation that requires user approval. */
export function inspectGitSafety(command: string): GitSafetyFinding | null {
  return inspectGitSafetyAll(command)[0] ?? null;
}
