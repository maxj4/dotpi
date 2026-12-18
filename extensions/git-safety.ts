/**
 * Git Safety Extension
 *
 * Blocks git branch switching, history-changing operations and any git push without explicit user confirmation.
 * Pushes to main are always blocked (policy: push/PR only when the user asks or confirms, never to main).
 * `master` is treated like `main` (for repos whose default branch is master).
 *
 * Rule: never switch branches autonomously; ask for confirmation first.
 * Plain `git commit` is NOT gated here: whether to commit is left to the user's own instructions
 * (e.g. "only commit when asked" in AGENTS.md / CLAUDE.md). `git commit --amend` still asks,
 * because it rewrites history.
 * `git reset --hard` and `git clean -f` are gated by dangerous-command-guard (rule git-discard),
 * not here, to avoid a second confirmation dialog (removed 2026-11-25).
 *
 * Prompt intent (added 2026-12): when the user's latest *typed* prompt clearly asks for it, the dialog is
 * skipped for that run (a notification is shown instead):
 *  - "push", "open/create a PR", "raise a pull request" ... -> pushes to non-main branches;
 *  - "branch" (e.g. "on a feature branch") -> creating a new branch (`switch -c`, `checkout -b`) only.
 * Negated clauses ("don't push", "no PR", "push it not yet") grant nothing. Only `input` events from
 * the interactive source count, so the model or other extensions cannot grant themselves permission.
 * A new idle prompt replaces the grants; steer/follow-up messages add to them. Pushes to main/master,
 * history rewrites, discards, branch switches and `gh pr merge` always keep their dialog/block.
 *
 * Detection is structural (dangerous-command-guard/git-safety-analysis.ts): `git -C dir ...`, chains, `bash -c`, `eval` and `$(...)` are seen; quoted text such
 * as `rg 'git commit'` is not. Tests: dangerous-command-guard/test.mjs (GIT_* cases).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { flaggedText, fullCommandPreview } from "./dangerous-command-guard/display.ts";
import { inspectGitSafetyAll, type GitSafetyFinding } from "./dangerous-command-guard/git-safety-analysis.ts";

const ALLOW = "Yes, go ahead";
const BLOCK = "No, cancel";

function iconFor(finding: GitSafetyFinding): string {
  if (finding.kind === "push") return "🚀";
  if (finding.kind === "branch") return "🌿";
  if (finding.kind === "history") return "🧬";
  if (finding.kind === "discard") return "🗑️";
  if (finding.kind === "pr-merge") return "🔀";
  return "📦";
}

function currentBranch(dir: string): string | undefined {
  try {
    return execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined;
  }
}

const PROTECTED_BRANCHES = new Set(["main", "master"]);

/**
 * True if this push finding would update main or master. Pushes that depend on the checked-out
 * branch (no refspec, `HEAD`/`@`, or a refspec with a shell expansion such as `$BRANCH`) are treated
 * as pushes to main while main/master is checked out; an expansion is blocked there because its
 * target is unknown.
 */
export function pushesToMain(finding: GitSafetyFinding, cwd: string, branchOf = currentBranch): boolean {
  const push = finding.push;
  if (!push) return false;
  if (push.explicitMain || push.pushAll) return true;
  const dependsOnBranch = push.refspecs.length === 0 || push.currentBranch || push.unresolved;
  if (!dependsOnBranch) return false;
  return PROTECTED_BRANCHES.has(branchOf(push.dir ? resolve(cwd, push.dir) : cwd) ?? "");
}

export interface PromptGrants {
  /** Pushes to non-main branches. */
  push: boolean;
  /** Creating a new branch (`switch -c`, `checkout -b`). */
  branch: boolean;
}

const NO_GRANTS: PromptGrants = { push: false, branch: false };

