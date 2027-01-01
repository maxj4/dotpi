/**
 * Derived from pi (https://github.com/earendil-works/pi), examples/extensions/protected-paths.ts.
 * Copyright (c) 2026 Earendil Inc. Licensed under the MIT License;
 * see THIRD_PARTY_NOTICES.md in the repository root.
 * Changes: largely rewritten (secret files, bash analysis, env_keys tool).
 */

/**
 * Protected Paths Extension
 *
 * Keeps secret files out of the conversation at the harness level instead of relying on the model:
 *
 *     - read / grep on a secret file      -> always blocked (use the env_keys tool instead)
 *     - grep tool over a directory (or no path) containing a .env* file or pi's auth.json its `glob`
 *       lets through
 *       -> asks (blocked without UI); pi's grep runs rg --hidden. Gitignored .env files count too.
 *     - write / edit on a secret file     -> asks for confirmation (blocked without UI)
 *     - bash mentioning a .env file or pi's auth.json -> asks for confirmation (blocked without UI);
 *       tokens are matched after quote/escape removal and brace expansion (nested groups; in
 *       grep/rg/git argv also bash's own rules and sequences like `{a..c}`), relative to
 *       every dir a literal `cd` may have moved to; any glob that could match auth.json counts
 *     - bash with an unquoted glob matching .env files (`cat .env*`, `head .*`) -> asks
 *     - bash recursive searches that would read .env content -> asks, but only if a search root
 *       actually contains a .env* file (bounded walk, skips node_modules/.git/build dirs):
 *       grep -r/-R/--recursive, rg --hidden/-./-uu, git grep --no-index / --untracked
 *       --no-exclude-standard. Exempt: list/count/quiet modes (-l, -L, -c, -q, rg --files) and an
 *       explicit exclusion (`--exclude=.env*`, `-g '!.env*'`). A positive rg glob without --hidden
 *       (`-g '*.ts'`) only checks .env files that glob lets through, so it skips the .env check.
 *     - bash recursive searches over a dir containing pi's auth.json (`grep -r x ~/.pi/agent`,
 *       `rg x ~/.pi`; rg without --hidden too, unless a dot dir below the root hides it) -> asks.
 *       Exempt: list/count/quiet modes and filters that leave it out (`-g '*.ts'`, `-t ts`,
 *       `--include=*.ts`, `--exclude=auth.json`). Filters see the name grep/rg meet, which is the
 *       target's name for a symlinked auth.json. `$HOME`/`${HOME}` at the start of a search root
 *       expands; grep -R / rg -L also walk symlinked dirs and files met during the recursion
 *       (grep -r and plain rg do not follow them).
 *
 * Tool:
 *   env_keys - lists the variable names in a .env file and whether each is set, never the values.
 *
 * Command:
 *   /protected-paths - show the active rules
 *
 * Bash commands are parsed with the dangerous-command-guard lexer, so chains, `bash -c "..."`,
 * `eval`, heredocs to shells and `$(...)` are inspected too.
 *
 * Known limits (pattern-based, not a sandbox): scripts/programs that read files themselves
 * (node -e, python, make, npm scripts), `find -exec`, `xargs` fed from file lists, `cd` to a
 * non-literal directory (`cd "$d"`, `cd -`, `pushd`) followed by relative paths, git aliases, variables holding paths,
 * .env files inside skipped dirs (node_modules, .git, dist, ...) or created later in the same
 * command, and search roots too large to walk (those prompt conservatively).
 */

import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { effectiveArgv } from "./dangerous-command-guard/analysis.ts";
import { lex, type Segment, type Token } from "./dangerous-command-guard/lexer.ts";
import { agentDir } from "./_shared/agent-dir.ts";

export type PathClass = "secret" | undefined;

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

