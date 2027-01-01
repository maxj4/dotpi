/**
 * Rule engine for the dangerous-command guard.
 *
 * Design (see index.ts header for the full rationale):
 *   1. Commands are lexed into segments; rules match on argv0 position, never
 *      on raw text. Words inside quoted arguments, commit messages, grep
 *      patterns and filenames cannot trigger a rule.
 *   2. Payloads that *are* executed (sh -c "...", eval, $(...), heredocs fed to
 *      a shell) are recursively analyzed, so quoting cannot be used to smuggle
 *      a dangerous command past the guard.
 *   3. Rules are tiered:
 *        - "prompt"    : always ask (irreversible / wide blast radius)
 *        - "contained" : auto-allow when every target provably resolves inside
 *                        an allowed root, otherwise ask
 *   4. Anything the analyzer cannot parse degrades to asking, never to allowing.
 */

import { tmpdir, homedir } from "node:os";
import { existsSync } from "node:fs";
import { isAbsolute, resolve, sep, basename, dirname } from "node:path";
import { lex, segmentSource, type Segment, type Token } from "./lexer.ts";

export type Verdict = "allow" | "prompt" | "rewrite";

export interface Finding {
  ruleId: string;
  label: string;
  verdict: Verdict;
  /** Why it was allowed or why it needs confirmation. */
  detail: string;
  /**
   * Source text of the pipeline that triggered the finding (innermost payload for `sh -c`, `eval`,
   * `$(...)` and heredocs), so a confirmation can show the offending part of a long command.
   */
  source?: string;
}

/** Source of the whole `|` pipeline containing `segments[idx]`. */
function pipelineSource(command: string, segments: Segment[], idx: number): string {
  let first = idx;
  while (first > 0 && segments[first].connector === "|") first--;
  let last = idx;
  while (segments[last + 1]?.connector === "|") last++;
  return segmentSource(command, segments[first], segments[last]);
}

export interface AnalyzeOptions {
  cwd: string;
  /** Extra containment roots (PI_GUARD_ROOTS). */
  extraRoots?: string[];
  /**
   * Treat the session cwd and its repo as containment roots (PI_GUARD_CONTAIN_CWD=1).
   * Off by default: forced deletes need permission, except temp files/folders, so only temp dirs (and PI_GUARD_ROOTS) are silently deletable.
   */
  containCwd?: boolean;
  /**
   * Absolute paths this session created (verified absent before creation): deleting them, or anything
   * inside them, counts as temp cleanup (user rule: temp files/folders need no permission).
   */
  createdPaths?: string[];
  /** Out-param: analyze() appends the paths `mkdir`/`touch` segments would create (absent right now). */
  collectCreated?: string[];
  /** Internal: the whole command as pi runs it, for payloads analyzed recursively. */
  commandLine?: string;
}

export const RULE_LABELS = {
  sudo: { label: "Privilege escalation (sudo / su / doas / pkexec)", tier: "prompt" },
  disk: { label: "Low-level disk tool (mkfs / fdisk / parted / shred / wipefs)", tier: "prompt" },
  dd: { label: "Raw disk write (dd of=...)", tier: "prompt" },
  rm: { label: "Recursive or forced delete (rm)", tier: "contained" },
  chmod: { label: "World-writable permission change (chmod 777 / a+w / o+w)", tier: "contained" },
  chown: { label: "Ownership change to root", tier: "prompt" },
  "force-push": { label: "Git force-push", tier: "prompt" },
  "pipe-to-shell": { label: "Pipe-to-shell (curl|wget ... | sh)", tier: "prompt" },
  "secret-exfil": { label: "Environment/credentials piped to a network sink", tier: "prompt" },
  "secret-read": { label: "Reading private keys or cloud credentials", tier: "prompt" },
  "secret-print": { label: "Printing environment values that may contain secrets", tier: "prompt" },
  sql: { label: "Destructive SQL (DROP TABLE / DROP DATABASE / TRUNCATE TABLE)", tier: "prompt" },
  shutdown: { label: "System shutdown or reboot", tier: "prompt" },
  "git-discard": { label: "Git discards uncommitted work (reset --hard / clean -fd)", tier: "prompt" },
  "system-write": { label: "Write into a system directory", tier: "prompt" },
  "find-delete": { label: "Bulk delete via find", tier: "contained" },
  "self-kill": { label: "pkill -f / pgrep -f that also matches its own shell", tier: "rewrite" },
} satisfies Record<string, { label: string; tier: "prompt" | "contained" | "rewrite" }>;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Wrappers that are transparent: strip them and re-inspect what follows. */
const TRANSPARENT = new Set([
  "command",
  "nohup",
  "nice",
  "ionice",
  "stdbuf",
  "setsid",
  "time",
  "builtin",
  "exec",
  "proxychains",
  "watch",
]);

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash", "busybox"]);

/**
 * Reserved words that put the *next* word in command position. Without this,
 * `for ...; do rm -rf ~/x; done` or `{ sudo x; }` would hide the real argv0.
 */
const SHELL_KEYWORDS = new Set(["{", "}", "!", "if", "then", "elif", "else", "fi", "while", "until", "do", "done", "esac"]);

