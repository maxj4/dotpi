/**
 * Path-Scoped Instructions Injector
 *
 * GitHub Copilot supports `.github/instructions/*.instructions.md` files with an
 * `applyTo` glob in their frontmatter - Copilot auto-applies them when you touch
 * a matching file. Pi has no equivalent, so repos that use them fall back to a
 * hand-maintained table in AGENTS.md telling the agent to "read the relevant one
 * yourself". That is unreliable, and the table drifts: instruction files that
 * exist on disk but are missing from the table never reach the agent.
 *
 * This extension makes it deterministic. The `applyTo` globs become the single
 * source of truth: the first time a tool touches a matching file, the matching
 * instruction file is appended to that tool's result, so the rules land in
 * context exactly when they become relevant.
 *
 * Design notes:
 *   - Injects via `tool_result` (which can modify content) rather than blocking,
 *     so it never costs an extra turn.
 *   - Each instruction file is injected at most once per session.
 *   - Fully generic - activates in any repo that has `.github/instructions/`.
 *
 * Commands:
 *   /instructions        - show discovered instruction files and injection state
 *   /instructions-reset  - allow already-injected files to be injected again
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const INSTRUCTIONS_DIR = join(".github", "instructions");
const TOOLS = new Set(["read", "edit", "write"]);
/** Safety valve so a huge instruction file can't blow up a tool result. */
const MAX_INJECT_CHARS = 20_000;
/**
 * Cap on how much gets appended to a SINGLE tool result. One spec file can match
 * six instruction files (~29k chars / ~7k tokens) at once; without this, one
 * `read` would dump all of it into context in one go. Anything over budget stays
 * pending and lands on the next matching touch instead.
 */
const MAX_INJECT_PER_RESULT = 12_000;

interface InstructionFile {
  name: string;
  absPath: string;
  globs: string[];
  matchers: RegExp[];
  body: string;
}

// ── Repo root discovery ──────────────────────────────────────────────────────

