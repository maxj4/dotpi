/**
 * Verify Gate Extension
 *
 * After the agent changed files in a configured project, the project's checks run before the agent
 * is allowed to settle. The result is recorded in the conversation as evidence:
 *
 *   - all checks pass  -> a short "passed" message is appended; no extra model request
 *   - a check fails    -> the failure output is appended and the agent gets one more turn to fix it
 *                         (at most `maxFixRounds` times per user prompt, then it stops and says so)
 *
 * Inert until projects are configured in ~/.pi/agent/verify-gate.json (pi's agent dir, so
 * PI_CODING_AGENT_DIR moves it; PI_VERIFY_GATE_CONFIG overrides the path):
 *
 *   {
 *     "enabled": true,
 *     "maxFixRounds": 2,
 *     "outputTailLines": 60,
 *     "headless": false,
 *     "projects": {
 *       "/abs/path/to/project": {
 *         "checks": [{ "name": "quick", "command": "bash", "args": ["scripts/check.sh"], "timeoutSec": 300 }],
 *         "ignore": ["docs/", ".md"]
 *       }
 *     }
 *   }
 *
 * `ignore` entries ending in "/" are directory prefixes relative to the project root; all other
 * entries are file-name suffixes. Commands run without a shell, with the project root as cwd.
 *
 * Scope of this version: only changes made through the write and edit tools mark a project as
 * changed (not bash), and the gate only runs in interactive (TUI) sessions, so subagents and
 * print-mode runs are not slowed down. `"headless": true` runs it in every mode, e.g. for benchmarks.
 *
 * Command:
 *   /verify            run the checks now (changed projects, or the project containing cwd)
 *   /verify status     show configuration and pending projects
 *   /verify on|off     enable or disable the gate for this session
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { relative, resolve, sep } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { agentDir } from "./_shared/agent-dir.ts";

export interface CheckConfig {
  name: string;
  command: string;
  args?: string[];
  timeoutSec?: number;
}

export interface ProjectConfig {
  checks: CheckConfig[];
  ignore?: string[];
}

export interface GateConfig {
  enabled: boolean;
  maxFixRounds: number;
  outputTailLines: number;
  /** Also run outside the terminal UI (print, JSON and RPC mode, subagents). */
  headless: boolean;
  projects: Record<string, ProjectConfig>;
}

export interface CheckResult {
  root: string;
  name: string;
  commandLine: string;
  passed: boolean;
  code: number;
  timedOut: boolean;
  seconds: number;
  output: string;
}

/** PI_VERIFY_GATE_CONFIG overrides the location (used by tests). */
export const CONFIG_PATH = process.env.PI_VERIFY_GATE_CONFIG ?? resolve(agentDir(), "verify-gate.json");
const EMPTY_CONFIG: GateConfig = { enabled: false, maxFixRounds: 2, outputTailLines: 60, headless: false, projects: {} };
const MAX_OUTPUT_CHARS = 6000;

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

/** Parse and validate the config. Throws with a readable message on invalid input. */
export function parseConfig(text: string): GateConfig {
  const raw = JSON.parse(text);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("config must be a JSON object");
  const projects: Record<string, ProjectConfig> = {};
  for (const [root, value] of Object.entries((raw.projects ?? {}) as Record<string, any>)) {
    if (!root.startsWith("/")) throw new Error(`project path must be absolute: ${root}`);
    if (!Array.isArray(value?.checks) || value.checks.length === 0) throw new Error(`project ${root} needs a non-empty "checks" array`);
    for (const check of value.checks) {
      if (typeof check?.name !== "string" || typeof check?.command !== "string") throw new Error(`each check in ${root} needs "name" and "command" strings`);
      if (check.args !== undefined && !(Array.isArray(check.args) && check.args.every((a: unknown) => typeof a === "string"))) {
        throw new Error(`"args" of check ${check.name} in ${root} must be an array of strings`);
      }
    }
    projects[resolve(root)] = { checks: value.checks, ignore: Array.isArray(value.ignore) ? value.ignore : [] };
  }
  return {
    enabled: raw.enabled !== false,
    maxFixRounds: Number.isInteger(raw.maxFixRounds) && raw.maxFixRounds >= 0 ? raw.maxFixRounds : EMPTY_CONFIG.maxFixRounds,
    outputTailLines: Number.isInteger(raw.outputTailLines) && raw.outputTailLines > 0 ? raw.outputTailLines : EMPTY_CONFIG.outputTailLines,
    headless: raw.headless === true,
    projects,
  };
}

