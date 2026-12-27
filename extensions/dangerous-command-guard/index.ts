/**
 * Dangerous Command Guard
 * =======================
 *
 * Prompts before genuinely destructive bash commands, and *only* then.
 *
 * Why this was rewritten
 * ----------------------
 * The previous version regex-matched the raw command string. Replayed against
 * ~4,000 historical commands it fired 118 times, of which ~90% were noise:
 *   - `docker run --rm ...`            matched the `rm -rf` rule
 *   - `git commit -m "fix shutdown"` matched the shutdown rule
 *   - `rg 'rm -rf' docs/`            matched the delete rule
 *   - `env | grep PI_`               matched the credential-exposure rule
 *   - `rm -rf .cache`                prompted even though it is inside the cwd
 *   - `pkill -f vite`                prompted although nothing is destroyed
 *
 * Three structural changes fix that without weakening coverage:
 *
 *  1. STRUCTURE, NOT TEXT (lexer.ts)
 *     The command is lexed into pipeline segments with real argv tokens. Rules
 *     match a utility only in argv0 position. A dangerous word inside a quoted
 *     argument, a commit message, a filename or a grep pattern cannot execute
 *     anything, so it can no longer trigger a prompt.
 *
 *     The one way quoting *could* hide a real command is an interpreter:
 *     `sh -c "..."`, `eval ...`, `$(...)`, backticks, and heredocs fed to a shell or
 *     DB client. Those payloads are recursively analyzed, so the loophole is
 *     closed rather than merely narrowed.
 *
 *  2. CONTAINMENT IS NOW USED INTERACTIVELY (analysis.ts)
 *     A recursive delete whose every target provably resolves strictly inside
 *     the session cwd or a temp dir is allowed silently - in interactive mode
 *     too, not just headless. Targets are resolved through tracked `cd`s and
 *     through variables assigned from `mktemp -d`, which is what makes the
 *     ubiquitous `tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT` idiom quiet.
 *     Anything unresolvable (`~`, `$UNKNOWN_VAR`, a leading glob, `.git`,
 *     `.ssh`, `.pi`, a root itself) still prompts. If cwd is $HOME or /, cwd is
 *     dropped as a containment root entirely.
 *
 *  3. TIERS
 *     - always prompt : sudo/su/doas, mkfs/fdisk/parted/shred, `dd of=`,
 *                       unconditional force-push, force-push to a protected
 *                       branch, curl|sh, env piped to a network sink, reading
 *                       private keys/cloud credentials, destructive DDL,
 *                       shutdown/reboot in command position, chown root
 *     - contained     : rm / chmod inside the workspace -> silent, else prompt
 *     - dropped       : kill/pkill/killall (local, recoverable, destroys no
 *                       data), `env | grep` with no egress, `--force-with-lease`
 *                       onto a non-protected ref
 *     - rewrite       : `pkill -f x; ...` and `kill $(pgrep -f x)` whose pattern
 *                       also matches the shell running the command. Blocked without
 *                       a popup, with a version that works
 *
 * Fail-safe direction is unchanged: anything the analyzer cannot prove safe is
 * never silently allowed. Opaque delete targets are blocked without a popup and
 * the agent must retry with a literal/provable path; other risks still prompt.
 *
 * Replayed on the same corpus: 118 -> 11 prompts, with every true positive
 * (sudo, force-push, deletes outside the workspace) still caught.
 * Re-measure any time with:  node extensions/dangerous-command-guard/replay.mjs
 *
 * Commands
 * --------
 *   /guard-status            active state, tiers, roots, session approvals
 *   /guard-toggle            enable/disable at runtime
 *   /guard-explain <cmd>     dry-run the analyzer against a command
 *   /guard-forget            clear session-scoped approvals
 *
 * Config
 * ------
 *   PI_GUARD_ROOTS        colon-separated extra containment roots (e.g. ~/src)
 *   PI_GUARD_CONTAIN_CWD  "1" = also treat the session cwd/repo as containment root
 *
 * Defaults in this version
 * ------------------------
 *  - Containment roots default to temp dirs only, NOT the cwd/repo (policy: forced
 *    deletes need permission, except temp files/folders). So
 *    `rm -rf node_modules` prompts here; `rm -rf /tmp/x` and mktemp idioms don't.
 *  - Paths this session created count as temp too: a `write` of a new file, or `mkdir`/`touch`/`>`/`>>`/`tee` of a
 *    literal path that did not exist, is remembered once the call succeeds, and `rm` of it (or of
 *    anything inside it) then runs silently. Pre-existing paths, `.git`/`.ssh`-style components
 *    and dynamic targets are never marked. In-memory only (lost on reload).
 *  - Full env dumps and `printenv <SECRET_NAME>` prompt (policy: never print
 *    secret values), see the `secret-print` rule in analysis.ts. pi's own
 *    variables (`env | grep '^PI_'`) don't.
 *  - No Herdr events.
 *  - git-safety-analysis.ts is used by ../git-safety.ts, not by this guard; its cases live in test.mjs.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { analyze, approvalKey, containmentRoots, createdRoot, inspect, RULE_LABELS, type Finding } from "./analysis.ts";
import { flaggedText, fullCommandPreview } from "./display.ts";

const ALLOW_ONCE = "Yes, run it";
const ALLOW_ALWAYS = "Yes, and don't ask again this session";
const BLOCK = "No, block it";
const AUDIT_TYPE = "safety-confirmation";

interface SafetyAuditRecord {
  decision?: string;
  label?: string;
  ruleId?: string;
  command?: string;
  timestamp?: number;
}

/** Guard state that outlives a single command. */
interface GuardState {
  enabled: boolean;
  /** Commands approved with "don't ask again" - session scoped, exact match. */
  approved: Set<string>;
  /** Extra containment roots from PI_GUARD_ROOTS. */
  extraRoots: string[];
  /** PI_GUARD_CONTAIN_CWD=1: cwd/repo count as containment roots. */
  containCwd: boolean;
  /** Paths this session created (write tool, mkdir, touch): deleting them is temp cleanup, no prompt. */
  created: Set<string>;
}