/** curl/wget flags whose value is a local download destination, not an upload. */
const DOWNLOAD_OUTPUT_FLAGS = new Set(["-o", "--output", "-O", "--output-document"]);
const NETWORK_SINKS = new Set([
  "curl",
  "wget",
  "nc",
  "ncat",
  "netcat",
  "socat",
  "ssh",
  "scp",
  "sftp",
  "mail",
  "mailx",
  "sendmail",
  "telnet",
  "http",
  "httpie",
]);
const ENV_DUMPERS = new Set(["env", "printenv", "export", "set", "declare"]);
const DB_CLIENTS = new Set([
  "psql",
  "mysql",
  "mariadb",
  "sqlite3",
  "sqlcmd",
  "mongo",
  "mongosh",
  "cockroach",
  "clickhouse-client",
  "prisma",
  "knex",
  "flyway",
  "liquibase",
  "sequelize",
]);
const READERS = new Set(["cat", "bat", "less", "more", "head", "tail", "xxd", "od", "strings", "cp", "install"]);

/** Directories where a write is a machine-level change, not a project change. */
const SYSTEM_DIRS = ["/etc", "/usr", "/bin", "/sbin", "/boot", "/lib", "/lib64", "/var/lib", "/proc", "/sys", "/dev"];

function isSystemPath(p: string): boolean {
  return SYSTEM_DIRS.some((d) => p === d || p.startsWith(d + "/"));
}

const SECRET_PATH = /(^|\/)\.(ssh|aws|gnupg|docker)(\/|$)|(^|\/)\.netrc$|id_(rsa|dsa|ecdsa|ed25519)(\.|$)|\.pem$|\.p12$|(^|\/)credentials$|(^|\/)kubeconfig$/i;

/** Never auto-allowed by containment, even inside a root. */
const PROTECTED_COMPONENTS = new Set([".git", ".ssh", ".aws", ".gnupg", ".pi"]);

/** Redirect targets that discard output and therefore cannot leak anything. */
const NULL_SINKS = /^\/dev\/(null|stdout|stderr|tty|fd\/\d+)$/;

/** Environment variable names that likely hold secrets. */
const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|AUTH|CREDENTIAL|PRIVATE|DSN|DATABASE_URL|COOKIE|SESSION)/i;

/** pi's own variables (PI_MODEL, PI_SESSION_FILE, ...): pi's system prompt tells the model to look at them. */
function isPiVariable(name: string): boolean {
  return /^PI_/.test(name) && !/(KEY|TOKEN|SECRET|PASS|AUTH|CREDENTIAL)/i.test(name);
}

/** `grep '^PI_'` and the like. Must be anchored: a bare `PI_` also matches `API_KEY`. */
const PI_VARIABLES_PATTERN = /^\^PI_\w*(\([\w|]+\))?\w*=?$/;

/** `grep` arguments that let nothing but pi's own variables through. */
function keepsOnlyPiVariables(grepArgs: string[]): boolean {
  const patterns = grepArgs.filter((a) => !a.startsWith("-"));
  return (
    patterns.length === 1 &&
    PI_VARIABLES_PATTERN.test(patterns[0]) &&
    grepArgs.every((a) => !a.startsWith("-") || /^-[Ehn]+$/.test(a)) &&
    Object.keys(process.env).every((name) => !name.startsWith("PI_") || isPiVariable(name))
  );
}

function commandArgs(seg: Segment | undefined): string[] {
  return seg ? effectiveArgv(seg).argv.slice(1).map((t) => t.value) : [];
}

function name0(token: string): string {
  return basename(token).toLowerCase();
}

function isFlag(t: Token): boolean {
  return t.value.startsWith("-") && t.value !== "-" && t.value !== "--";
}

/** Values of the non-flag (positional) tokens. */
function positionals(tokens: Token[]): string[] {
  return tokens.flatMap((t) => (isFlag(t) ? [] : [t.value]));
}