/** The deepest configured project root that contains `absPath`. */
export function projectRootOf(absPath: string, config: GateConfig): string | undefined {
  let best: string | undefined;
  for (const root of Object.keys(config.projects)) {
    if (absPath !== root && !absPath.startsWith(root + sep)) continue;
    if (!best || root.length > best.length) best = root;
  }
  return best;
}

/** Like projectRootOf, but undefined when the file matches the project's `ignore` list. */
export function findProject(absPath: string, config: GateConfig): string | undefined {
  const best = projectRootOf(absPath, config);
  if (!best) return undefined;
  const rel = relative(best, absPath).split(sep).join("/");
  const ignored = (config.projects[best].ignore ?? []).some((entry) => (entry.endsWith("/") ? rel.startsWith(entry) : rel.endsWith(entry)));
  return ignored ? undefined : best;
}

/** Last `lines` lines of `text`, capped in characters, so a failing check cannot flood the context. */
export function tailOutput(text: string, lines: number, maxChars: number = MAX_OUTPUT_CHARS): string {
  const all = text.replace(/\s+$/, "").split(/\r?\n/);
  let tail = all.slice(-lines).join("\n");
  let dropped = all.length > lines;
  if (tail.length > maxChars) {
    tail = tail.slice(-maxChars);
    dropped = true;
  }
  return dropped ? `[earlier output omitted]\n${tail}` : tail;
}

export function resolveToolPath(raw: string, cwd: string, home: string = homedir()): string {
  let p = raw.startsWith("@") ? raw.slice(1) : raw;
  if (p === "~") p = home;
  else if (p.startsWith("~/")) p = resolve(home, p.slice(2));
  return resolve(cwd, p);
}

