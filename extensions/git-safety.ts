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
 * Detection is structural (dangerous-command-guard/git-safety-analysis.ts): `git -C dir …`, chains, `bash -c`, `eval` and `$(…)` are seen; quoted text such
 * as `rg 'git commit'` is not. Tests: dangerous-command-guard/test.mjs (GIT_* cases).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { inspectGitSafetyAll, type GitSafetyFinding } from "./dangerous-command-guard/git-safety-analysis.ts";

const ALLOW = "Yes, go ahead";
const BLOCK = "No, cancel";

function iconFor(finding: GitSafetyFinding): string {
  if (finding.kind === "push") return "🚀";
  if (finding.kind === "branch") return "🌿";
  if (finding.kind === "history") return "🧬";
  if (finding.kind === "discard") return "🗑️";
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

export default function (pi: ExtensionAPI) {
  const safetyStats = ((globalThis as any).__piSafetyStats ??= {});
  safetyStats.gitMatches ??= 0;
  safetyStats.gitBlocked ??= 0;
  safetyStats.gitApproved ??= 0;

  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== "bash") return undefined;

    const command = (event.input.command as string) ?? "";
    const findings = inspectGitSafetyAll(command);
    if (findings.length === 0) return undefined;
    safetyStats.gitMatches += 1;

    if (findings.some((f) => f.kind === "push" && pushesToMain(f, ctx.cwd))) {
      safetyStats.gitBlocked += 1;
      return {
        block: true,
        reason: "🚀 Git push blocked: pushing to main/master is never allowed. Push a feature branch and open a PR instead.",
      };
    }

    const first = findings[0];
    const summary = [...new Set(findings.map((f) => `${iconFor(f)} ${f.label} — ${f.detail}`))].join("\n  ");

    if (!ctx.hasUI) {
      safetyStats.gitBlocked += 1;
      return {
        block: true,
        reason: `${first.label} blocked: user confirmation is required (${first.detail}); no UI available.`,
      };
    }

    const choice = await ctx.ui.select(
      `${iconFor(first)} ${first.label} requested — confirmation required:\n\n  ${summary}\n\nCommand:\n  ${command}\n\nProceed?`,
      [ALLOW, BLOCK],
    );

    if (choice !== ALLOW) {
      safetyStats.gitBlocked += 1;
      return { block: true, reason: `${first.label} cancelled by user.` };
    }

    safetyStats.gitApproved += 1;
    return undefined;
  });
}