function isInside(child: string, root: string): boolean {
  return child !== root && child.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * Advance past option-ish tokens starting at `start`, honoring flags that
 * consume a separate value. Returns the index of the first non-option token.
 */
function skipOptions(tokens: Token[], start: number, valueFlags: string[], allowAssignments = false): number {
  let k = start;
  for (; k < tokens.length; ) {
    const v = tokens[k].value;
    if (valueFlags.includes(v)) {
      k += 2;
      continue;
    }
    if (v.startsWith("-")) {
      k += 1;
      continue;
    }
    if (allowAssignments && /^[A-Za-z_][A-Za-z0-9_]*=/.test(v)) {
      k += 1;
      continue;
    }
    break;
  }
  return k;
}

/** `NAME=value` in assignment position; the NAME part itself must be unquoted. */
function isAssignmentToken(t: Token): boolean {
  const m = /^[A-Za-z_][A-Za-z0-9_]*=/.exec(t.value);
  return m !== null && (t.quoteStart === -1 || t.quoteStart >= m[0].length);
}

/**
 * argv of a segment with leading `VAR=value` assignments and transparent
 * wrappers stripped. Returns the assignments separately so `X=$(mktemp -d)`
 * can be tracked for containment.
 */
export function effectiveArgv(seg: Segment): { argv: Token[]; assignments: [string, Token][]; viaXargs: boolean } {
  const assignments: [string, Token][] = [];
  let argv = [...seg.tokens];
  let viaXargs = false;

  for (;;) {
    // leading `VAR=value` assignments
    let a = 0;
    while (a < argv.length && isAssignmentToken(argv[a])) a += 1;
    for (const t of argv.slice(0, a)) {
      const eq = t.value.indexOf("=");
      assignments.push([t.value.slice(0, eq), { ...t, value: t.value.slice(eq + 1) }]);
    }
    argv = argv.slice(a);
    if (!argv.length) break;

    const head = name0(argv[0].value);
    if (!argv[0].quoted && SHELL_KEYWORDS.has(argv[0].value)) {
      argv = argv.slice(1);
      continue;
    }
    if (TRANSPARENT.has(head)) {
      argv = argv.slice(1);
      continue;
    }
    // `env [-i|-u NAME|VAR=val]... cmd` - transparent only when a command follows
    if (head === "env" && argv.length > 1) {
      const k = skipOptions(argv, 1, ["-u", "-S"], true);
      if (k < argv.length) {
        argv = argv.slice(k);
        continue;
      }
      break; // bare `env` / `env | grep` - leave for the exfil rule
    }
    // `timeout [opts] DURATION cmd`
    if (head === "timeout" && argv.length > 2) {
      const k = skipOptions(argv, 1, ["-s", "--signal", "-k", "--kill-after"]);
      if (k + 1 < argv.length) {
        argv = argv.slice(k + 1); // also drop DURATION
        continue;
      }
    }
    // `xargs [opts] cmd` - the trailing command is what actually runs
    if (head === "xargs" && argv.length > 1) {
      const k = skipOptions(argv, 1, ["-I", "-n", "-P", "-d", "-a"]);
      if (k < argv.length) {
        viaXargs = true;
        argv = argv.slice(k);
        continue;
      }
    }
    break;
  }
  return { argv, assignments, viaXargs };
}

// ---------------------------------------------------------------------------
// Containment
// ---------------------------------------------------------------------------

interface ContainmentState {
  roots: string[];
  cwd: string | null; // null => unknown (untrackable `cd`)
  vars: Map<string, string | null>; // var -> resolved dir, null => unknown
  /** Session-created paths (opts.createdPaths plus mkdir/touch earlier in this same command). */
  created: string[];
}

/** Walk up from `start` to the enclosing git worktree root, if any. */
function repoRoot(start: string): string | null {
  let dir = resolve(start);
  for (let i = 0; i < 12; i++) {
    if (existsSync(dir + sep + ".git")) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export function containmentRoots(opts: AnalyzeOptions): string[] {
  const roots = [resolve(tmpdir()), "/tmp"];
  const cwd = resolve(opts.cwd);
  const home = resolve(homedir());
  // A session rooted at $HOME or / must not turn the whole home dir into a
  // safe-to-delete zone.
  const add = (p: string | null) => {
    if (p && p !== home && p !== sep && !isInside(home, p)) roots.push(p);
  };
  if (opts.containCwd) {
    add(cwd);
    // When cwd is a subdirectory of a repo, the repo itself is still "the
    // workspace" - otherwise `cd packages/x && rm -rf ../../dist` would prompt.
    add(repoRoot(cwd));
  }
  for (const extra of opts.extraRoots ?? []) add(resolve(extra));
  return [...new Set(roots)];
}

/**
 * What creating `abs` newly adds to the filesystem: the topmost missing ancestor-or-self
 * (`mkdir -p a/b/c` with only `a` present creates `a/b`), or null when `abs` already exists.
 */
export function createdRoot(abs: string): string | null {
  if (existsSync(abs)) return null;
  let top = abs;
  for (let parent = dirname(top); parent !== top && !existsSync(parent); parent = dirname(top)) top = parent;
  return top === sep ? null : top;
}

/** Positional operands of mkdir/touch: flags dropped, plus the value of flags that take one. */
function creationOperands(cmd: string, args: Token[]): string[] {
  const valueFlags = cmd === "mkdir" ? ["-m", "--mode"] : ["-d", "-t", "-r", "--date", "--reference"];
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const v = args[i].value;
    if (valueFlags.includes(v)) i += 1;
    else if (!isFlag(args[i])) out.push(v);
  }
  return out;
}

/**
 * Record paths a segment creates, so a later cleanup of them counts as temp cleanup: mkdir/touch
 * operands, plus `>`/`>>` redirect and `tee` targets (when they do not exist yet).
 */
function collectCreations(c: SegmentContext, sink: string[]): void {
  if (c.viaXargs) return;
  const operands: string[] = [];
  if (c.cmd === "mkdir" || c.cmd === "touch") operands.push(...creationOperands(c.cmd, c.args));
  if (c.cmd === "tee") operands.push(...c.args.filter((a) => !isFlag(a)).map((a) => a.value));
  for (const r of c.seg.redirects) if ((r.op === ">" || r.op === ">>") && !NULL_SINKS.test(r.target)) operands.push(r.target);
  for (const raw of operands) {
    if (/[*?[\]{}~]/.test(raw)) continue; // only literal or tracked-variable targets
    const abs = resolveTarget(raw, c.state);
    const root = abs ? createdRoot(abs) : null;
    if (!root) continue;
    sink.push(root);
    c.state.created.push(root);
  }
}

/** Resolve a literal (unexpanded) path against a known cwd, or null. */
function resolveLiteralDir(value: string, cwd: string | null): string | null {
  if (isAbsolute(value)) return resolve(value);
  if (!cwd) return null;
  return resolve(cwd, value);
}

/** Resolve one rm/chmod target to an absolute path, or null when unknowable. */
function resolveTarget(raw: string, state: ContainmentState): string | null {
  let t = raw.trim();
  if (!t) return null;
  if (t.endsWith("/") && t.length > 1) t = t.slice(0, -1);
  if (t === "." || t === ".." || t === "/" || t === "~") return null;
  // A bare `*` names children of the cwd: provable only when the cwd is strictly inside a root
  // (or session-created); otherwise it stays unprovable, as before.
  if (t === "*") return state.cwd && targetContained(state.cwd, state) ? state.cwd : null;

  // Variable expansion: only vars we tracked to a concrete directory.
  // Handles $VAR, ${VAR}, ${VAR:-default} and a trailing path suffix.
  const varMatch = t.match(/^\$\{?([A-Za-z_][A-Za-z0-9_]*)(?::?[-=+][^}]*)?\}?(\/.*)?$/);
  if (varMatch) {
    const known = state.vars.get(varMatch[1]);
    if (varMatch[1] === "PWD" && state.cwd) return resolve(state.cwd, "." + (varMatch[2] ?? ""));
    if (!known) return null;
    return resolve(known, "." + (varMatch[2] ?? ""));
  }
  if (t.includes("$")) return null; // partial/unknown expansion
  if (t.startsWith("~")) return null; // home-relative: never auto-allow
  if (/[{}]/.test(t)) return null; // brace expansion can escape an apparently safe prefix

  // Globs: tolerate one only in the final path component.
  if (/[*?[\]]/.test(t)) {
    const parts = t.split("/");
    const last = parts.pop() ?? "";
    if (parts.some((p) => /[*?[\]]/.test(p))) return null;
    if (!last || /[*?[\]]/.test(last)) {
      // `rm -rf dist/*` is fine iff `dist` itself is strictly inside a root.
      return resolveLiteralDir(parts.join("/") || ".", state.cwd);
    }
  }

  if (isAbsolute(t)) return resolve(t);
  if (!state.cwd) return null;
  return resolve(state.cwd, t);
}

function targetContained(abs: string | null, state: ContainmentState, allowRootItself = false): boolean {
  if (!abs) return false;
  const inCreated = state.created.some((p) => abs === p || isInside(abs, p));
  if (!inCreated && !state.roots.some((r) => isInside(abs, r) || (allowRootItself && abs === r))) return false;
  if (abs.split(sep).some((c) => PROTECTED_COMPONENTS.has(c))) return false;
  return true;
}

/**
 * A glob such as `/tmp/pi-run-*` names children of `/tmp`, even though its
 * resolved containment anchor is `/tmp` itself. Allow that root-equality case
 * only when the final component contains a meaningful literal prefix/suffix.
 * Broad globs (`/tmp/*`, `/tmp/??`) and hidden paths remain intervention-worthy.
 */
function isSpecificLeafGlob(raw: string): boolean {
  if (raw.includes("$") || raw.startsWith("~")) return false;
  const parts = raw.replace(/\/$/, "").split("/");
  const leaf = parts.pop() ?? "";
  if (parts.some((p) => /[*?[\]]/.test(p)) || !/[*?[\]]/.test(leaf) || leaf.startsWith(".")) return false;
  const literal = leaf.replace(/\[[^\]]*\]/g, "").replace(/[*?]/g, "");
  return literal.length >= 2;
}