function findRepoRoot(startDir: string): string | null {
  let dir = resolve(startDir);
  for (let i = 0; i < 12; i++) {
    if (existsSync(join(dir, INSTRUCTIONS_DIR))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

// ── Frontmatter + glob parsing ───────────────────────────────────────────────

function parseApplyTo(text: string): { globs: string[]; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return { globs: [], body: text };
  const fm = m[1];
  const body = text.slice(m[0].length);
  const applyTo = /^applyTo:\s*(.+)$/m.exec(fm);
  if (!applyTo) return { globs: [], body };
  const raw = applyTo[1].trim().replace(/^['"]|['"]$/g, "");
  const globs = raw
    .split(",")
    .map((g) => g.trim())
    .filter(Boolean);
  return { globs, body };
}

/**
 * Convert a Copilot `applyTo` glob to a RegExp matched against a repo-relative,
 * forward-slash path. Supports `**`, `*` and `?`.
 */
function globToRegExp(glob: string): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        // `**/` should also match zero directories.
        if (glob[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (c === "?") {
      out += "[^/]";
    } else if ("\\^$.|+()[]{}".includes(c)) {
      out += "\\" + c;
    } else {
      out += c;
    }
  }
  return new RegExp(`^${out}$`);
}

function loadInstructionFiles(root: string): InstructionFile[] {
  const dir = join(root, INSTRUCTIONS_DIR);
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".instructions.md"));
  } catch {
    return [];
  }
  const files: InstructionFile[] = [];
  for (const name of names.sort()) {
    const absPath = join(dir, name);
    try {
      const { globs, body } = parseApplyTo(readFileSync(absPath, "utf8"));
      if (globs.length === 0) continue;
      files.push({
        name,
        absPath,
        globs,
        matchers: globs.map(globToRegExp),
        body: body.trim(),
      });
    } catch {
      // Unreadable file - skip rather than break the tool call.
    }
  }
  return files;
}

// ── Extension ────────────────────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
  let root: string | null = null;
  let files: InstructionFile[] = [];
  const injected = new Set<string>();

  function init(cwd: string) {
    root = findRepoRoot(cwd);
    files = root ? loadInstructionFiles(root) : [];
    injected.clear();
  }

  pi.on("session_start", async (_event, ctx) => {
    init(ctx.cwd);
  });

  pi.on("tool_result", async (event, ctx) => {
    if (!root || files.length === 0) return undefined;
    if (!TOOLS.has(event.toolName)) return undefined;
    if (event.isError) return undefined;

    const rawPath = (event.input as any)?.path;
    if (typeof rawPath !== "string" || !rawPath) return undefined;

    const abs = isAbsolute(rawPath) ? resolve(rawPath) : resolve(ctx.cwd, rawPath);
    const rel = relative(root, abs);
    // Outside the repo - nothing to apply.
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return undefined;
    const relPosix = rel.split(sep).join("/");

    const pending = files.filter(
      (f) => !injected.has(f.name) && f.matchers.some((re) => re.test(relPosix)),
    );
    if (pending.length === 0) return undefined;

    // Smallest first, so a single oversized file cannot starve the others.
    pending.sort((a, b) => a.body.length - b.body.length);

    const blocks: string[] = [];
    const applied: InstructionFile[] = [];
    let budget = MAX_INJECT_PER_RESULT;

    for (const f of pending) {
      // Always allow the first file through, even if it alone exceeds budget.
      if (applied.length > 0 && f.body.length > budget) continue;
      injected.add(f.name);
      applied.push(f);
      budget -= f.body.length;
      const body =
        f.body.length > MAX_INJECT_CHARS
          ? f.body.slice(0, MAX_INJECT_CHARS) +
            `\n\n... [truncated - read ${join(INSTRUCTIONS_DIR, f.name)} in full if you need the rest]`
          : f.body;
      blocks.push(
        `<project-instructions file="${join(INSTRUCTIONS_DIR, f.name)}" applies-to="${f.globs.join(", ")}" matched="${relPosix}">\n` +
          `These are mandatory conventions for this path. Follow them for the rest of this session.\n\n` +
          `${body}\n</project-instructions>`,
      );
    }

    const deferred = pending.length - applied.length;

    const notice = blocks.join("\n\n");
    const content = Array.isArray(event.content)
      ? [...event.content, { type: "text" as const, text: `\n\n${notice}` }]
      : [
          { type: "text" as const, text: String(event.content ?? "") },
          { type: "text" as const, text: `\n\n${notice}` },
        ];

    ctx.ui.notify(
      `Applied ${applied.length} path-scoped instruction file(s): ${applied
        .map((f) => f.name.replace(".instructions.md", ""))
        .join(", ")}${deferred > 0 ? ` (${deferred} deferred to next touch)` : ""}`,
      "info",
    );

    return { content };
  });

  // ── /instructions ──────────────────────────────────────────────────────────
  pi.registerCommand("instructions", {
    description: "Show path-scoped instruction files and which have been applied",
    handler: async (_args, ctx) => {
      if (!root) init(ctx.cwd);
      if (!root || files.length === 0) {
        ctx.ui.notify(
          `No ${INSTRUCTIONS_DIR}/ found from ${ctx.cwd}. Injector inactive.`,
          "info",
        );
        return;
      }
      const lines = [
        `Path-scoped instructions - root: ${root}`,
        `Injects into: ${[...TOOLS].join(", ")} results, once per file per session.`,
        "",
        ...files.map(
          (f) =>
            `  ${injected.has(f.name) ? "✅ applied" : "⬜ pending"}  ${f.name}\n` +
            `       applyTo: ${f.globs.join(", ")}`,
        ),
      ];
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });

  // ── /instructions-reset ────────────────────────────────────────────────────
  pi.registerCommand("instructions-reset", {
    description: "Re-arm path-scoped instructions so they inject again",
    handler: async (_args, ctx) => {
      injected.clear();
      ctx.ui.notify("Path-scoped instructions re-armed.", "info");
    },
  });
}
