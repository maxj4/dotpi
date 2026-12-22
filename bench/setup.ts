// Builds the pi setups that the benchmarks compare, shared by context.ts and bundle.ts.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dropSections, HEADLESS_DROPPED_SECTIONS, HEADLESS_EXCLUDED_EXTENSIONS } from "./lib.ts";

export const root = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
export const cache = join(root, "bench", ".cache");
export const piDir = join(root, "node_modules", "@earendil-works", "pi-coding-agent");

export const PROFILES = ["vanilla", "package", "headless", "full"] as const;
export type Profile = (typeof PROFILES)[number];

export function readJson(path: string) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/** npm package names in a checkout's dotfiles/settings.json, e.g. "npm:pi-subagents" -> "pi-subagents". */
export function thirdPartyPackages(source: string): string[] {
  const packages: string[] = readJson(join(source, "dotfiles", "settings.json")).packages ?? [];
  return packages.map((spec) => spec.replace(/^npm:/, ""));
}

export function installThirdParty(names: string[], update: boolean): void {
  mkdirSync(cache, { recursive: true });
  const manifest = join(cache, "package.json");
  if (!existsSync(manifest)) writeFileSync(manifest, '{ "private": true }\n');
  const wanted = update ? names : names.filter((name) => !existsSync(join(cache, "node_modules", name)));
  if (wanted.length === 0) return;
  console.error(`Installing ${wanted.join(", ")} into bench/.cache ...`);
  // Peer dependencies are pi's own packages, which pi provides to extensions itself.
  const flags = ["--ignore-scripts", "--legacy-peer-deps", "--no-audit", "--no-fund", "--loglevel=error"];
  execFileSync("npm", ["install", ...flags, ...wanted.map((name) => `${name}@latest`)], {
    cwd: cache,
    stdio: ["ignore", "ignore", "inherit"],
  });
}

export function checkoutRef(ref: string, dir: string): string {
  mkdirSync(dir, { recursive: true });
  const tar = `${dir}.tar`;
  try {
    execFileSync("git", ["archive", "--format=tar", "-o", tar, "--end-of-options", ref], { cwd: root, stdio: "pipe" });
  } catch {
    throw new Error(`cannot read git ref "${ref}" (for release tags, run: git fetch --tags)`);
  }
  execFileSync("tar", ["-xf", tar, "-C", dir]);
  return dir;
}

export interface AgentDirOptions {
  profile: Profile;
  /** Checkout of this repo that provides the dotfiles. */
  source: string;
  /** Where the package and the third-party packages are when pi runs. */
  installed: { dotpi: string; packages: string };
  anthropicBaseUrl?: string;
}

/** Set up a pi agent directory the way a user would, but with packages from local paths. */
export function writeAgentDir(agentDir: string, options: AgentDirOptions): void {
  const { profile, source, installed, anthropicBaseUrl } = options;
  mkdirSync(agentDir, { recursive: true });
  if (anthropicBaseUrl) {
    const models = { providers: { anthropic: { baseUrl: anthropicBaseUrl } } };
    writeFileSync(join(agentDir, "models.json"), JSON.stringify(models));
  }
  if (profile === "vanilla") return;

  const settingsPath = join(agentDir, "settings.json");
  if (profile === "package") {
    writeFileSync(settingsPath, JSON.stringify({ packages: [installed.dotpi] }));
    return;
  }

  execFileSync("bash", [join(source, "scripts", "install-dotfiles.sh")], {
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const own =
    profile === "headless" ? { source: installed.dotpi, extensions: HEADLESS_EXCLUDED_EXTENSIONS } : installed.dotpi;
  const thirdParty = thirdPartyPackages(source).map((name) => join(installed.packages, name));
  writeFileSync(settingsPath, JSON.stringify({ ...readJson(settingsPath), packages: [own, ...thirdParty] }));

  if (profile === "headless") {
    const appendPath = join(agentDir, "APPEND_SYSTEM.md");
    const { text, missing } = dropSections(readFileSync(appendPath, "utf8"), HEADLESS_DROPPED_SECTIONS);
    if (missing.length) console.error(`headless profile: APPEND_SYSTEM.md has no section ${missing.join(", ")}`);
    writeFileSync(appendPath, text);
  }
}