function rmTargetContained(raw: string, resolved: string, state: ContainmentState): boolean {
  if (targetContained(resolved, state)) return true;
  return isSpecificLeafGlob(raw) && targetContained(resolved, state, true);
}

// ---------------------------------------------------------------------------
// Analyzer
// ---------------------------------------------------------------------------

function findingFor(ruleId: string, verdict: Verdict, detail: string): Finding {
  const meta = RULE_LABELS[ruleId as keyof typeof RULE_LABELS];
  return { ruleId, label: meta?.label ?? ruleId, verdict, detail };
}

/** Everything a rule needs to judge one pipeline segment. */
interface SegmentContext {
  /** Lowercased basename of argv0, after wrappers were stripped. */
  cmd: string;
  /** argv after argv0. */
  args: Token[];
  argValues: string[];
  seg: Segment;
  segments: Segment[];
  idx: number;
  state: ContainmentState;
  /** True when argv was extracted from xargs and operands can arrive on stdin. */
  viaXargs: boolean;
  /** Analyze a payload that this segment will execute (sh -c, eval, heredoc). */
  recurse: (payload: string) => Finding[];
  /** The whole command as pi runs it. */
  commandLine: string;
  /** Inside a payload or `$(...)`. */
  nested: boolean;
  /**
   * Last command of the whole command line, which bash replaces itself with instead of starting a child process.
   * It doesn't do that inside a subshell or payload, with a redirect, or behind a prefix (`!`, `timeout 5`).
   */
  replacesShell: boolean;
}

/**
 * A rule returns `null` when the segment is none of its business (analysis
 * continues with the next rule), or an array of findings (possibly empty) when
 * it owns the segment and no further rule should run.
 */
type SegmentRule = (c: SegmentContext) => Finding[] | null;

function commandOf(seg: Segment | undefined): string {
  return seg ? name0(effectiveArgv(seg).argv[0]?.value ?? "") : "";
}

/** Command whose output is piped *into* this segment. */
function upstreamCommand(c: SegmentContext): string {
  return c.seg.connector === "|" ? commandOf(c.segments[c.idx - 1]) : "";
}

/** Command this segment pipes its output *into*. */
function downstreamCommand(c: SegmentContext): string {
  const next = c.segments[c.idx + 1];
  return next?.connector === "|" ? commandOf(next) : "";
}

/** Whether any later stage of this pipeline can send data off the machine. */
function pipesToNetwork(c: SegmentContext): boolean {
  for (let i = c.idx + 1; c.segments[i]?.connector === "|"; i++) if (NETWORK_SINKS.has(commandOf(c.segments[i]))) return true;
  return false;
}

// ---- individual rules ------------------------------------------------------

const ruleCd: SegmentRule = (c) => {
  if (c.cmd !== "cd") return null;
  const targets = c.args.filter((a) => !isFlag(a));
  c.state.cwd = targets.length === 1 ? resolveTarget(targets[0].value, c.state) : null;
  return [];
};

