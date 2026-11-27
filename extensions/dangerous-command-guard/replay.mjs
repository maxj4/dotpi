#!/usr/bin/env node
/**
 * Replay harness for the dangerous-command guard.
 *
 * Extracts every bash command pi has ever run (from ~/.pi/agent/sessions/**\/session.jsonl),
 * runs both the legacy regex rules and the current analyzer over them, and
 * reports how many prompts each would produce plus the surviving prompts so
 * regressions in either direction are visible.
 *
 * Usage:
 *   node extensions/dangerous-command-guard/replay.mjs [--cwd <dir>] [--show]
 *
 * Requires esbuild (fetched via npx on first run) to load the TypeScript rules.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** CLI reporter: this script's entire purpose is to print a report. */
const say = (line = "") => process.stdout.write(`${line}\n`);
const SESSIONS = path.join(os.homedir(), ".pi", "agent", "sessions");
const args = process.argv.slice(2);
const CWD = args.includes("--cwd") ? args[args.indexOf("--cwd") + 1] : process.cwd();
const SHOW = args.includes("--show");

// ---------------------------------------------------------------------------
// Legacy rules (pre-rewrite) kept verbatim as the baseline
// ---------------------------------------------------------------------------
const LEGACY = [
  ["rm-a", /\brm\s+(-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*|-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*|--recursive\b[^|]*-f\b|--force\b[^|]*--recursive\b)/i],
  ["rm-b", /\brm\s+(-rf\b|-fr\b|-r\b\s+.*-f\b|-f\b\s+.*-r\b|--recursive)/i],
  ["sudo", /\bsudo\b/i],
  ["disk", /\b(mkfs|fdisk|parted|shred)\b/i],
  ["dd", /\bdd\b.*\bif=/i],
  ["sql", /\b(drop\s+table|drop\s+database|truncate\s+table|truncate\b)\b/i],
  ["force-push", /\bgit\s+push\b.*(\s--force\b|\s-f\b)/i],
  ["secrets", /(\bprintenv\b|\benv\b\s*[\|>]|cat\s+~?\/?\.?(aws|ssh|netrc|gnupg|pgp|gpg)\b)/i],
  ["kill", /(\bkill\s+-9\b|\bkillall\b|\bpkill\b)/i],
  ["chmod", /\b(chmod)\b.*(777|a\+w|o\+w)/i],
  ["shutdown", /\b(shutdown|reboot|halt|poweroff)\b/i],
  ["pipe-sh", /\b(curl|wget)\b[^|]*\|\s*(?:bash|sh)\b/i],
];

// ---------------------------------------------------------------------------
function collectCommands() {
  const out = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".jsonl")) out.push(p);
    }
  };
  if (!fs.existsSync(SESSIONS)) return [];
  walk(SESSIONS);

  const cmds = [];
  for (const file of out) {
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      if (!line.includes('"bash"')) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      const stack = [obj];
      while (stack.length) {
        const node = stack.pop();
        if (!node || typeof node !== "object") continue;
        if (node.toolName === "bash" || node.name === "bash") {
          const input = node.input ?? node.arguments ?? node.args ?? node.parameters;
          if (input && typeof input === "object" && typeof input.command === "string") cmds.push(input.command);
        }
        for (const v of Object.values(node)) if (v && typeof v === "object") stack.push(v);
      }
    }
  }
  return [...new Set(cmds)];
}

async function loadAnalyzer() {
  const outfile = path.join(os.tmpdir(), `guard-analysis-${process.pid}.mjs`);
  execFileSync(
    "npx",
    ["--yes", "esbuild", path.join(HERE, "analysis.ts"), "--bundle", "--format=esm", "--platform=node", `--outfile=${outfile}`, "--log-level=error"],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
  const mod = await import(pathToFileURL(outfile).href);
  fs.unlinkSync(outfile);
  return mod;
}

const { inspect } = await loadAnalyzer();
const commands = collectCommands();

let legacyPrompts = 0;
let nowPrompts = 0;
let nowRewrites = 0;
const legacyBy = {};
const nowBy = {};
const survivors = [];
const newlyCaught = [];

for (const c of commands) {
  const legacy = LEGACY.find(([, r]) => r.test(c));
  if (legacy) {
    legacyPrompts++;
    legacyBy[legacy[0]] = (legacyBy[legacy[0]] ?? 0) + 1;
  }
  let finding = null;
  try {
    finding = inspect(c, { cwd: CWD });
  } catch (err) {
    finding = { ruleId: "analyzer-error", label: String(err), detail: "" };
  }
  if (finding) {
    if (finding.verdict === "rewrite") nowRewrites++;
    else nowPrompts++;
    const key = `${finding.verdict}:${finding.ruleId}`;
    nowBy[key] = (nowBy[key] ?? 0) + 1;
    survivors.push([finding, c]);
    if (!legacy) newlyCaught.push([finding, c]);
  }
}

const interventions = nowPrompts + nowRewrites;
const pct = legacyPrompts ? (100 * (legacyPrompts - interventions)) / legacyPrompts : 0;
say(`corpus:            ${commands.length} unique bash commands`);
say(`legacy prompts:    ${legacyPrompts}  ${JSON.stringify(legacyBy)}`);
say(`current prompts:   ${nowPrompts}`);
say(`rewrite blocks:    ${nowRewrites}`);
say(`interventions:     ${interventions}  ${JSON.stringify(nowBy)}`);
say(`reduction:         ${pct.toFixed(0)}%`);
say(`newly caught:      ${newlyCaught.length} (commands the old rules missed)`);

if (SHOW) {
  say("\n--- surviving prompts ---");
  for (const [f, c] of survivors) {
    say(`[${f.ruleId}] ${f.detail}\n    ${c.replace(/\s+/g, " ").slice(0, 160)}`);
  }
  if (newlyCaught.length) {
    say("\n--- newly caught (regression check: these should be real) ---");
    for (const [f, c] of newlyCaught) say(`[${f.ruleId}] ${c.replace(/\s+/g, " ").slice(0, 160)}`);
  }
}
