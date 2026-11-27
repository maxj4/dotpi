/**
 * Derived from pi (https://github.com/earendil-works/pi), examples/extensions/protected-paths.ts.
 * Copyright (c) 2026 Earendil Inc. Licensed under the MIT License;
 * see THIRD_PARTY_NOTICES.md in the repository root.
 * Changes: largely rewritten (secret files, legal pages, bash analysis, env_keys tool).
 */

/**
 * Protected Paths Extension
 *
 * Enforces two rules at the harness level instead of relying on the model:
 *
 *   Secrets: secret files are never read into the conversation.
 *     - read / grep on a secret file      -> always blocked (use the env_keys tool instead)
 *     - write / edit on a secret file     -> asks for confirmation (blocked without UI)
 *     - bash mentioning a .env file or pi's auth.json -> asks for confirmation (blocked without UI)
 *     - bash with an unquoted glob matching .env files (`cat .env*`, `head .*`) -> asks
 *     - bash recursive searches that would read .env content -> asks, but only if a search root
 *       actually contains a .env* file (bounded walk, skips node_modules/.git/build dirs):
 *       grep -r/-R/--recursive, rg --hidden/-./-uu, git grep --no-index / --untracked
 *       --no-exclude-standard. Exempt: list/count/quiet modes (-l, -L, -c, -q, rg --files) and an
 *       explicit exclusion (`--exclude=.env*`, `-g '!.env*'`).
 *
 *   Legal pages: legal page content is not changed without explicit approval.
 *     - write / edit on a legal page file -> asks for confirmation (blocked without UI)
 *     - bash writing a legal page file -> same confirmation: sed/perl/ruby -i and awk -i inplace
 *       on existing files, mv/rm/unlink/shred/truncate/tee operands, cp/install/rsync/ln
 *       destination, dd of=, and > / >> / &> redirections
 *     - reading legal pages is always allowed
 *
 * Tool:
 *   env_keys — lists the variable names in a .env file and whether each is set, never the values.
 *
 * Command:
 *   /protected-paths — show the active rules
 *
 * Bash commands are parsed with the dangerous-command-guard lexer, so chains, `bash -c "…"`,
 * `eval`, heredocs to shells and `$(…)` are inspected too.
 *
 * Known limits (pattern-based, not a sandbox): scripts/programs that read or write files themselves
 * (node -e, python, make, npm scripts), `find -exec`, `xargs` fed from file lists, `cd` to a
 * non-literal directory (`cd "$d"`, `cd -`, `pushd`) followed by relative paths, git aliases, variables holding paths,
 * .env files inside skipped dirs (node_modules, .git, dist, …) or created later in the same
 * command, and search roots too large to walk (those prompt conservatively).
 */

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { effectiveArgv } from "./dangerous-command-guard/analysis.ts";
import { lex, type Segment, type Token } from "./dangerous-command-guard/lexer.ts";
import { agentDir } from "./_shared/agent-dir.ts";

export type PathClass = "secret" | "legal" | undefined;

// ---------------------------------------------------------------------------
// Rules (pure functions, exported for tests)
// ---------------------------------------------------------------------------

/** .env, .env.local, .env.production, ... but not the committed templates. */
export function isEnvFileName(name: string): boolean {
  if (!/^\.env(\.[^/]+)?$/.test(name)) return false;
  return !/\.(example|sample|template)$/i.test(name);
}

function isSecretPath(absPath: string, home: string): boolean {
  const name = basename(absPath);
  if (isEnvFileName(name)) return true;
  if (name === "auth.json" && (absPath === resolve(home, ".pi/agent/auth.json") || absPath === resolve(agentDir(home), "auth.json"))) return true;
  if (name === ".netrc") return true;
  if (absPath.endsWith(`${sep}.aws${sep}credentials`)) return true;
  if (absPath.includes(`${sep}.ssh${sep}`)) {
    // Public material in ~/.ssh is fine; everything else there is treated as a private key.
    return !/(\.pub$|^known_hosts|^config$|^authorized_keys$)/.test(name);
  }
  return false;
}

const LEGAL_WORDS = ["agb", "datenschutz", "dsgvo", "impressum", "widerruf", "privacy", "imprint", "legal"];
/** Long, unambiguous words: any name starting with them counts (`datenschutzerklaerung`, `privacypolicy`). */
const LEGAL_PREFIX_WORDS = new Set(["datenschutz", "dsgvo", "impressum", "widerruf", "privacy", "imprint"]);