const ruleShellPayload: SegmentRule = (c) => {
  if (!SHELLS.has(c.cmd)) return null;
  const findings: Finding[] = [];
  // `-c`, and combined forms like `-lc` / `-ec` / `-euc`
  const ci = c.argValues.findIndex((a) => /^-[a-zA-Z]*c$/.test(a));
  if (ci !== -1 && c.argValues[ci + 1] !== undefined) findings.push(...c.recurse(c.argValues[ci + 1]));
  for (const body of c.seg.heredocs) findings.push(...c.recurse(body));

  const upstream = upstreamCommand(c);
  if (upstream === "curl" || upstream === "wget") {
    findings.push(findingFor("pipe-to-shell", "prompt", `piping ${upstream} output straight into ${c.cmd}`));
  }
  return findings;
};

const ruleEval: SegmentRule = (c) => (c.cmd === "eval" ? c.recurse(c.argValues.join(" ")) : null);

const rulePrivilegeEscalation: SegmentRule = (c) => {
  if (!/^(sudo|doas|su|pkexec)$/.test(c.cmd)) return null;
  return [findingFor("sudo", "prompt", `runs \`${c.argValues.slice(0, 4).join(" ") || c.cmd}\` as root`)];
};

const ruleDiskTool: SegmentRule = (c) => {
  if (!/^(mkfs(\..+)?|fdisk|sfdisk|cfdisk|parted|shred|wipefs|blkdiscard|mkswap)$/.test(c.cmd)) return null;
  return [findingFor("disk", "prompt", `low-level disk utility \`${c.cmd}\``)];
};

const ruleRawDiskWrite: SegmentRule = (c) => {
  if (c.cmd !== "dd") return null;
  const of = c.argValues.find((a) => a.startsWith("of="));
  return of ? [findingFor("dd", "prompt", `writes a raw image to ${of.slice(3)}`)] : [];
};

const rulePowerState: SegmentRule = (c) => {
  if (/^(shutdown|reboot|poweroff|halt)$/.test(c.cmd)) {
    return [findingFor("shutdown", "prompt", `\`${c.cmd}\` in command position`)];
  }
  if (c.cmd === "systemctl" && c.argValues.some((a) => /^(poweroff|reboot|halt|isolate)$/.test(a))) {
    return [findingFor("shutdown", "prompt", "systemctl power state change")];
  }
  return null;
};

const ruleRm: SegmentRule = (c) => {
  if (c.cmd !== "rm") return null;
  const recursiveOrForce = c.args
    .filter(isFlag)
    .some((f) => (f.value.startsWith("--") ? /^--(recursive|force)$/.test(f.value) : /[rRf]/.test(f.value.slice(1))));
  const targets = positionals(c.args);
  if (!recursiveOrForce) return [];
  if (c.viaXargs) {
    return [findingFor("rm", "rewrite", "xargs supplies delete targets dynamically; retry with explicit literal paths")];
  }
  if (!targets.length) return [];

  for (const target of targets) {
    const resolved = resolveTarget(target, c.state);
    if (!resolved) {
      return [
        findingFor(
          "rm",
          "rewrite",
          `target \`${target}\` cannot be proven safe; retry with a literal path or a variable assigned directly from mktemp/a literal`,
        ),
      ];
    }
    if (!rmTargetContained(target, resolved, c.state)) {
      const shown = resolved === target ? `\`${target}\`` : `\`${target}\` (= ${resolved})`;
      return [
        findingFor(
          "rm",
          "prompt",
          `target ${shown} is outside the allowed roots (${c.state.roots.join(", ")}) or protected`,
        ),
      ];
    }
  }

  return [findingFor("rm", "allow", `all targets contained in ${c.state.roots.join(", ")}`)];
};

const ruleChmod: SegmentRule = (c) => {
  if (c.cmd !== "chmod") return null;
  if (!c.argValues.some((a) => /^(0?777|a\+w|o\+w|ugo\+w)$/.test(a))) return [];
  const bad = positionals(c.args)
    .slice(1)
    .find((t) => !targetContained(resolveTarget(t, c.state), c.state));
  return [
    bad
      ? findingFor("chmod", "prompt", `world-writable on \`${bad}\` outside the workspace`)
      : findingFor("chmod", "allow", "world-writable inside the workspace only"),
  ];
};

const ruleChown: SegmentRule = (c) => {
  if (c.cmd !== "chown" || !c.argValues.some((a) => /^root(:|\.|$)/.test(a))) return null;
  return [findingFor("chown", "prompt", "changes ownership to root")];
};

const ruleGitDiscard: SegmentRule = (c) => {
  if (c.cmd !== "git") return null;
  if (c.argValues.includes("reset") && c.argValues.includes("--hard")) {
    return [findingFor("git-discard", "prompt", "discards all uncommitted changes irreversibly")];
  }
  if (c.argValues.includes("clean")) {
    const flags = c.argValues.filter((a) => a.startsWith("-")).join("");
    // Dry run only via clean's own `--dry-run` / `-n` (also in a cluster like `-nd`). Letters in
    // long options or values (`--exclude=node_modules`, `--no-optional-locks`) don't count, and
    // in `-e<pattern>` everything after `e` is the pattern.
    const cleanArgs = c.argValues.slice(c.argValues.indexOf("clean") + 1);
    const dryRun = cleanArgs.some(
      (a) => a === "--dry-run" || (/^-[a-zA-Z]/.test(a) && !a.startsWith("--") && a.slice(1).split("e")[0].includes("n")),
    );
    if (/[fdx]/.test(flags) && !dryRun) {
      return [findingFor("git-discard", "prompt", "deletes untracked/ignored files irreversibly")];
    }
    return [];
  }
  return null;
};