function rulesByTier(tier: "prompt" | "contained" | "rewrite"): string[] {
  return Object.entries(RULE_LABELS).flatMap(([id, m]) => (m.tier === tier ? [`  • ${m.label}  [${id}]`] : []));
}

function statusReport(state: GuardState, cwd: string): string {
  const roots = containmentRoots({ cwd, extraRoots: state.extraRoots, containCwd: state.containCwd });
  return [
    `Dangerous-command guard: ${state.enabled ? "✅ ENABLED" : "❌ DISABLED"}`,
    "",
    "Always prompts:",
    ...rulesByTier("prompt"),
    "",
    "Prompts only when the target escapes the workspace:",
    ...rulesByTier("contained"),
    "",
    "Never prompts, blocks and shows the agent a version that works:",
    ...rulesByTier("rewrite"),
    "",
    `Containment roots: ${roots.join(", ")}`,
    ...(state.extraRoots.length ? [] : ["  (add more with PI_GUARD_ROOTS=/path:/other)"]),
    `Session-created paths (deletable without a prompt): ${state.created.size}`,
    ...[...state.created].slice(-10).map((p) => `  ${p}`),
    `Session approvals remembered: ${state.approved.size}`,
  ].join("\n");
}

function explainReport(command: string, findings: Finding[], intervention: Finding | null): string {
  let verdict = "✅ would run silently";
  if (intervention?.verdict === "rewrite") verdict = "⛔ WOULD BLOCK AND REQUEST A SAFER COMMAND";
  else if (intervention) verdict = "⚠️  WOULD PROMPT";
  return [
    `Command: ${command}`,
    "",
    `Verdict: ${verdict}`,
    "",
    ...(findings.length
      ? ["Findings:", ...findings.map((f) => `  [${f.verdict}] ${f.label} - ${f.detail}${f.source ? `\n      ${f.source.replace(/\s+/g, " ")}` : ""}`)]
      : ["No rule matched."]),
  ].join("\n");
}

export function confirmationPrompt(finding: Finding, command: string): string {
  const preview = fullCommandPreview([finding.source], command);
  return [
    `⚠️  Dangerous command detected`,
    "",
    `Reason: ${finding.label}`,
    `Detail: ${finding.detail}`,
    "",
    preview ? "Flagged part:" : "Command:",
    flaggedText(finding.source, command),
    ...(preview ? ["", preview] : []),
    "",
    "Allow execution?",
  ].join("\n");
}