/**
 * True for `agb`, `agb-v1`, `legal_docs`, `LegalPage`, `datenschutzerklaerung`, `widerrufsbelehrung`;
 * false for `agbar` or `legalize` (short words need a word boundary: end, `-`, `_` or a capital).
 */
function isLegalStem(stem: string): boolean {
  const lower = stem.toLowerCase();
  return LEGAL_WORDS.some((word) => {
    if (!lower.startsWith(word)) return false;
    if (LEGAL_PREFIX_WORDS.has(word)) return true;
    const next = stem[word.length];
    return next === undefined || next === "-" || next === "_" || (next >= "A" && next <= "Z");
  });
}

/**
 * Directory the legal check is relative to: the nearest ancestor with a `.git`, else $HOME if the
 * path is under it, else "/". Folders above the project (`~/legal-tools/app/…`) don't count.
 */
function legalBase(absPath: string, home: string): string {
  for (let dir = dirname(absPath); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dir === home || dir === dirname(dir)) break;
  }
  const rel = relative(home, absPath);
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? home : sep;
}

function isLegalPath(absPath: string, home: string): boolean {
  const segments = relative(legalBase(absPath, home), absPath).split(sep).filter(Boolean);
  // Markdown plans and notes about legal texts in docs/ are not the legal texts themselves;
  // a published docs/impressum.html (GitHub Pages) is.
  if (segments.slice(0, -1).includes("docs") && /\.mdx?$/i.test(absPath)) return false;
  return segments.some((segment) => isLegalStem(segment.split(".")[0]));
}

export function classifyPath(absPath: string, home: string = homedir()): PathClass {
  if (isSecretPath(absPath, home)) return "secret";
  if (isLegalPath(absPath, home)) return "legal";
  return undefined;
}

/** Resolve a tool path argument the way the built-in tools do (leading @, ~, relative to cwd). */
export function resolveToolPath(raw: string, cwd: string, home: string = homedir()): string {
  let p = raw.startsWith("@") ? raw.slice(1) : raw;
  if (p === "~") p = home;
  else if (p.startsWith("~/")) p = resolve(home, p.slice(2));
  return resolve(cwd, p);
}