const ruleGitForcePush: SegmentRule = (c) => {
  if (c.cmd !== "git" || !c.argValues.includes("push")) return null;
  const lease = c.argValues.some(
    (a) => a === "--force-with-lease" || a.startsWith("--force-with-lease=") || a === "--force-if-includes",
  );
  // --force, -f or a short-flag cluster with f (-fu, -uf), or any +refspec (+feature, +HEAD, +a:b)
  const force = c.argValues.some((a) => a === "--force" || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(a) || (a.startsWith("+") && a.length > 1));
  if (!force && !lease) return [];

  const protectedRef = c.argValues.some((a) => /(^|[:/+])(main|master|develop|production|release[/-]?\S*)$/.test(a));
  if (lease && !protectedRef) return [findingFor("force-push", "allow", "--force-with-lease onto a non-protected ref")];
  if (!force && !protectedRef) return [];
  return [
    findingFor("force-push", "prompt", protectedRef ? "force-push touching a protected branch" : "unconditional force-push"),
  ];
};

/** Paths this segment writes to, via redirects or a writing utility. */
function writeTargetsOf(c: SegmentContext): string[] {
  const targets = c.seg.redirects.flatMap((r) => (r.op.startsWith(">") ? [r.target] : []));
  const positional = c.argValues.flatMap((a) => (a.startsWith("-") ? [] : [a]));

  if (/^(tee|sponge)$/.test(c.cmd)) targets.push(...positional);
  if (/^(cp|mv|install|ln|rsync)$/.test(c.cmd) && positional.length > 1) targets.push(positional.at(-1) as string);
  if (c.cmd === "sed" && c.argValues.some((a) => a.startsWith("-i"))) {
    targets.push(...positional.filter((a) => a.includes("/")).slice(1));
  }
  return targets;
}

const ruleSystemWrite: SegmentRule = (c) => {
  const sysWrite = writeTargetsOf(c).find((t) => {
    const abs = isAbsolute(t) ? resolve(t) : null;
    return abs !== null && isSystemPath(abs) && !NULL_SINKS.test(abs);
  });
  return sysWrite ? [findingFor("system-write", "prompt", `writes to ${sysWrite}, outside any project`)] : null;
};

const ruleEnvExfil: SegmentRule = (c) => {
  if (!ENV_DUMPERS.has(c.cmd)) return null;
  const findings: Finding[] = [];

  const sink = downstreamCommand(c);
  if (NETWORK_SINKS.has(sink)) findings.push(findingFor("secret-exfil", "prompt", `environment piped into \`${sink}\``));

  const outward = c.seg.redirects.find(
    (r) => r.op.startsWith(">") && !NULL_SINKS.test(r.target) && !targetContained(resolveTarget(r.target, c.state), c.state),
  );
  if (outward) findings.push(findingFor("secret-exfil", "prompt", `environment written to ${outward.target}`));
  if (findings.length) return findings;

  // Rule: never print secret values into the transcript. A full dump
  // (`env`, `printenv`, bare `export`/`set`/`declare -p`) or `printenv` of a
  // secret-looking name prompts unless stdout goes to a null sink or into a
  // filter that keeps only names/counts.
  const silenced = c.seg.redirects.some((r) => /^1?>{1,2}$/.test(r.op) && r.target === "/dev/null");
  const namesOnly = /^(wc|cut)$/.test(sink) || (sink === "grep" && /\s-(c|q)\b/.test(" " + commandArgs(c.segments[c.idx + 1]).join(" ")));
  const piOnly = sink === "grep" && keepsOnlyPiVariables(commandArgs(c.segments[c.idx + 1])) && !pipesToNetwork(c);
  if (silenced || namesOnly || piOnly) return findings;
  const operands = c.argValues.filter((a) => !a.startsWith("-"));
  let dump = false;
  if (c.cmd === "printenv") dump = operands.length === 0 || operands.some((n) => SECRET_NAME.test(n) && !isPiVariable(n));
  else if (c.cmd === "env") dump = operands.length === 0;
  else if (c.cmd === "export" || c.cmd === "declare") dump = operands.length === 0 && c.argValues.every((a) => /^-[px]+$/.test(a));
  else if (c.cmd === "set") dump = c.argValues.length === 0;
  if (dump) findings.push(findingFor("secret-print", "prompt", `\`${[c.cmd, ...c.argValues].join(" ")}\` may print secret values into the transcript`));
  return findings;
};

const ruleSecretRead: SegmentRule = (c) => {
  if (!READERS.has(c.cmd) && !NETWORK_SINKS.has(c.cmd)) return null;
  const secret = c.argValues.find(
    (a, i) =>
      SECRET_PATH.test(a) &&
      !/^[a-z][a-z0-9+.-]*:\/\//i.test(a) && // a URL is a remote source, not a local secret      // `curl -o ca.pem` downloads a file; it does not send one
      !(NETWORK_SINKS.has(c.cmd) && (DOWNLOAD_OUTPUT_FLAGS.has(c.argValues[i - 1]) || /^--output(-document)?=/.test(a))),
  );
  if (!secret) return [];
  const leavesMachine = NETWORK_SINKS.has(c.cmd) || NETWORK_SINKS.has(downstreamCommand(c));
  return [
    findingFor(
      "secret-read",
      "prompt",
      leavesMachine ? `credential file ${secret} sent over the network` : `reads credential file ${secret} into the transcript`,
    ),
  ];
};

const ruleFindDelete: SegmentRule = (c) => {
  if (c.cmd !== "find") return null;
  const deletes =
    c.argValues.includes("-delete") ||
    c.argValues.some((a, i) => a === "-exec" && /^(rm|shred)$/.test(name0(c.argValues[i + 1] ?? "")));
  if (!deletes) return [];

  const firstFlag = c.args.findIndex((x) => x.value.startsWith("-"));
  const searchRoots = (firstFlag === -1 ? c.args : c.args.slice(0, firstFlag)).map((a) => a.value);
  // A search root *equal to* a containment root is fine here: unlike `rm`,
  // find only deletes what its filters match beneath that root.
  const bad = (searchRoots.length ? searchRoots : ["."]).find(
    (t) => !targetContained(t === "." && c.state.cwd ? c.state.cwd : resolveTarget(t, c.state), c.state, true),
  );
  return [
    bad
      ? findingFor("find-delete", "prompt", `find ... -delete rooted at \`${bad}\`, outside the workspace`)
      : findingFor("find-delete", "allow", "find ... -delete confined to the workspace"),
  ];
};