/** Case-insensitive pattern bounded by non-letters/digits. */
const word = (body: string) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${body})(?![\\p{L}\\p{N}])`, "iu");

const PUSH_INTENT = [
  word("push"),
  word("(?:open|create|make|raise|file|submit)\\s+(?:(?:a|an|the|new|draft)\\s+){0,2}(?:prs?|pull[- ]requests?)"),
];
/** "push" used as a noun or idiom, not as the git operation. */
const NOT_GIT_PUSH = word(
  "push\\s+back|pushback|push[- ]?(?:notifications?|messages?|service|api|tokens?|subscriptions?)",
);
const BRANCH_INTENT = /(?<![\p{L}\p{N}])(?:feature[- ]?)?branch/iu;
const NEGATION = word("don'?t|do not|never|no|not|without");

/** True if `pattern` matches the clause without a negation before it or within four words after it. */
function affirmed(clause: string, pattern: RegExp): boolean {
  const match = pattern.exec(clause);
  if (!match) return false;
  const before = clause.slice(0, match.index);
  const after = clause.slice(match.index + match[0].length).split(/\s+/).filter(Boolean).slice(0, 4).join(" ");
  return !NEGATION.test(before) && !NEGATION.test(after);
}

/** Which gated git operations the user's own prompt explicitly asks for. */
export function promptGrants(text: string): PromptGrants {
  const grants = { ...NO_GRANTS };
  for (const clause of text.split(/[.!?;,:\n]+/)) {
    const cleaned = clause.replace(new RegExp(NOT_GIT_PUSH.source, "giu"), " ");
    if (PUSH_INTENT.some((pattern) => affirmed(cleaned, pattern))) grants.push = true;
    if (affirmed(cleaned, BRANCH_INTENT)) grants.branch = true;
  }
  return grants;
}

/** Dialog text: each pending operation with the part of the command that triggers it. */
export function confirmationPrompt(pending: GitSafetyFinding[], command: string): string {
  const first = pending[0];
  const seen = new Set<string>();
  const items = pending.flatMap((f) => {
    const key = `${f.label}\0${f.detail}\0${f.source ?? ""}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return [`  ${iconFor(f)} ${f.label} - ${f.detail}`, flaggedText(f.source, command, "      ")];
  });
  const preview = fullCommandPreview(pending.map((f) => f.source), command);
  return [
    `${iconFor(first)} ${first.label} requested - confirmation required:`,
    "",
    ...items,
    ...(preview ? ["", preview] : []),
    "",
    "Proceed?",
  ].join("\n");
}

export function grantedByPrompt(finding: GitSafetyFinding, grants: PromptGrants): boolean {
  if (finding.kind === "push") return grants.push;
  if (finding.kind === "branch") return grants.branch && finding.createsBranch === true;
  return false;
}

export default function (pi: ExtensionAPI) {
  let grants: PromptGrants = { ...NO_GRANTS };

  pi.on("input", async (event) => {
    if (event.source !== "interactive") return { action: "continue" };
    const next = promptGrants(event.text);
    grants = event.streamingBehavior
      ? { push: grants.push || next.push, branch: grants.branch || next.branch }
      : next;
    return { action: "continue" };
  });

  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== "bash") return undefined;

    const command = (event.input.command as string) ?? "";
    const findings = inspectGitSafetyAll(command);
    if (findings.length === 0) return undefined;

    if (findings.some((f) => f.kind === "push" && pushesToMain(f, ctx.cwd))) {
      return {
        block: true,
        reason: "🚀 Git push blocked: pushing to main/master is never allowed. Push a feature branch and open a PR instead.",
      };
    }

    const pending = findings.filter((f) => !grantedByPrompt(f, grants));
    if (pending.length === 0) {
      const labels = [...new Set(findings.map((f) => `${iconFor(f)} ${f.label}`))].join(", ");
      ctx.ui.notify(`${labels} allowed without confirmation: your prompt asked for it.`, "info");
      return undefined;
    }

    const first = pending[0];

    if (!ctx.hasUI) {
      return {
        block: true,
        reason: `${first.label} blocked: user confirmation is required (${first.detail}); no UI available.`,
      };
    }

    const choice = await ctx.ui.select(confirmationPrompt(pending, command), [ALLOW, BLOCK]);

    if (choice !== ALLOW) {
      return { block: true, reason: `${first.label} cancelled by user.` };
    }

    return undefined;
  });
}