export default function (pi: ExtensionAPI) {
  const state: GuardState = {
    enabled: true,
    approved: new Set<string>(),
    extraRoots: (process.env.PI_GUARD_ROOTS ?? "")
      .split(":")
      .flatMap((s) => (s.trim() ? [s.trim()] : [])),
    containCwd: process.env.PI_GUARD_CONTAIN_CWD === "1",
    created: new Set<string>(),
  };
  /**
   * Creations seen at tool_call time (checked absent then), committed to state.created only when the
   * call succeeded, so blocked or failed commands never mark a path as session-created.
   */
  const pendingCreated = new Map<string, string[]>();

  pi.registerCommand("guard-toggle", {
    description: "Enable or disable the dangerous-command guard",
    handler: async (_args, ctx) => {
      state.enabled = !state.enabled;
      ctx.ui.notify(`Dangerous-command guard ${state.enabled ? "enabled" : "disabled"}`, state.enabled ? "info" : "warning");
    },
  });

  pi.registerCommand("guard-status", {
    description: "Show dangerous-command guard status, rules and containment roots",
    handler: async (_args, ctx) => {
      ctx.ui.notify(statusReport(state, ctx.cwd), "info");
    },
  });

  pi.registerCommand("guard-explain", {
    description: "Dry-run the guard against a command without executing it",
    handler: async (args, ctx) => {
      const command = (args ?? "").trim();
      if (!command) {
        ctx.ui.notify("Usage: /guard-explain <command>", "warning");
        return;
      }
      const options = { cwd: ctx.cwd, extraRoots: state.extraRoots, containCwd: state.containCwd, createdPaths: [...state.created] };
      const findings = analyze(command, options);
      const intervention = inspect(command, options);
      ctx.ui.notify(explainReport(command, findings, intervention), intervention ? "warning" : "info");
    },
  });

  pi.registerCommand("guard-forget", {
    description: "Clear session-scoped dangerous-command approvals",
    handler: async (_args, ctx) => {
      const n = state.approved.size;
      state.approved.clear();
      ctx.ui.notify(`Cleared ${n} remembered command approval${n === 1 ? "" : "s"}.`, "info");
    },
  });

  pi.registerCommand("safety-history", {
    description: "Show recent safety prompts, decisions, and rewrite blocks in this session",
    handler: async (_args, ctx) => {
      const records = ctx.sessionManager
        .getEntries()
        .flatMap((entry) =>
          entry.type === "custom" && entry.customType === AUDIT_TYPE && entry.data
            ? [entry.data as SafetyAuditRecord]
            : [],
        )
        .slice(-10)
        .toReversed();
      if (!records.length) {
        ctx.ui.notify("No safety confirmations or rewrite blocks are recorded in this session.", "info");
        return;
      }
      const lines = records.flatMap((record) => {
        const when = new Date(Number(record.timestamp ?? 0)).toLocaleTimeString();
        const command = String(record.command ?? "").replace(/\s+/g, " ");
        return [
          `${when}  ${String(record.decision ?? "unknown")}  ${String(record.label ?? record.ruleId ?? "safety")}`,
          `  ${command.length > 180 ? command.slice(0, 177) + "..." : command}`,
        ];
      });
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });

  pi.on("tool_result", async (event) => {
    const paths = pendingCreated.get(event.toolCallId);
    if (!paths) return undefined;
    pendingCreated.delete(event.toolCallId);
    if (!event.isError) for (const p of paths) if (existsSync(p)) state.created.add(p);
    return undefined;
  });

  pi.on("tool_call", async (event, ctx) => {
    if (!state.enabled) return undefined;

    if (event.toolName === "write") {
      const raw = typeof event.input.path === "string" ? event.input.path.replace(/^@/, "") : "";
      const abs = raw ? resolve(ctx.cwd, raw.startsWith("~/") ? homedir() + raw.slice(1) : raw) : "";
      const root = abs ? createdRoot(abs) : null;
      if (root) pendingCreated.set(event.toolCallId, [root]);
      return undefined;
    }
    if (event.toolName !== "bash") return undefined;

    const command: string = (event.input.command as string) ?? "";
    if (!command.trim()) return undefined;

    const created: string[] = [];
    const finding = inspect(command, {
      cwd: ctx.cwd,
      extraRoots: state.extraRoots,
      containCwd: state.containCwd,
      createdPaths: [...state.created],
      collectCreated: created,
    });
    if (created.length) pendingCreated.set(event.toolCallId, created);
    if (state.approved.has(approvalKey(command))) return undefined;
    if (!finding) return undefined;

    const audit = (decision: string, prompted: boolean) => {
      pi.appendEntry(AUDIT_TYPE, {
        guard: "dangerous-command-guard",
        decision,
        prompted,
        ruleId: finding.ruleId,
        label: finding.label,
        detail: finding.detail,
        command,
        cwd: ctx.cwd,
        toolCallId: event.toolCallId,
        timestamp: Date.now(),
      });
    };

    if (finding.verdict === "rewrite") {
      audit("rewrite-required", false);
      return {
        block: true,
        reason: finding.ruleId === "self-kill" ? `Not run: ${finding.detail}` : `Safety guard requires a provably scoped command (${finding.detail}). Retry with an explicit literal path or a directly assigned mktemp/literal variable; no user approval is needed for a proven temp target.`,
      };
    }

    // Non-interactive: nobody can answer, so fail closed.
    if (!ctx.hasUI) {
      audit("blocked-no-ui", false);
      return {
        block: true,
        reason: `Dangerous command blocked (${finding.label}: ${finding.detail}). No UI available for confirmation.`,
      };
    }

    const choice = await ctx.ui.select(confirmationPrompt(finding, command), [ALLOW_ONCE, ALLOW_ALWAYS, BLOCK]);

    if (choice === ALLOW_ALWAYS) {
      state.approved.add(approvalKey(command));
      audit("allowed-session", true);
      ctx.ui.notify("Command allowed; will not ask again for this exact command this session.", "info");
      return undefined;
    }
    if (choice === ALLOW_ONCE) {
      audit("allowed-once", true);
      ctx.ui.notify("Command allowed by user.", "info");
      return undefined;
    }

    audit("blocked-by-user", true);
    ctx.ui.notify("Command blocked by dangerous-command guard.", "warning");
    return { block: true, reason: `Blocked by user (matched: ${finding.label})` };
  });
}