const ruleDestructiveSql: SegmentRule = (c) => {
  const isDbCall = DB_CLIENTS.has(c.cmd) || c.argValues.some((a) => a.endsWith(".sql"));
  if (!isDbCall) return null;
  const sqlText = [...c.argValues, ...c.seg.heredocs].join(" ");
  return /\b(drop\s+(table|database|schema)|truncate\s+table)\b/i.test(sqlText)
    ? [findingFor("sql", "prompt", "destructive DDL against a database")]
    : [];
};

/** pkill/pgrep options whose value is the next argument. */
const PROCESS_VALUE_FLAGS = new Set(["-d", "-F", "-G", "-g", "-O", "-P", "-r", "-s", "-t", "-U", "-u", "--signal"]);

/** `pkill -f` / `pgrep -f` pattern and matching flags, or null when there is none to judge statically. */
function fullMatchPattern(args: Token[]): { pattern: string; exact: boolean; ignoreCase: boolean } | null {
  let flags = "";
  const patterns: Token[] = [];
  for (let i = 0; i < args.length; i++) {
    const v = args[i].value;
    if (PROCESS_VALUE_FLAGS.has(v)) i += 1;
    else if (v === "--full") flags += "f";
    else if (v === "--exact") flags += "x";
    else if (v === "--ignore-case") flags += "i";
    else if (v === "--ignore-ancestors") flags += "A";
    else if (!v.startsWith("-")) patterns.push(args[i]);
    else if (/^-[A-Za-z]+$/.test(v) && !/^-[A-Z]{2,}$/.test(v)) flags += v.slice(1); // not -TERM, -KILL, -9
  }
  // -A leaves out the shell itself, -v turns the match around
  if (!flags.includes("f") || /[Av]/.test(flags) || patterns.length !== 1 || patterns[0].expanded) return null;
  return { pattern: patterns[0].value, exact: flags.includes("x"), ignoreCase: flags.includes("i") };
}

/** `kill $(pgrep ...)`, `for p in $(pgrep ...); do kill $p`, `pgrep ... | xargs kill`; not when it skips itself (`$$`). */
function feedsKill(c: SegmentContext): boolean {
  if (downstreamCommand(c) === "kill") return true;
  return c.nested && /\bkill\b/.test(c.commandLine) && !c.commandLine.includes("$$");
}

/**
 * pi runs a command as `bash -c "<command>"`, so a `pkill -f` pattern written in the command matches that shell
 * too: it dies, and the rest never runs (exit 143, often without any output). A plain `pkill -f` at the very end is
 * harmless, because bash has replaced itself with it by then. `kill $(pgrep -f ...)` always hits the shell.
 * Not covered: a pattern in a variable (`V=vite; pkill -f "$V"`).
 */
const ruleSelfKill: SegmentRule = (c) => {
  if (c.cmd !== "pkill" && !(c.cmd === "pgrep" && feedsKill(c))) return null;
  const match = fullMatchPattern(c.args);
  if (!match || (c.cmd === "pkill" && c.replacesShell)) return [];

  const { pattern, exact, ignoreCase } = match;
  const hitsShell = (text: string, commandLine: string) => {
    const shell = `bash -c ${commandLine}`;
    try {
      return new RegExp(exact ? `^(?:${text})$` : text, ignoreCase ? "i" : "").test(shell);
    } catch {
      return shell.includes(text);
    }
  };
  if (!hitsShell(pattern, c.commandLine)) return [];

  // `[n]ext-server` matches the same processes, but not its own text. That only helps while the plain text
  // isn't somewhere else in the command too, for example to start the server again.
  const bracketed = pattern.replace(/(^|\|)(\W*)(\w)/g, "$1$2[$3]");
  const helps = /^[\w ./:=|@,-]+$/.test(pattern) && !hitsShell(bracketed, c.commandLine.replace(pattern, () => bracketed));
  return [
    findingFor(
      "self-kill",
      "rewrite",
      `\`${c.cmd} -f\` with "${pattern}" also matches the shell that runs this command and would kill it. ` +
        (helps ? `Use the pattern '${bracketed}'.` : `Run \`pkill -f '${pattern}'\` as a command of its own first.`),
    ),
  ];
};

/** Last resort: a heredoc handed to an interpreter still executes. */
const ruleHeredocPayload: SegmentRule = (c) => {
  if (!c.seg.heredocs.length || (!SHELLS.has(c.cmd) && !DB_CLIENTS.has(c.cmd))) return null;
  return c.seg.heredocs.flatMap((body) => c.recurse(body));
};

/** Evaluated in order; the first rule that claims the segment wins. */
const SEGMENT_RULES: SegmentRule[] = [
  ruleCd,
  ruleShellPayload,
  ruleEval,
  rulePrivilegeEscalation,
  ruleDiskTool,
  ruleRawDiskWrite,
  rulePowerState,
  ruleRm,
  ruleChmod,
  ruleChown,
  ruleGitDiscard,
  ruleGitForcePush,
  ruleSystemWrite,
  ruleEnvExfil,
  ruleSecretRead,
  ruleFindDelete,
  ruleDestructiveSql,
  ruleSelfKill,
  ruleHeredocPayload,
];