/** The message recorded in the conversation after a gate run. */
export function formatReport(results: CheckResult[], outcome: "passed" | "fix" | "giveup" | "manual"): string {
  const line = (r: CheckResult) =>
    `- ${r.root}: \`${r.commandLine}\` ${r.passed ? "passed" : r.timedOut ? "TIMED OUT" : `FAILED (exit ${r.code})`} in ${r.seconds}s`;
  const title = outcome === "manual" ? "[verify-gate] Checks run on request:" : "[verify-gate] Checks run automatically after the latest file changes:";
  const lines = [title, ...results.map(line)];
  if (outcome === "passed") return lines.join("\n");

  for (const r of results.filter((x) => !x.passed)) {
    lines.push("", `Output of \`${r.commandLine}\` (${r.name}):`, "```", r.output || "(no output)", "```");
  }
  if (outcome === "manual") return lines.join("\n");
  lines.push(
    "",
    outcome === "fix"
      ? "Fix the failures caused by your changes. If a failure is unrelated to your changes, do not paper over it: say so explicitly. Do not report these checks as passing."
      : "The automatic fix limit for this request is reached and checks are still failing. Stop here; the user decides how to proceed. Do not report these checks as passing.",
  );
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI) {
  const configPath = CONFIG_PATH;
  /** Project roots with file changes that have not been verified yet. */
  const dirty = new Set<string>();
  let fixRounds = 0;
  let sessionEnabled = true;
  let lastConfigError: string | undefined;

  const loadConfig = (notify?: (message: string) => void): GateConfig => {
    if (!existsSync(configPath)) return EMPTY_CONFIG;
    try {
      const config = parseConfig(readFileSync(configPath, "utf8"));
      lastConfigError = undefined;
      return config;
    } catch (error) {
      const message = `verify-gate: ${configPath} is invalid (${(error as Error).message}); gate disabled`;
      if (message !== lastConfigError) notify?.(message);
      lastConfigError = message;
      return EMPTY_CONFIG;
    }
  };

  const runChecks = async (
    roots: string[],
    config: GateConfig,
    signal: AbortSignal | undefined,
    onProgress: (text: string | undefined) => void,
  ): Promise<CheckResult[]> => {
    const results: CheckResult[] = [];
    try {
      for (const root of roots) {
        for (const check of config.projects[root]?.checks ?? []) {
          if (signal?.aborted) return results;
          const commandLine = [check.command, ...(check.args ?? [])].join(" ");
          onProgress(`verify: ${check.name}...`);
          const started = Date.now();
          let code = 1;
          let killed = false;
          let output = "";
          try {
            const result = await pi.exec(check.command, check.args ?? [], {
              cwd: root,
              timeout: (check.timeoutSec ?? 300) * 1000,
              signal,
            });
            code = result.code;
            killed = result.killed;
            output = [result.stdout, result.stderr].filter(Boolean).join("\n");
          } catch (error) {
            output = `Could not run the check: ${(error as Error).message}`;
          }
          results.push({
            root,
            name: check.name,
            commandLine,
            passed: code === 0 && !killed,
            code,
            timedOut: killed && !signal?.aborted,
            seconds: Math.round((Date.now() - started) / 1000),
            output: tailOutput(output, config.outputTailLines),
          });
        }
      }
    } finally {
      onProgress(undefined);
    }
    return results;
  };

  // A new user request gets a fresh fix budget.
  pi.on("before_agent_start", async (event) => {
    if ((event as { messageType?: string }).messageType !== "custom") fixRounds = 0;
  });

  // Remember which configured projects were changed through write/edit.
  pi.on("tool_result", async (event, ctx) => {
    if (event.toolName !== "write" && event.toolName !== "edit") return undefined;
    if (event.isError) return undefined;
    const rawPath = (event.input as { path?: unknown }).path;
    if (typeof rawPath !== "string" || rawPath.length === 0) return undefined;
    const root = findProject(resolveToolPath(rawPath, ctx.cwd), loadConfig());
    if (root) dirty.add(root);
    return undefined;
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    if (dirty.size === 0 || !sessionEnabled) return undefined;
    if (event.outcome !== "completed") return undefined;

    const config = loadConfig((message) => ctx.ui.notify(message, "warning"));
    if (!config.enabled) return undefined;
    if (ctx.mode !== "tui" && !config.headless) return undefined;
    const roots = [...dirty].filter((root) => config.projects[root]);
    if (roots.length === 0) {
      dirty.clear();
      return undefined;
    }

    const results = await runChecks(roots, config, ctx.signal, (text) => ctx.ui.setStatus("verify-gate", text));
    // Aborted while checking: keep the projects pending, the next settle verifies them.
    if (ctx.signal?.aborted) return undefined;

    // Verified state is "as of now"; later edits mark the project again.
    for (const root of roots) dirty.delete(root);

    const failed = results.some((r) => !r.passed);
    let outcome: "passed" | "fix" | "giveup" = "passed";
    if (failed) {
      // The round counter is the loop guard: without it a check that can never pass would retry forever.
      outcome = fixRounds < config.maxFixRounds ? "fix" : "giveup";
      if (outcome === "fix") fixRounds += 1;
      else ctx.ui.notify("verify-gate: checks still failing, automatic fix limit reached", "warning");
    }

    return {
      entries: [
        ...event.entries,
        {
          type: "custom_message" as const,
          customType: "verify-gate",
          content: formatReport(results, outcome),
          display: true,
          details: { outcome, results: results.map(({ output: _output, ...rest }) => rest) },
        },
      ],
      ...(outcome === "fix" ? { continue: true } : {}),
    };
  });

  pi.registerCommand("verify", {
    description: "Run the configured project checks now (/verify status | on | off)",
    handler: async (args, ctx) => {
      const arg = args.trim().toLowerCase();
      const config = loadConfig((message) => ctx.ui.notify(message, "warning"));

      if (arg === "on" || arg === "off") {
        sessionEnabled = arg === "on";
        ctx.ui.notify(`verify-gate ${sessionEnabled ? "enabled" : "disabled"} for this session`, sessionEnabled ? "info" : "warning");
        return;
      }

      if (arg === "status") {
        const projects = Object.entries(config.projects).map(
          ([root, project]) => `  ${root}\n${project.checks.map((c) => `    ${c.name}: ${[c.command, ...(c.args ?? [])].join(" ")}`).join("\n")}`,
        );
        ctx.ui.notify(
          [
            `verify-gate: ${config.enabled && sessionEnabled ? "active" : "inactive"} (config: ${configPath}${existsSync(configPath) ? "" : ", missing"})`,
            `Fix rounds per request: ${config.maxFixRounds}`,
            "",
            projects.length ? `Projects:\n${projects.join("\n")}` : "No projects configured, so the gate does nothing.",
            "",
            `Changed and not yet verified: ${dirty.size ? [...dirty].join(", ") : "none"}`,
          ].join("\n"),
          "info",
        );
        return;
      }

      if (arg !== "" && arg !== "run") {
        ctx.ui.notify("Usage: /verify [run | status | on | off]", "error");
        return;
      }

      const cwdRoot = projectRootOf(resolve(ctx.cwd), config);
      const roots = dirty.size ? [...dirty].filter((root) => config.projects[root]) : cwdRoot ? [cwdRoot] : [];
      if (roots.length === 0) {
        ctx.ui.notify("verify-gate: no changed project and the current directory is not in a configured project", "info");
        return;
      }
      const results = await runChecks(roots, config, undefined, (text) => ctx.ui.setStatus("verify-gate", text));
      const failed = results.some((r) => !r.passed);
      if (!failed) for (const root of roots) dirty.delete(root);
      ctx.ui.notify(formatReport(results, "manual"), failed ? "error" : "info");
    },
  });
}