/** Secret file references in a bash command: .env files and pi's auth.json. */
export function bashSecretRefs(command: string): string[] {
  const refs: string[] = [];
  const envToken = /(?:^|[\s"'`=(<>:/])(\.env(?:\.[A-Za-z0-9_.-]+)?)(?=$|[\s"'`;|&)<>])/g;
  for (const match of command.matchAll(envToken)) {
    if (isEnvFileName(match[1])) refs.push(match[1]);
  }
  if (/\.pi\/agent\/auth\.json\b/.test(command)) refs.push(".pi/agent/auth.json");
  else if (process.env.PI_CODING_AGENT_DIR && command.includes(`${agentDir()}/auth.json`)) refs.push(`${agentDir()}/auth.json`);
  // Unquoted globs that the shell would expand to .env files (`cat .env*`, `head apps/*/.e*`).
  forEachSegment(command, (argv) => {
    for (const t of argv) if (!t.quoted && isEnvGlob(t.value)) refs.push(t.value);
  });
  return [...new Set(refs)];
}

// ---------------------------------------------------------------------------
// Structural bash inspection (lexer from dangerous-command-guard)
// ---------------------------------------------------------------------------

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash", "busybox"]);

/** Visit every simple command, including `$(…)`, `sh -c "…"`, `eval …` and heredocs fed to shells. */
function forEachSegment(command: string, visit: (argv: Token[], seg: Segment, depth: number) => void, depth = 0): void {
  if (depth > 4) return;
  let segments: Segment[];
  try {
    segments = lex(command);
  } catch {
    return;
  }
  for (const seg of segments) {
    for (const sub of seg.substitutions) forEachSegment(sub, visit, depth + 1);
    const { argv } = effectiveArgv(seg);
    visit(argv, seg, depth);
    if (!argv.length) continue;
    const name = cmdName(argv[0]);
    const args = argv.slice(1).map((t) => t.value);
    if (SHELLS.has(name)) {
      const flag = args.findIndex((a) => /^-[a-zA-Z]*c$/.test(a));
      if (flag !== -1 && args[flag + 1] !== undefined) forEachSegment(args[flag + 1], visit, depth + 1);
      for (const heredoc of seg.heredocs) forEachSegment(heredoc, visit, depth + 1);
    } else if (name === "eval") {
      forEachSegment(args.join(" "), visit, depth + 1);
    }
  }
}

/**
 * Follows literal `cd <dir>` so relative paths resolve where the command really runs
 * (`cd repo && grep -r .` searches repo, not the session cwd). Returns, per visited segment,
 * every directory it may run in. Narrowing only holds while the top level is a plain `&&`
 * chain; after any other connector or subshell boundary every directory seen so far stays
 * possible, and nested code ($(...), sh -c, eval) gets all of them too. A cd target that
 * can't be resolved statically ($VAR, globs, `cd -`) leaves the candidates unchanged.
 */
function cwdTracker(cwd: string, home: string): (argv: Token[], seg: Segment, depth: number) => string[] {
  const seen = new Set([cwd]);
  let possible = [cwd];
  let narrowing = true;
  return (argv, seg, depth) => {
    if (depth > 0) return [...seen];
    if (seg.connector !== null && seg.connector !== "&&") narrowing = false;
    if (seg.depth !== 0) narrowing = false;
    if (!narrowing) possible = [...seen];
    const current = possible;
    if (argv.length && cmdName(argv[0]) === "cd") {
      const targets = argv.slice(1).filter((t) => t.value === "-" || !t.value.startsWith("-"));
      const t = targets[0];
      const raw = targets.length === 0 ? "~" : targets.length === 1 && !t.expanded && t.value !== "-" && !/[*?[]/.test(t.value) ? t.value : undefined;
      if (raw !== undefined) {
        const next = current.map((c) => resolveToolPath(raw, c, home));
        for (const p of next) seen.add(p);
        possible = narrowing ? next : [...seen];
      }
    }
    return current;
  };
}

function cmdName(token: Token | undefined): string {
  return basename(token?.value ?? "").toLowerCase();
}

/** Shell glob -> anchored RegExp (`*`, `?`, `[…]`; no extglob). */
function globRegex(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i];
    if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else if (c === "[") {
      const end = glob.indexOf("]", i + 2);
      if (end === -1) re += "\\[";
      else {
        re += `[${glob.slice(i + 1, end).replace(/^!/, "^").replace(/\\/g, "\\\\")}]`;
        i = end;
      }
    } else re += c.replace(/[.+^${}()|\\/]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

const hasGlob = (s: string) => /[*?[]/.test(s);
/** True if `pattern` (a glob) would match a typical .env file name. */
const globMatchesEnv = (pattern: string) => [".env", ".env.local", ".env.production"].some((n) => globRegex(pattern).test(n));
/** Unquoted arg whose last path part is a glob that expands to .env files (leading dot must be literal). */
function isEnvGlob(arg: string): boolean {
  const last = arg.split("/").at(-1) ?? "";
  return hasGlob(last) && last.startsWith(".") && globMatchesEnv(last);
}

const WALK_SKIP = new Set([
  "node_modules", ".git", ".next", ".nuxt", ".svelte-kit", ".turbo", ".vercel", ".cache",
  "dist", "build", "out", "coverage", "target", ".venv", "venv", "__pycache__",
]);
const WALK_MAX_DIRS = 3000;
const WALK_MAX_DEPTH = 8;

/**
 * First .env* file under `root` (relative path), or "(too large to check)" when the bounded walk
 * gives up, or null. Root may be a file.
 */
export function findEnvFile(root: string): string | null {
  let st;
  try {
    st = statSync(root);
  } catch {
    return null;
  }
  if (!st.isDirectory()) return isEnvFileName(basename(root)) ? basename(root) : null;
  const queue: [string, number][] = [[root, 0]];
  let seen = 0;
  while (queue.length) {
    const [dir, depth] = queue.shift() as [string, number];
    if (++seen > WALK_MAX_DIRS) return "(too large to check)";
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = resolve(dir, e.name);
      if (e.isFile() && isEnvFileName(e.name)) return relative(root, p) || e.name;
      if (e.isDirectory() && !WALK_SKIP.has(e.name)) {
        if (depth + 1 > WALK_MAX_DEPTH) return "(too large to check)";
        queue.push([p, depth + 1]);
      }
    }
  }
  return null;
}

interface ArgSpec {
  /** Short options that take a value (`-e PATTERN`, `-A3`). */
  shortValue: string;
  /** Long options that take a separate value when written without `=`. */
  longValue: Set<string>;
}

interface ParsedArgs {
  shorts: string[]; // short flag letters, clusters expanded
  longs: Map<string, string | true>;
  values: [string, string][]; // [option, value] for value-taking options
  positionals: string[];
}

function parseArgs(args: string[], spec: ArgSpec): ParsedArgs {
  const out: ParsedArgs = { shorts: [], longs: new Map(), values: [], positionals: [] };
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === "--") {
      out.positionals.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq === -1 ? a : a.slice(0, eq);
      let value: string | true = eq === -1 ? true : a.slice(eq + 1);
      if (value === true && spec.longValue.has(name) && i + 1 < args.length) value = args[++i];
      out.longs.set(name, value);
      if (value !== true) out.values.push([name, value]);
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      for (let k = 1; k < a.length; k += 1) {
        const f = a[k];
        out.shorts.push(f);
        if (spec.shortValue.includes(f)) {
          const value = k + 1 < a.length ? a.slice(k + 1) : args[++i] ?? "";
          out.values.push([`-${f}`, value]);
          break;
        }
      }
      continue;
    }
    out.positionals.push(a);
  }
  return out;
}

const GREP_SPEC: ArgSpec = {
  shortValue: "efmABCdD",
  longValue: new Set(["--regexp", "--file", "--max-count", "--after-context", "--before-context", "--context", "--directories", "--devices", "--label", "--color", "--colour"]),
};
const RG_SPEC: ArgSpec = {
  shortValue: "efgtTmABCjMEr",
  longValue: new Set([
    "--regexp", "--file", "--glob", "--iglob", "--type", "--type-not", "--max-count", "--after-context",
    "--before-context", "--context", "--threads", "--max-columns", "--encoding", "--replace", "--max-depth",
    "--max-filesize", "--sort", "--sortr", "--colors", "--color", "--pre", "--pre-glob", "--type-add",
    "--ignore-file", "--path-separator", "--context-separator", "--field-match-separator", "--engine",
  ]),
};

/** Search roots: positionals after the pattern (unless -e/-f supplied it), default ".". */
function searchRoots(p: ParsedArgs): string[] {
  const patternGiven = p.values.some(([o]) => ["-e", "-f", "--regexp", "--file"].includes(o));
  const roots = patternGiven ? p.positionals : p.positionals.slice(1);
  return roots.length ? roots : ["."];
}

/**
 * Recursive searches whose output can contain .env content. Returns a description per offending
 * search root ("grep -r over . (contains apps/web/.env.local)"); never file contents.
 */
export function bashSweepRefs(command: string, cwd: string, home: string = homedir()): string[] {
  const refs: string[] = [];
  const cwdsFor = cwdTracker(cwd, home);
  let cwds = [cwd];
  const check = (tool: string, roots: string[]) => {
    for (const dir of cwds) {
      for (const root of roots) {
        const found = findEnvFile(resolveToolPath(root, dir, home));
        if (found) refs.push(`${tool} over ${root} (contains ${found})`);
      }
    }
  };

  forEachSegment(command, (argv, seg, depth) => {
    cwds = cwdsFor(argv, seg, depth);
    const name = cmdName(argv[0]);
    const args = argv.slice(1).map((t) => t.value);

    if (name === "grep" || name === "egrep" || name === "fgrep") {
      const p = parseArgs(args, GREP_SPEC);
      const recursive =
        p.shorts.some((f) => f === "r" || f === "R") ||
        p.longs.has("--recursive") || p.longs.has("--dereference-recursive") ||
        p.values.some(([o, v]) => (o === "-d" || o === "--directories") && v === "recurse");
      if (!recursive) return;
      if (p.shorts.some((f) => "lLcq".includes(f)) || ["--files-with-matches", "--files-without-match", "--count", "--quiet", "--silent"].some((o) => p.longs.has(o))) return;
      const excluded = p.values.some(([o, v]) => o === "--exclude" && globMatchesEnv(v));
      if (!excluded) check(`${name} -r`, searchRoots(p));
      return;
    }

    if (name === "rg") {
      const p = parseArgs(args, RG_SPEC);
      const hidden = p.longs.has("--hidden") || p.shorts.includes(".") || p.shorts.filter((f) => f === "u").length >= 2;
      if (!hidden) return; // rg skips dotfiles (and so .env*) by default
      if (p.shorts.some((f) => "lcq".includes(f)) || ["--files", "--files-with-matches", "--files-without-match", "--count", "--count-matches", "--quiet"].some((o) => p.longs.has(o))) return;
      const excluded = p.values.some(([o, v]) => (o === "-g" || o === "--glob" || o === "--iglob") && v.startsWith("!") && globMatchesEnv(v.slice(1)));
      if (!excluded) check("rg --hidden", searchRoots(p));
      return;
    }

    if (name === "git") {
      let i = 0; // skip global options (`-C dir`, `-c k=v`, `--no-pager`, ...)
      while (i < args.length && args[i].startsWith("-")) i += args[i] === "-C" || args[i] === "-c" ? 2 : 1;
      if (args[i] !== "grep") return;
      const rest = args.slice(i + 1);
      const noIndex = rest.includes("--no-index") && !rest.includes("--exclude-standard");
      const untrackedIgnored = rest.includes("--untracked") && rest.includes("--no-exclude-standard");
      if (noIndex || untrackedIgnored) check("git grep", ["."]);
    }
  });
  return [...new Set(refs)];
}

/** Absolute legal-page paths a bash command would modify, move, delete or overwrite. */
export function bashLegalTargets(command: string, cwd: string, home: string = homedir()): string[] {
  const hits: string[] = [];
  const cwdsFor = cwdTracker(cwd, home);
  let cwds = [cwd];
  const consider = (raw: string, mustExist: boolean) => {
    if (!raw || raw.startsWith("-")) return;
    for (const dir of cwds) {
      const abs = resolveToolPath(raw, dir, home);
      if (mustExist && !existsSync(abs)) continue;
      let kind = classifyPath(abs, home);
      if (!kind) {
        try {
          kind = classifyPath(realpathSync(abs), home);
        } catch {
          // not there (yet)
        }
      }
      if (kind === "legal") hits.push(abs);
    }
  };

  forEachSegment(command, (argv, seg, depth) => {
    cwds = cwdsFor(argv, seg, depth);
    for (const r of seg.redirects) {
      if (!r.op.includes(">") || /^(\d+|-)$/.test(r.target) || r.target === "/dev/null") continue; // fd dup / null sink
      consider(r.target, false);
    }
    if (!argv.length) return;
    const name = cmdName(argv[0]);
    const args = argv.slice(1).map((t) => t.value);
    const operands = args.filter((a) => !a.startsWith("-"));

    if (name === "sed" || name === "gsed") {
      if (args.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith("--in-place"))) operands.forEach((a) => consider(a, true));
    } else if (name === "perl" || name === "ruby") {
      if (args.some((a) => /^-[a-zA-Z]*i/.test(a))) operands.forEach((a) => consider(a, true));
    } else if (name === "awk" || name === "gawk") {
      const i = args.indexOf("-i");
      if ((i !== -1 && args[i + 1] === "inplace") || args.includes("-iinplace")) operands.forEach((a) => consider(a, true));
    } else if (["mv", "rm", "unlink", "shred", "truncate", "tee"].includes(name)) {
      operands.forEach((a) => consider(a, false));
    } else if (["cp", "install", "rsync", "ln"].includes(name)) {
      const target = args.find((a, k) => k > 0 && (args[k - 1] === "-t" || args[k - 1] === "--target-directory")) ??
        args.find((a) => a.startsWith("--target-directory="))?.split("=")[1];
      if (target) consider(target, false);
      else if (operands.length > 1) consider(operands[operands.length - 1], false);
    } else if (name === "dd") {
      for (const a of args) if (a.startsWith("of=")) consider(a.slice(3), false);
    }
  });
  return [...new Set(hits)];
}

/** Variable names of a .env file with a set/empty flag. Values never leave this function. */
export function parseEnvKeys(content: string): { key: string; set: boolean }[] {
  const keys: { key: string; set: boolean }[] = [];
  for (const line of content.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=(.*)$/.exec(line);
    if (!match) continue;
    const value = match[2].trim().replace(/^(['"])(.*)\1$/, "$2");
    keys.push({ key: match[1], set: value.length > 0 });
  }
  return keys;
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

const READ_TOOLS = new Set(["read", "grep"]);
const WRITE_TOOLS = new Set(["write", "edit"]);

export default function (pi: ExtensionAPI) {
  const stats = ((globalThis as any).__piSafetyStats ??= {});
  stats.protectedMatches ??= 0;
  stats.protectedBlocked ??= 0;
  stats.protectedApproved ??= 0;

  /** Legal edits approved "for this session"; resets on /new and /reload. */
  let legalAllowedForSession = false;

  const classify = (raw: string, cwd: string): { abs: string; kind: PathClass } => {
    const abs = resolveToolPath(raw, cwd);
    let kind = classifyPath(abs);
    if (!kind) {
      // A symlink must not be a way around the rules.
      try {
        kind = classifyPath(realpathSync(abs));
      } catch {
        // File does not exist yet: the resolved path is all there is.
      }
    }
    return { abs, kind };
  };

  const block = (reason: string) => {
    stats.protectedBlocked += 1;
    return { block: true as const, reason };
  };

  pi.on("tool_call", async (event, ctx) => {
    // ── bash: secret files (mentions, globs, recursive sweeps) and legal-page writes ──
    if (event.toolName === "bash") {
      const command = String((event.input as { command?: unknown }).command ?? "");
      const refs = [...bashSecretRefs(command), ...bashSweepRefs(command, ctx.cwd)];
      const legal = bashLegalTargets(command, ctx.cwd);
      if (refs.length === 0 && legal.length === 0) return undefined;
      stats.protectedMatches += 1;
      const shown = command.length > 300 ? `${command.slice(0, 297)}…` : command;

      if (refs.length > 0) {
        if (!ctx.hasUI) {
          return block(`Command references a secret file (${refs.join(", ")}); blocked because no UI is available for confirmation. Use env_keys to inspect .env files.`);
        }
        const choice = await ctx.ui.select(
          `🔑 Command references a secret file (${refs.join(", ")})\n\n  ${shown}\n\nIts output goes into the conversation. Allow?`,
          ["Yes, run it", "No, block it"],
        );
        if (choice !== "Yes, run it") {
          return block(`Blocked by user: command references a secret file (${refs.join(", ")}). Use env_keys to check which variables are set; never print secret values. For searches, exclude .env files (grep --exclude='.env*', rg -g '!.env*').`);
        }
      }

      if (legal.length > 0 && !legalAllowedForSession) {
        if (!ctx.hasUI) {
          return block(`Command modifies a legal page (${legal.join(", ")}); its content must stay verbatim unless the user explicitly approves. Blocked because no UI is available for confirmation.`);
        }
        const choice = await ctx.ui.select(
          `⚖️  Command modifies a legal page\n\n  ${legal.join("\n  ")}\n\nCommand:\n  ${shown}\n\nLegal content stays verbatim unless you approve the change. Allow?`,
          ["Yes, this change", "Yes, all legal edits in this session", "No, block it"],
        );
        if (choice === "Yes, all legal edits in this session") legalAllowedForSession = true;
        else if (choice !== "Yes, this change") {
          return block(`Blocked by user: the command modifies a legal page (${legal.join(", ")}), whose content must stay verbatim. Ask the user what exactly may change before trying again.`);
        }
      }

      stats.protectedApproved += 1;
      return undefined;
    }

    const isRead = READ_TOOLS.has(event.toolName);
    const isWrite = WRITE_TOOLS.has(event.toolName);
    if (!isRead && !isWrite) return undefined;

    const rawPath = (event.input as { path?: unknown }).path;
    if (typeof rawPath !== "string" || rawPath.length === 0) return undefined;

    const { abs, kind } = classify(rawPath, ctx.cwd);
    if (!kind) return undefined;
    if (kind === "legal" && isRead) return undefined;
    stats.protectedMatches += 1;

    // ── secret file, read: never ───────────────────────────────────────────
    if (kind === "secret" && isRead) {
      if (ctx.hasUI) ctx.ui.notify(`Blocked ${event.toolName} of secret file: ${abs}`, "warning");
      return block(`"${rawPath}" is a secret file and must not be read into the conversation. For .env files use the env_keys tool, which reports variable names and whether they are set.`);
    }

    // ── secret file, write/edit: confirm ───────────────────────────────────
    if (kind === "secret") {
      if (!ctx.hasUI) return block(`"${rawPath}" is a secret file; ${event.toolName} blocked because no UI is available for confirmation.`);
      const note = event.toolName === "edit" ? "\n\nNote: the edit result can show neighbouring lines, including secret values." : "";
      const choice = await ctx.ui.select(
        `🔑 ${event.toolName} on secret file\n\n  ${abs}${note}\n\nAllow?`,
        ["Yes, allow", "No, block it"],
      );
      if (choice !== "Yes, allow") return block(`Blocked by user: ${event.toolName} on secret file "${rawPath}".`);
      stats.protectedApproved += 1;
      return undefined;
    }

    // ── legal page, write/edit: confirm ────────────────────────────────────
    if (legalAllowedForSession) {
      stats.protectedApproved += 1;
      return undefined;
    }
    if (!ctx.hasUI) {
      return block(`"${rawPath}" is a legal page; its content must stay verbatim unless the user explicitly approves. Blocked because no UI is available for confirmation.`);
    }
    const choice = await ctx.ui.select(
      `⚖️  ${event.toolName} on legal page\n\n  ${abs}\n\nLegal content stays verbatim unless you approve the change. Allow?`,
      ["Yes, this change", "Yes, all legal edits in this session", "No, block it"],
    );
    if (choice === "Yes, all legal edits in this session") legalAllowedForSession = true;
    else if (choice !== "Yes, this change") {
      return block(`Blocked by user: "${rawPath}" is a legal page and its content must stay verbatim. Ask the user what exactly may change before trying again.`);
    }
    stats.protectedApproved += 1;
    return undefined;
  });

  // ── env_keys: the safe way to look at a .env file ─────────────────────────
  pi.registerTool({
    name: "env_keys",
    label: "Env Keys",
    description:
      "List the variable names defined in a .env file and whether each one is set or empty. Never returns values. Use this instead of reading .env files.",
    promptSnippet: "List variable names in a .env file and whether each is set, without revealing values",
    promptGuidelines: [
      "Use env_keys to inspect .env files (.env, .env.local, ...); read and grep are blocked on them, and secret values must never be printed.",
    ],
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to the .env file (relative or absolute)" },
      },
      required: ["path"],
      additionalProperties: false,
    } as any,
    async execute(_toolCallId: string, params: { path: string }, _signal: unknown, _onUpdate: unknown, ctx: { cwd: string }) {
      const abs = resolveToolPath(params.path, ctx.cwd);
      const name = basename(abs);
      if (!/^\.env(\.[^/]+)?$/.test(name)) {
        throw new Error(`env_keys only reads .env files; "${params.path}" is not one.`);
      }
      const keys = parseEnvKeys(readFileSync(abs, "utf8"));
      const lines = keys.map((k) => `${k.key}: ${k.set ? "set" : "EMPTY"}`);
      const text = keys.length === 0 ? `${params.path}: no variables defined` : `${params.path} (${keys.length} variables, values hidden)\n${lines.join("\n")}`;
      return { content: [{ type: "text" as const, text }], details: { path: abs, keys } };
    },
  } as any);

  // ── /protected-paths ──────────────────────────────────────────────────────
  pi.registerCommand("protected-paths", {
    description: "Show the protected-path rules (secret files, legal pages)",
    handler: async (_args, ctx) => {
      ctx.ui.notify(
        [
          "Protected paths",
          "",
          "Secret files: .env* (except .example/.sample/.template), ~/.pi/agent/auth.json,",
          "              ~/.ssh private keys, ~/.aws/credentials, .netrc",
          "  read / grep   → blocked (use env_keys)",
          "  write / edit  → confirmation",
          "  bash mentioning .env* or auth.json, or a glob matching .env* → confirmation",
          "  bash grep -r / rg --hidden / git grep --no-index over a dir containing .env* → confirmation",
          "",
          "Legal pages: a file/folder inside the project (git root) starting with datenschutz,",
          "             dsgvo, impressum, widerruf, privacy or imprint, or the word agb / legal",
          "             (Markdown files under docs/ are exempt)",
          "  write / edit  → confirmation",
          "  bash sed -i / perl -i / mv / cp / rm / tee / truncate / dd / > onto them → confirmation",
          `  approved for this session: ${legalAllowedForSession ? "yes" : "no"}`,
        ].join("\n"),
        "info",
      );
    },
  });
}