const SHELL_PATH_EXPANSION = /[*?[\]{}]/;

/** Resolve the output location of a statically analyzable mktemp call. */
function resolveMktempAssignment(value: string, state: ContainmentState): string | null | undefined {
  const match = value.match(/^\$\(([\s\S]*)\)$/);
  if (!match) return undefined;
  const segments = lex(match[1]);
  if (segments.length !== 1) return null;
  const { argv, viaXargs } = effectiveArgv(segments[0]);
  if (viaXargs || name0(argv[0]?.value ?? "") !== "mktemp") return undefined;

  const args = argv.slice(1);
  if (args.some((arg) => arg.expanded || SHELL_PATH_EXPANSION.test(arg.value))) return null;

  let base: string | null = null;
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const value = args[i].value;
    if (/^-[dqu]+$/.test(value)) continue;
    if (value === "-t" || value === "--tmpdir") {
      base = resolve(tmpdir());
      continue;
    }
    if (value === "-p") {
      const directory = args[i + 1]?.value;
      if (!directory) return null;
      base = resolveLiteralDir(directory, state.cwd);
      i += 1;
      continue;
    }
    if (value.startsWith("--tmpdir=")) {
      base = resolveLiteralDir(value.slice("--tmpdir=".length), state.cwd);
      continue;
    }
    if (value === "--suffix") {
      if (args[i + 1] === undefined) return null;
      i += 1;
      continue;
    }
    if (value.startsWith("--suffix=")) continue;
    if (value.startsWith("-")) return null;
    positionals.push(value);
  }

  if (positionals.length > 1) return null;
  const template = positionals[0];
  if (!template) return resolve(base ?? tmpdir(), "__mktemp__");
  if (isAbsolute(template)) return resolve(template);
  const directory = base ?? state.cwd;
  return directory ? resolve(directory, template) : null;
}

/**
 * Record assignment-only `X=$(mktemp ...)` / `X=/literal/path` commands so a
 * later `rm -rf "$X"` can be resolved. Dynamic expansion remains unknown and
 * is blocked for rewrite rather than guessed safe.
 */
function trackAssignments(assignments: [string, Token][], state: ContainmentState): void {
  for (const [key, tok] of assignments) {
    const mktempPath = resolveMktempAssignment(tok.value, state);
    if (mktempPath !== undefined) {
      state.vars.set(key, mktempPath);
    } else if (
      !tok.expanded &&
      tok.value &&
      !tok.value.includes("$") &&
      !SHELL_PATH_EXPANSION.test(tok.value)
    ) {
      state.vars.set(key, resolveLiteralDir(tok.value, state.cwd));
    } else {
      state.vars.set(key, null);
    }
  }
}

export function analyze(command: string, options: AnalyzeOptions, depth = 0): Finding[] {
  if (depth > 4) return [findingFor("sudo", "prompt", "command nesting too deep to analyze")];

  const commandLine = options.commandLine ?? command;
  const opts: AnalyzeOptions = { ...options, commandLine };
  const segments = lex(command);
  const state: ContainmentState = { roots: containmentRoots(opts), cwd: resolve(opts.cwd), vars: new Map(), created: [...(opts.createdPaths ?? [])] };
  const findings: Finding[] = [];
  // `( ... )` runs in a subshell: its `cd`s and assignments do not leak out.
  const scopes: { cwd: string | null; vars: Map<string, string | null> }[] = [];

  segments.forEach((seg, idx) => {
    while (scopes.length < seg.depth) scopes.push({ cwd: state.cwd, vars: new Map(state.vars) });
    while (scopes.length > seg.depth) {
      const outer = scopes.pop();
      if (outer) {
        state.cwd = outer.cwd;
        state.vars = outer.vars;
      }
    }
    const { argv, assignments, viaXargs } = effectiveArgv(seg);

    // Command substitutions run before the segment itself does.
    for (const sub of seg.substitutions) findings.push(...analyze(sub, opts, depth + 1));
    // Only assignment-only commands persist in shell state. `X=value cmd`
    // scopes X to cmd and must not overwrite the value seen by later segments.
    if (!argv.length) {
      trackAssignments(assignments, state);
      return;
    }

    const args = argv.slice(1);
    const c: SegmentContext = {
      cmd: name0(argv[0].value),
      args,
      argValues: args.map((a) => a.value),
      seg,
      segments,
      idx,
      state,
      viaXargs,
      recurse: (payload: string) => analyze(payload, opts, depth + 1),
      commandLine,
      nested: depth > 0,
      replacesShell:
        depth === 0 && seg.depth === 0 && idx === segments.length - 1 && !seg.redirects.length && argv.length === seg.tokens.length,
    };

    if (opts.collectCreated) collectCreations(c, opts.collectCreated);

    for (const rule of SEGMENT_RULES) {
      const result = rule(c);
      if (result) {
        // Findings from a recursed payload keep their (more precise) inner source.
        for (const f of result) f.source ??= pipelineSource(command, segments, idx);
        findings.push(...result);
        return;
      }
    }
  });

  return findings;
}

/**
 * Single intervention for a command. Rewrite-required findings win over
 * approval prompts: an opaque delete must be made provable before any other
 * risky operation in the same compound command can be approved.
 */
export function inspect(command: string, opts: AnalyzeOptions): Finding | null {
  const findings = analyze(command, opts);
  return findings.find((f) => f.verdict === "rewrite") ?? findings.find((f) => f.verdict === "prompt") ?? null;
}

/** Normalized key used for session-scoped approvals. */
export function approvalKey(command: string): string {
  return command.trim().replace(/\s+/g, " ");
}