export function classifyPath(absPath: string, home: string = homedir()): PathClass {
  return isSecretPath(absPath, home) ? "secret" : undefined;
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/**
 * Resolve a tool path argument the way the built-in tools do (pi's utils/paths.ts: unicode
 * spaces -> space, leading @, ~, file:// URLs, relative to cwd).
 */
export function resolveToolPath(raw: string, cwd: string, home: string = homedir()): string {
  let p = raw.replace(UNICODE_SPACES, " ");
  if (p.startsWith("@")) p = p.slice(1);
  if (p === "~") p = home;
  else if (p.startsWith("~/")) p = resolve(home, p.slice(2));
  else if (p.startsWith("file://")) {
    try {
      p = fileURLToPath(p);
    } catch {
      // pi's own fileURLToPath throws too, so the tool call fails before reading anything.
    }
  }
  return resolve(cwd, p);
}

/** realpath of `p`, or `p` itself when it cannot be resolved (missing). */
function realOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/** Glob path with its literal leading directories resolved through symlinks (`~/link/aut*`). */
function realGlobPrefix(abs: string): string {
  const parts = abs.split(sep);
  const k = parts.findIndex((part) => /[*?[]/.test(part));
  return k <= 0 ? abs : join(realOrSelf(parts.slice(0, k).join(sep) || sep), ...parts.slice(k));
}

/** pi's auth.json locations (default and relocated agent dir). */
function authJsonPaths(home: string): string[] {
  return [...new Set([resolve(home, ".pi/agent/auth.json"), resolve(agentDir(home), "auth.json")])];
}

/**
 * Secret file references in a bash command: .env files and pi's auth.json. Raw-text matches plus
 * lexed tokens (quotes/escapes removed, simple braces expanded) resolved against every directory a
 * literal `cd` may have moved to; unquoted globs count when they could expand to a .env file, and
 * any glob counts when it could match auth.json.
 */
export function bashSecretRefs(command: string, cwd: string = process.cwd(), home: string = homedir()): string[] {
  const refs: string[] = [];
  const envToken = /(?:^|[\s"'`=(<>:/])(\.env(?:\.[A-Za-z0-9_.-]+)?)(?=$|[\s"'`;|&)<>])/g;
  for (const match of command.matchAll(envToken)) {
    if (isEnvFileName(match[1])) refs.push(match[1]);
  }
  if (/\.pi\/agent\/auth\.json\b/.test(command)) refs.push(".pi/agent/auth.json");
  else if (process.env.PI_CODING_AGENT_DIR && command.includes(`${agentDir()}/auth.json`)) refs.push(`${agentDir()}/auth.json`);
  const auths = authJsonPaths(home);
  const realAuths = auths.map(realOrSelf);
  // Skip words already reported by the raw-text match (`./.env` vs `.env`).
  const add = (word: string) => {
    if (!refs.some((r) => word === r || word.endsWith(`/${r}`))) refs.push(word);
  };
  const cwdsFor = cwdTracker(cwd, home);
  forEachSegment(command, (argv, seg, depth) => {
    const cwds = cwdsFor(argv, seg, depth);
    const words: Token[] = [...seg.tokens, ...seg.redirects.map((r) => ({ value: r.target, quoted: false, quoteStart: -1, expanded: false }))];
    for (const t of words) {
      // Shell syntax (braces, globs) only acts outside quotes, also after them (`"".env*`).
      // Without ranges, everything from the first quote on counts as quoted.
      const ranges = t.quotedRanges ?? (t.quoteStart === -1 ? [] : [[t.quoteStart, Infinity]]);
      const active = (re: RegExp) => [...t.value.matchAll(re)].some((m) => !ranges.some(([a, b]) => m.index >= a && m.index < b));
      const globActive = active(/[*?[]/g);
      const alts = active(/\{/g) ? expandBraces(t.value, BRACE_MAX, true) : [t.value];
      if (!alts) {
        // `{,}{,}...{.env,}`: too many alternatives to check one by one, so it counts.
        add(`${t.value} (too many brace alternatives to check)`);
        continue;
      }
      for (const alt of alts) {
        const eq = alt.indexOf("=");
        for (const word of eq > 0 ? [alt, alt.slice(eq + 1)] : [alt]) {
          if (!word) continue;
          const globChar = word.search(/[*?[]/);
          if (globChar !== -1 && globActive) {
            if (isEnvGlob(word)) add(word);
          } else if (isEnvFileName(basename(word))) add(word);
          const path = word.replace(/^\$(HOME\b|\{HOME\})/, home);
          for (const dir of cwds) {
            const abs = resolveToolPath(path, dir, home);
            // Symlinks count as their target (`cd ~/link-to-agent && cat auth.json`, a link to .env.local).
            const real = realOrSelf(abs);
            // Name the file when the word doesn't (symlink, glob), so the dialog says what is at stake.
            if (auths.includes(abs) || realAuths.includes(real)) add(basename(word) === "auth.json" ? word : `${word} (pi's auth.json)`);
            // Any glob, quoted or not: a prompt on `ls '~/.pi/agent/*'` is cheap, a printed auth.json is not.
            else if (globChar !== -1 && (auths.some((a) => globRegex(abs).test(a)) || realAuths.some((a) => globRegex(realGlobPrefix(abs)).test(a)))) add(`${word} (can match pi's auth.json)`);
            else if (real !== abs && isEnvFileName(basename(real))) add(word);
          }
        }
      }
    }
  });
  return [...new Set(refs)];
}

// ---------------------------------------------------------------------------
// Structural bash inspection (lexer from dangerous-command-guard)
// ---------------------------------------------------------------------------

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash", "busybox"]);

/** Visit every simple command, including `$(...)`, `sh -c "..."`, `eval ...` and heredocs fed to shells. */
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
 * possible, and nested code ($(...), sh -c, eval) gets all of them too; a literal cd inside
 * nested code adds its target to that set. A cd target that
 * can't be resolved statically ($VAR, globs, `cd -`) leaves the candidates unchanged.
 */
function cwdTracker(cwd: string, home: string): (argv: Token[], seg: Segment, depth: number) => string[] {
  const seen = new Set([cwd]);
  let possible = [cwd];
  let narrowing = true;
  const cdTarget = (argv: Token[]): string | undefined => {
    if (!argv.length || cmdName(argv[0]) !== "cd") return undefined;
    const targets = argv.slice(1).filter((t) => t.value === "-" || !t.value.startsWith("-"));
    const t = targets[0];
    return targets.length === 0 ? "~" : targets.length === 1 && !t.expanded && t.value !== "-" && !/[*?[]/.test(t.value) ? t.value : undefined;
  };
  return (argv, seg, depth) => {
    if (depth > 0) {
      // Nested code: no ordering is known, so a literal cd there only widens the candidates,
      // for later top-level segments too (`eval "cd dir" && cat f` really moves the shell).
      const current = [...seen];
      const raw = cdTarget(argv);
      if (raw !== undefined) {
        for (const c of current) seen.add(resolveToolPath(raw, c, home));
        narrowing = false;
      }
      return current;
    }
    if (seg.connector !== null && seg.connector !== "&&") narrowing = false;
    if (seg.depth !== 0) narrowing = false;
    if (!narrowing) possible = [...seen];
    const current = possible;
    const raw = cdTarget(argv);
    if (raw !== undefined) {
      const next = current.map((c) => resolveToolPath(raw, c, home));
      for (const p of next) seen.add(p);
      possible = narrowing ? next : [...seen];
    }
    return current;
  };
}

function cmdName(token: Token | undefined): string {
  return basename(token?.value ?? "").toLowerCase();
}

/** Shell glob -> anchored RegExp (`*`, `?`, `[...]`; no extglob). */
const POSIX_CLASSES: Record<string, string> = {
  alnum: "a-zA-Z0-9", alpha: "a-zA-Z", ascii: "\\x00-\\x7F", blank: " \\t", cntrl: "\\x00-\\x1F\\x7F", digit: "0-9",
  graph: "!-~", lower: "a-z", print: " -~", punct: "!-\\/:-@\\[-`{-~", space: " \\t\\n\\v\\f\\r", upper: "A-Z",
  word: "\\w", xdigit: "0-9A-Fa-f",
};

/**
 * Glob bracket expression at glob[start] ("["), with `!`/`^` negation, a leading literal `]` and
 * POSIX classes (`[[:punct:]]`, as bash and GNU grep read them): [regex class, index of the closing
 * "]"], or null when unterminated. Unknown classes match any character (conservative).
 */
function bracketClass(glob: string, start: number): [string, number] | null {
  // JavaScript rejects a reversed range (`[z-a]`), a shell just never matches it: any character, to be safe.
  const compiled = (cls: string) => {
    try {
      new RegExp(cls);
      return cls;
    } catch {
      return "[^/]";
    }
  };
  let i = start + 1;
  const negate = glob[i] === "!" || glob[i] === "^";
  if (negate) i += 1;
  let body = "";
  for (let first = true; i < glob.length; i += 1, first = false) {
    const c = glob[i];
    // negated: a lookahead keeps `/` out; putting `/` in the class would form a range with a leading `-` (`[^/-+]` throws)
    if (c === "]" && !first) return [compiled(negate ? `(?:(?!/)[^${body}])` : `[${body}]`), i];
    if (c === "[" && glob[i + 1] === ":") {
      const end = glob.indexOf(":]", i + 2);
      if (end !== -1) {
        body += POSIX_CLASSES[glob.slice(i + 2, end)] ?? "\\s\\S";
        i = end + 1;
        continue;
      }
    }
    body += /[\\\][^]/.test(c) ? `\\${c}` : c;
  }
  return null;
}

function globRegex(glob: string, ci = false, escapes = false): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i];
    if (escapes && c === "\\" && i + 1 < glob.length) re += glob[++i].replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else if (c === "[") {
      const b = bracketClass(glob, i);
      if (!b) re += "\\[";
      else {
        re += b[0];
        i = b[1];
      }
    } else re += c.replace(/[.+^${}()|\\/]/g, "\\$&");
  }
  return new RegExp(`^${re}$`, ci ? "i" : "");
}

const hasGlob = (s: string) => /[*?[]/.test(s);
/** True if `pattern` (a glob) would match a typical .env file name. */
const globMatchesEnv = (pattern: string, ci = false) => [".env", ".env.local", ".env.production"].some((n) => globRegex(pattern, ci).test(n));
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
// Depth adds no cost beyond WALK_MAX_DIRS (symlinked dirs are not followed); a low cap made
// every grep-tool call prompt in repos with deep source trees (Next.js routes, Rust crates).
const WALK_MAX_DEPTH = 32;

/**
 * First .env* file under `root` (relative path), or "(too large to check)" when the bounded walk
 * gives up, or null. Root may be a file. `include` narrows which .env file names count.
 * `follow`: symlinked dirs are walked too (grep -R, rg -L; each real dir once) and a symlinked file
 * counts under its own or its target's name.
 */
export function findEnvFile(root: string, include: (name: string) => boolean = () => true, follow = false): string | null {
  let st;
  try {
    st = statSync(root);
  } catch {
    return null;
  }
  if (!st.isDirectory()) return isEnvFileName(basename(root)) && include(basename(root)) ? basename(root) : null;
  const queue: [string, number][] = [[root, 0]];
  const visited = new Set<string>([realOrSelf(root)]);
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
      let isFile = e.isFile();
      let isDir = e.isDirectory();
      let names = [e.name];
      if (follow && e.isSymbolicLink()) {
        try {
          const st = statSync(p);
          isFile = st.isFile();
          isDir = st.isDirectory();
        } catch {
          continue; // dangling
        }
        if (isDir && visited.has(realOrSelf(p))) continue; // loop or already walked
        if (isDir) visited.add(realOrSelf(p));
        if (isFile) names = [e.name, basename(realOrSelf(p))];
      }
      if (isFile && names.some((n) => isEnvFileName(n)) && names.some((n) => include(n))) return relative(root, p) || e.name;
      if (isDir && !WALK_SKIP.has(e.name)) {
        if (depth + 1 > WALK_MAX_DEPTH) return "(too large to check)";
        queue.push([p, depth + 1]);
      }
    }
  }
  return null;
}

const BRACE_MAX = 1024;

/**
 * Brace expansion (`*.{ts,tsx}`, nested groups too), deduplicated unless `bash`. A one-item group (`{a}`)
 * expands like rg does (bash keeps it literal; wider is fine here, see `bash`); an unmatched brace stays
 * literal. Returns null when the result would exceed `max` alternatives; the work stays
 * bounded by `max` (left-to-right product, aborted early). `sequences`: also expand bash
 * sequence expressions (`{a..c}`); off for rg globs, which read them literally.
 * `bash`: expand exactly like bash does for an argv word: quoted/escaped characters (`literal`,
 * indexed from the word start, `offset` being this substring's position) are no syntax, a group
 * without a top-level comma that is no sequence stays literal, duplicates are kept in order.
 */
function expandBraces(s: string, max: number = BRACE_MAX, sequences = false, bash?: { literal: (i: number) => boolean; offset: number }): string[] | null {
  const quoted = (i: number) => bash !== undefined && bash.literal(bash.offset + i);
  let acc = [""];
  let lit = "";
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] !== "{" || quoted(i)) {
      lit += s[i];
      continue;
    }
    const bounds = [i];
    let depth = 0;
    let close = -1;
    for (let j = i; j < s.length && close === -1; j += 1) {
      if (quoted(j)) continue;
      if (s[j] === "{") depth += 1;
      else if (s[j] === "}" && --depth === 0) close = j;
      else if (s[j] === "," && depth === 1) bounds.push(j);
    }
    if (close === -1) {
      lit += s[i];
      continue;
    }
    bounds.push(close);
    const alts: string[] = [];
    // bash: any quoted character in the body makes it no sequence (`{1'..'3}` stays literal)
    let bodyQuoted = false;
    for (let k = i + 1; k < close && !bodyQuoted; k += 1) bodyQuoted = quoted(k);
    const seq = sequences && bounds.length === 2 && !bodyQuoted ? braceSequence(s.slice(i + 1, close), max) : undefined;
    if (seq === null) return null;
    if (bash && bounds.length === 2 && !seq) {
      lit += s[i]; // `{a}`: bash keeps the brace, inner groups still expand (`{a{b,c}}`)
      continue;
    }
    if (seq) alts.push(...seq);
    else {
      for (let k = 0; k + 1 < bounds.length; k += 1) {
        const sub = expandBraces(s.slice(bounds[k] + 1, bounds[k + 1]), max, sequences, bash && { literal: bash.literal, offset: bash.offset + bounds[k] + 1 });
        if (!sub) return null;
        alts.push(...sub);
      }
    }
    const next: string[] = [];
    const seen = new Set<string>();
    for (const head of acc) {
      for (const a of alts) {
        const word = head + lit + a;
        if (!bash && seen.has(word)) continue;
        seen.add(word);
        next.push(word);
        if (next.length > max) return null;
      }
    }
    acc = next;
    lit = "";
    i = close;
  }
  return acc.map((head) => head + lit);
}

/**
 * Bash sequence expression body (`a..c`, `01..10`, `1..9..2`): its items, null above `max`,
 * undefined when `body` is no sequence (bash keeps it literal). Integers keep zero padding;
 * letters span the ASCII range between them (`Y..b` includes `[`); the step's sign is ignored.
 */
function braceSequence(body: string, max: number): string[] | null | undefined {
  const m = /^(?:(-?\d+)\.\.(-?\d+)|([a-zA-Z])\.\.([a-zA-Z]))(?:\.\.(-?\d+))?$/.exec(body);
  if (!m) return undefined;
  const step = Math.abs(Number(m[5] ?? 1)) || 1;
  const num = m[1] !== undefined;
  const from = num ? Number(m[1]) : m[3].charCodeAt(0);
  const to = num ? Number(m[2]) : m[4].charCodeAt(0);
  // Beyond 2^53 `v += step` stops advancing; give up (callers treat null as "too many").
  if (![step, from, to].every(Number.isSafeInteger)) return null;
  if (Math.floor(Math.abs(to - from) / step) + 1 > max) return null;
  const padded = num && (/^-?0\d/.test(m[1]) || /^-?0\d/.test(m[2]));
  const width = padded ? Math.max(m[1].length, m[2].length) : 0;
  const out: string[] = [];
  for (let v = from; from <= to ? v <= to : v >= to; v += from <= to ? step : -step) {
    out.push(num ? (v < 0 ? "-" + String(-v).padStart(width - 1, "0") : String(v).padStart(width, "0")) : String.fromCharCode(v));
  }
  return out;
}

/**
 * File-name filter at least as wide as the files a grep-tool `glob` lets rg search.
 * Positive globs are matched on their last path part (a dir-only glob like `apps` matches no
 * file); a negated glob only narrows when it is not path-scoped (`!.env*`, `!**\/.env*`).
 * Anything unparseable (unbalanced braces, backslash escapes, too many alternatives) matches
 * every name.
 */
function grepGlobFilter(glob: string | undefined, ci = false): (name: string) => boolean {
  const all = () => true;
  if (!glob) return all;
  // rg reads `\.env*` as `.env*`; globRegex would not, so escapes get no narrowing at all.
  if (glob.includes("\\") || glob.split("{").length !== glob.split("}").length) return all;
  // POSIX classes (`[[:punct:]]`): rg 15 does not support them, newer rg does; no narrowing either way.
  if (glob.includes("[:")) return all;
  const negated = glob.startsWith("!");
  const alts = expandBraces(glob.slice(negated ? 1 : 0).replace(/^(?:\.\/)+/, ""));
  if (!alts) return all;
  if (negated) {
    const bodies = alts.map((a) => a.replace(/^\*\*\//, ""));
    if (bodies.some((b) => b.includes("/"))) return all;
    const res = bodies.map((b) => globRegex(b, ci));
    return (name) => !res.some((r) => r.test(name));
  }
  const res = alts.map((a) => globRegex(a.split("/").at(-1) || "**", ci));
  return (name) => res.some((r) => r.test(name));
}

/**
 * grep tool (pi's rg --hidden) over a directory or the cwd: description of the .env* file or
 * pi's auth.json it could read ("grep over . (contains apps/web/.env)"), or null. A file path is handled by
 * classifyPath. Gitignored .env files count too (conservative: rg skips them only inside a
 * git repo).
 */
export function grepToolSweepRef(input: { path?: unknown; glob?: unknown }, cwd: string, home: string = homedir()): string | null {
  const raw = typeof input.path === "string" && input.path.length > 0 ? input.path : ".";
  const glob = typeof input.glob === "string" && input.glob.length > 0 ? input.glob : undefined;
  const root = resolveToolPath(raw, cwd, home);
  try {
    if (!statSync(root).isDirectory()) return null;
  } catch {
    return null;
  }
  const include = grepGlobFilter(glob);
  const found = authJsonUnder(root, home, include) ?? findEnvFile(root, include);
  return found ? `grep over ${raw}${glob ? ` with glob ${glob}` : ""} (contains ${found})` : null;
}

/**
 * pi's auth.json below directory `root` (relative path, symlinks resolved on both sides), or null.
 * `include` filters the candidate's file name (the link target's when symlinks resolve), `accept` its relative path
 * (e.g. rg skipping dot dirs); rejected ones do not end the search.
 */
function authJsonUnder(root: string, home: string, include: (name: string) => boolean, accept: (rel: string) => boolean = () => true): string | null {
  const real = realOrSelf;
  for (const auth of authJsonPaths(home)) {
    try {
      if (!statSync(auth).isFile()) continue;
    } catch {
      continue;
    }
    for (const [dir, file] of [[root, auth], [real(root), real(auth)]]) {
      const rel = relative(dir, file);
      // The filters see the file name grep/rg meet on that path, which is the link target's for a resolved path.
      if (rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) && include(basename(file)) && accept(rel)) return rel;
    }
  }
  return null;
}

/**
 * Like authJsonUnder, but walks symlinked dirs and files too (grep -R, rg -L): pi's auth.json reachable
 * from `root` through any chain of links (relative path), "(too large to check)" when the bounded walk
 * gives up, or null. `include` sees the entry's name or its target's, `accept` the relative path.
 */
function authJsonFollowed(root: string, home: string, include: (name: string) => boolean, accept: (rel: string) => boolean): string | null {
  const targets = new Set(authJsonPaths(home).filter((a) => { try { return statSync(a).isFile(); } catch { return false; } }).map(realOrSelf));
  if (!targets.size) return null;
  const queue: string[] = [root];
  const visited = new Set<string>([realOrSelf(root)]);
  let seen = 0;
  while (queue.length) {
    const dir = queue.shift() as string;
    if (++seen > WALK_MAX_DIRS) return "(too large to check)";
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = resolve(dir, e.name);
      let isFile = e.isFile();
      let isDir = e.isDirectory();
      if (e.isSymbolicLink()) {
        try {
          const st = statSync(p);
          isFile = st.isFile();
          isDir = st.isDirectory();
        } catch {
          continue;
        }
      }
      if (isFile) {
        // Only links and files named like a target can be one (no realpath per file).
        if (!(e.isSymbolicLink() || [...targets].some((t) => basename(t) === e.name))) continue;
        const real = realOrSelf(p);
        const rel = relative(root, p);
        if (targets.has(real) && (include(e.name) || include(basename(real))) && accept(rel)) return rel;
      } else if (isDir && !WALK_SKIP.has(e.name)) {
        const real = realOrSelf(p);
        if (visited.has(real)) continue;
        visited.add(real);
        queue.push(p);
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
  longValue: new Set(["--regexp", "--file", "--max-count", "--after-context", "--before-context", "--context", "--directories", "--devices", "--label", "--color", "--colour", "--include", "--exclude"]),
};

/**
 * GNU grep --include/--exclude (in command-line order; `\.` escapes a character): the last option matching `name` wins; a
 * name no option matches is searched unless the first option is --include.
 */
function grepFilterIncludes(name: string, filters: [string, string][]): boolean {
  let last: string | undefined;
  for (const [o, g] of filters) if (globRegex(g, false, true).test(name)) last = o;
  return last ? last === "--include" : filters[0]?.[0] !== "--include";
}
const RG_SPEC: ArgSpec = {
  shortValue: "efgtTmABCjMEr",
  longValue: new Set([
    "--regexp", "--file", "--glob", "--iglob", "--type", "--type-not", "--max-count", "--after-context",
    "--before-context", "--context", "--threads", "--max-columns", "--encoding", "--replace", "--max-depth",
    "--max-filesize", "--sort", "--sortr", "--colors", "--color", "--pre", "--pre-glob", "--type-add", "--type-clear",
    "--ignore-file", "--path-separator", "--context-separator", "--field-match-separator", "--engine",
  ]),
};

const ROOT_PATHS_MAX = 256;

/**
 * Bash pathname expansion of absolute `pattern`: dot entries only for a part starting with ".",
 * no match leaves the pattern as is. Null past ROOT_PATHS_MAX paths.
 */
function expandPathGlob(pattern: string): string[] | null {
  let acc: string[] = [sep];
  for (const part of pattern.split(sep)) {
    if (!part) continue;
    if (!hasGlob(part)) {
      acc = acc.map((d) => join(d, part));
      continue;
    }
    const re = globRegex(part);
    const next: string[] = [];
    for (const d of acc) {
      let names: string[];
      try {
        names = readdirSync(d);
      } catch {
        continue;
      }
      for (const n of names) {
        if (n.startsWith(".") && !part.startsWith(".")) continue;
        if (!re.test(n)) continue;
        next.push(join(d, n));
        if (next.length > ROOT_PATHS_MAX) return null;
      }
    }
    acc = next;
  }
  return acc.length ? acc : [pattern];
}

/**
 * Absolute paths bash may hand a search tool for the root word `root`: the word itself (quoted) and
 * its expansion (braces incl. sequences, `~`, globs), or null when there are too many to check.
 */
function expandRoot(root: string, dir: string, home: string): string[] | null {
  const alts = expandBraces(root, BRACE_MAX, true);
  if (!alts) return null;
  // A quoted root is no pattern (`'a{b,c}'` is that literal directory): check the word as is too.
  // `$HOME`/`${HOME}` at the start of a word expands as in bashSecretRefs (other variables are a known limit).
  const withHome = (w: string) => w.replace(/^\$(HOME\b|\{HOME\})/, () => home);
  const out = new Set([resolveToolPath(withHome(root), dir, home)]);
  for (const alt of alts) {
    const abs = resolveToolPath(withHome(alt), dir, home);
    const paths = hasGlob(alt) ? expandPathGlob(abs) : [abs];
    if (!paths) return null;
    for (const p of paths) out.add(p);
    if (out.size > ROOT_PATHS_MAX) return null;
  }
  return [...out];
}

/** Words of `tokens` with unquoted braces (and sequences) expanded as bash does; null when too many. */
function expandWords(tokens: Token[]): string[] | null {
  const out: string[] = [];
  for (const t of tokens) {
    const ranges = [...(t.quotedRanges ?? (t.quoteStart === -1 ? [] : [[t.quoteStart, Infinity]])), ...(t.escapedRanges ?? [])];
    const literal = (i: number) => ranges.some(([a, b]) => i >= a && i < b);
    const braced = [...t.value.matchAll(/\{/g)].some((m) => !literal(m.index));
    const alts = braced ? expandBraces(t.value, BRACE_MAX, true, { literal, offset: 0 }) : [t.value];
    if (!alts) return null;
    // bash drops unquoted words that expand to nothing (`{,x}` is just `x`); a word with quotes stays.
    out.push(...(ranges.length ? alts : alts.filter((a) => a !== "")));
    if (out.length > BRACE_MAX) return null;
  }
  return out;
}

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
  // Paths per search root over every cwd, each path once (a brace word can yield ~BRACE_MAX roots,
  // and each walk costs up to WALK_MAX_DIRS dirs); past ROOT_PATHS_MAX in total: a "too many" ref, none.
  const rootPaths = (tool: string, roots: string[]): [string, string[]][] => {
    const seen = new Set<string>();
    const out: [string, string[]][] = [];
    for (const dir of cwds) {
      for (const root of roots) {
        const paths = expandRoot(root, dir, home)?.filter((p) => !seen.has(p) && seen.add(p));
        if (!paths || seen.size > ROOT_PATHS_MAX) {
          refs.push(`${tool} over ${root} (too many paths to check)`);
          return [];
        }
        out.push([root, paths]);
      }
    }
    return out;
  };
  const check = (tool: string, roots: string[], include?: (name: string) => boolean, follow = false) => {
    for (const [root, paths] of rootPaths(tool, roots)) {
      for (const path of paths) {
        const found = findEnvFile(path, include, follow);
        if (found) {
          refs.push(`${tool} over ${root} (contains ${found})`);
          break;
        }
      }
    }
  };
  // pi's auth.json below a search root. `skipHidden`: rg without --hidden does not descend into
  // dot dirs below the root (`rg x ~` skips ~/.pi; `rg x ~/.pi/agent` still reads auth.json).
  const checkAuth = (tool: string, roots: string[], include: (name: string) => boolean, skipHidden: boolean, follow = false) => {
    const visible = (rel: string) => !(skipHidden && rel.split(sep).some((part) => part.startsWith(".")));
    for (const [root, paths] of rootPaths(tool, roots)) {
      const rel = paths.map((path) => authJsonUnder(path, home, include, visible) ?? (follow ? authJsonFollowed(path, home, include, visible) : null)).find((r) => r);
      if (rel) refs.push(`${tool} over ${root} (contains ${rel})`);
    }
  };

  forEachSegment(command, (argv, seg, depth) => {
    cwds = cwdsFor(argv, seg, depth);
    const name = cmdName(argv[0]);
    if (!["grep", "egrep", "fgrep", "rg", "git"].includes(name)) return;
    // Unquoted braces expand before the tool parses its arguments (`--include=*.{json,ts}`, `{PATTERN,~/dir}`).
    const args = expandWords(argv.slice(1));
    if (!args) {
      refs.push(`${name} (too many brace alternatives to check)`);
      return;
    }

    if (name === "grep" || name === "egrep" || name === "fgrep") {
      const p = parseArgs(args, GREP_SPEC);
      const recursive =
        p.shorts.some((f) => f === "r" || f === "R") ||
        p.longs.has("--recursive") || p.longs.has("--dereference-recursive") ||
        p.values.some(([o, v]) => (o === "-d" || o === "--directories") && v === "recurse");
      if (!recursive) return;
      if (p.shorts.some((f) => "lLcq".includes(f)) || ["--files-with-matches", "--files-without-match", "--count", "--quiet", "--silent"].some((o) => p.longs.has(o))) return;
      const filters = p.values.filter(([o]) => o === "--include" || o === "--exclude");
      const searched = (n: string) => grepFilterIncludes(n, filters);
      // -R / --dereference-recursive follow symlinks met during the walk (-r only follows command-line ones).
      const follow = p.shorts.includes("R") || p.longs.has("--dereference-recursive");
      checkAuth(`${name} -r`, searchRoots(p), searched, false, follow);
      check(`${name} -r`, searchRoots(p), searched, follow);
      return;
    }

    if (name === "rg") {
      const p = parseArgs(args, RG_SPEC);
      const hidden = p.longs.has("--hidden") || p.shorts.includes(".") || p.shorts.filter((f) => f === "u").length >= 2;
      if (p.shorts.some((f) => "lcq".includes(f)) || ["--files", "--files-with-matches", "--files-without-match", "--count", "--count-matches", "--quiet"].some((o) => p.longs.has(o))) return;
      // auth.json is no dotfile: an explicit root at or below the agent dir is read even without --hidden.
      // Skipped only when every -g glob leaves it out or a -t type list has no json.
      // --iglob, and -g/--glob after --glob-case-insensitive (last of it / --no-... wins), ignore case.
      const globCi = args.lastIndexOf("--glob-case-insensitive") > args.lastIndexOf("--no-glob-case-insensitive");
      const globs = p.values
        .filter(([o]) => o === "-g" || o === "--glob" || o === "--iglob")
        .map(([o, v]) => ({ g: v, ci: o === "--iglob" || globCi }));
      const types = p.values.filter(([o]) => o === "-t" || o === "--type").map(([, v]) => v);
      // rg: the last glob matching a name decides (`!` excludes); no match includes it unless a positive glob exists.
      // A glob grepGlobFilter cannot read never excludes (positive: matches).
      const positive = globs.filter(({ g }) => !g.startsWith("!"));
      const globIncludes = (n: string) => {
        let state: boolean | undefined;
        for (const { g, ci } of globs) {
          const keeps = grepGlobFilter(g, ci)(n);
          if (g.startsWith("!") ? !keeps : keeps) state = !g.startsWith("!");
        }
        return state ?? positive.length === 0;
      };
      // -t narrows only to built-in types without json (checked for .json names; other names are not narrowed):
      // `all`, --type-add/--type-clear redefinitions and a matching positive glob (globs override types) re-include it.
      const typesCustom = p.values.some(([o]) => o === "--type-add" || o === "--type-clear");
      const jsonTyped = types.length === 0 || typesCustom || types.includes("json") || types.includes("all");
      const authInclude = (n: string) =>
        globIncludes(n) && (jsonTyped || !n.endsWith(".json") || positive.some(({ g, ci }) => grepGlobFilter(g, ci)(n)));
      // A positive glob whitelists matching hidden entries even without --hidden
      // (`rg -g '*' x ~` reads ~/.pi/agent/auth.json, `rg -g '.env*' x` reads .env).
      // -L/--follow follow symlinks met during the walk (the last of --follow/--no-follow wins).
      const follow = args.findLastIndex((a) => a === "--follow" || /^-[^-]*L/.test(a)) > args.lastIndexOf("--no-follow");
      checkAuth(hidden ? "rg --hidden" : "rg", searchRoots(p), authInclude, !hidden && positive.length === 0, follow);
      // rg skips dotfiles (and so .env*) by default, unless a positive glob whitelists them
      if (hidden || positive.length > 0) check(hidden ? "rg --hidden" : "rg -g", searchRoots(p), globIncludes, follow);
      return;
    }

    if (name === "git") {
      let i = 0; // skip global options (`-C dir`, `-c k=v`, `--no-pager`, ...)
      while (i < args.length && args[i].startsWith("-")) i += args[i] === "-C" || args[i] === "-c" ? 2 : 1;
      if (args[i] !== "grep") return;
      const rest = args.slice(i + 1);
      const noIndex = rest.includes("--no-index") && !rest.includes("--exclude-standard");
      const untrackedIgnored = rest.includes("--untracked") && rest.includes("--no-exclude-standard");
      if (noIndex || untrackedIgnored) {
        check("git grep", ["."]);
        checkAuth("git grep", ["."], () => true, false);
      }
    }
  });
  return [...new Set(refs)];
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

  const block = (reason: string) => ({ block: true as const, reason });

  pi.on("tool_call", async (event, ctx) => {
    // ── bash: secret files (mentions, globs, recursive sweeps) ──
    if (event.toolName === "bash") {
      const command = String((event.input as { command?: unknown }).command ?? "");
      const refs = [...bashSecretRefs(command, ctx.cwd), ...bashSweepRefs(command, ctx.cwd)];
      if (refs.length === 0) return undefined;
      const shown = command.length > 300 ? `${command.slice(0, 297)}...` : command;
      const hint = refs.some((r) => r.includes("auth.json"))
        ? "Never read pi's auth.json (pi's API keys/tokens): name the files you need, or exclude it (rg -g '!auth.json', grep --exclude=auth.json)."
        : "Use env_keys to check which variables are set; never print secret values. For searches, exclude .env files (grep --exclude='.env*', rg -g '!.env*').";
      if (!ctx.hasUI) {
        return block(`Command may read a secret file (${refs.join(", ")}); blocked because no UI is available for confirmation. ${hint}`);
      }
      const choice = await ctx.ui.select(
        `🔑 Command may read a secret file:\n  ${refs.join("\n  ")}\n\nCommand:\n  ${shown}\n\nSecret values could end up in the conversation. Allow?`,
        ["Yes, run it", "No, block it"],
      );
      if (choice !== "Yes, run it") {
        return block(`Blocked by user: command may read a secret file (${refs.join(", ")}). ${hint}`);
      }
      return undefined;
    }

    const isRead = READ_TOOLS.has(event.toolName);
    const isWrite = WRITE_TOOLS.has(event.toolName);
    if (!isRead && !isWrite) return undefined;

    const rawPath = (event.input as { path?: unknown }).path;
    const hasPath = typeof rawPath === "string" && rawPath.length > 0;
    const { abs, kind } = hasPath ? classify(rawPath, ctx.cwd) : { abs: ctx.cwd, kind: undefined };

    // ── grep tool over a directory: asks if it would search a .env* file or auth.json ──
    if (!kind && event.toolName === "grep") {
      const ref = grepToolSweepRef(event.input as { path?: unknown; glob?: unknown }, ctx.cwd);
      if (!ref) return undefined;
      const hint = `Narrow the path or pass a glob that excludes the file (e.g. "!.env*"); use env_keys to check which variables are set.`;
      if (!ctx.hasUI) return block(`Search would read a secret file: ${ref}; blocked because no UI is available for confirmation. ${hint}`);
      const choice = await ctx.ui.select(
        `🔑 grep would search a secret file: ${ref}\n\nMatching lines go into the conversation. Allow?`,
        ["Yes, run it", "No, block it"],
      );
      if (choice !== "Yes, run it") return block(`Blocked by user: ${ref}. ${hint}`);
      return undefined;
    }
    if (!kind || !hasPath) return undefined;

    // ── secret file, read: never ───────────────────────────────────────────
    if (isRead) {
      if (ctx.hasUI) ctx.ui.notify(`Blocked ${event.toolName} of secret file: ${abs}`, "warning");
      return block(`"${rawPath}" is a secret file and must not be read into the conversation. For .env files use the env_keys tool, which reports variable names and whether they are set.`);
    }

    // ── secret file, write/edit: confirm ───────────────────────────────────
    if (!ctx.hasUI) return block(`"${rawPath}" is a secret file; ${event.toolName} blocked because no UI is available for confirmation.`);
    const note = event.toolName === "edit" ? "\n\nNote: the edit result can show neighbouring lines, including secret values." : "";
    const choice = await ctx.ui.select(
      `🔑 ${event.toolName} on secret file\n\n  ${abs}${note}\n\nAllow?`,
      ["Yes, allow", "No, block it"],
    );
    if (choice !== "Yes, allow") return block(`Blocked by user: ${event.toolName} on secret file "${rawPath}".`);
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
      "pi's credentials live in ~/.pi/agent/auth.json: never read it, and never glob or search ~/.pi/agent broadly (name the files you need, or exclude it with rg -g '!auth.json').",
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
    description: "Show the protected-path rules for secret files",
    handler: async (_args, ctx) => {
      ctx.ui.notify(
        [
          "Protected paths",
          "",
          "Secret files: .env* (except .example/.sample/.template), ~/.pi/agent/auth.json,",
          "              ~/.ssh private keys, ~/.aws/credentials, .netrc",
          "  read / grep   -> blocked (use env_keys)",
          "  grep tool over a dir containing .env* (gitignored too) or auth.json -> confirmation",
          "  write / edit  -> confirmation",
          "  bash mentioning .env* or auth.json, or a glob matching .env* -> confirmation",
          "  bash grep -r / rg --hidden / git grep --no-index over a dir containing .env* -> confirmation",
          "  bash grep -r / rg over a dir containing auth.json -> confirmation",
        ].join("\n"),
        "info",
      );
    },
  });
}
