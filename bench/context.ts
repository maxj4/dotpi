// Context overhead: how much each setup sends to the model before any work starts.
//   npm run bench:context -- [--ref <git-ref>]... [--model <id>] [--details] [--json] [--update]
//
// Starts pi once per variant with an isolated home directory and a local fake
// Anthropic endpoint, and measures the first request. No API key, no real model
// calls, nothing in ~/.pi is read or written.

import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  dropSections,
  formatTable,
  HEADLESS_DROPPED_SECTIONS,
  HEADLESS_EXCLUDED_EXTENSIONS,
  measureRequest,
  type MessagesRequest,
  type Sizes,
} from "./lib.ts";

const usage =
  "usage: npm run bench:context -- [--ref <git-ref>]... [--model <id>] [--details] [--json] [--update]";
const root = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const cache = join(root, "bench", ".cache");
const piDir = join(root, "node_modules", "@earendil-works", "pi-coding-agent");
const PROMPT = "context-overhead-probe";
const PI_TIMEOUT_MS = 90_000;
const CONCURRENCY = 3;
const CHARS_PER_TOKEN = 4; // rough, only for the "~tokens" column

type Profile = "vanilla" | "package" | "headless" | "full";
interface Variant {
  name: string;
  profile: Profile;
  /** Checkout of this repo that provides the package and the dotfiles. */
  source: string;
}

function fail(message: string): never {
  console.error(`bench:context: ${message}`);
  process.exit(1);
}

function readJson(path: string) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/** npm package names in a checkout's dotfiles/settings.json, e.g. "npm:pi-subagents" -> "pi-subagents". */
function thirdPartyPackages(source: string): string[] {
  const packages: string[] = readJson(join(source, "dotfiles", "settings.json")).packages ?? [];
  return packages.map((spec) => spec.replace(/^npm:/, ""));
}

function installThirdParty(names: string[], update: boolean): void {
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

function checkoutRef(ref: string, dir: string): string {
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

/** Set up ~/.pi/agent for a variant the way a user would, but with packages from local paths. */
function writeAgentDir(variant: Variant, agentDir: string, endpoint: string): void {
  const { profile, source } = variant;
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { anthropic: { baseUrl: endpoint } } }));
  if (profile === "vanilla") return;

  const settingsPath = join(agentDir, "settings.json");
  if (profile === "package") {
    writeFileSync(settingsPath, JSON.stringify({ packages: [source] }));
    return;
  }

  execFileSync("bash", [join(source, "scripts", "install-dotfiles.sh")], {
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const own = profile === "headless" ? { source, extensions: HEADLESS_EXCLUDED_EXTENSIONS } : source;
  const thirdParty = thirdPartyPackages(source).map((name) => join(cache, "node_modules", name));
  writeFileSync(settingsPath, JSON.stringify({ ...readJson(settingsPath), packages: [own, ...thirdParty] }));

  if (profile === "headless") {
    const appendPath = join(agentDir, "APPEND_SYSTEM.md");
    const { text, missing } = dropSections(readFileSync(appendPath, "utf8"), HEADLESS_DROPPED_SECTIONS);
    if (missing.length) console.error(`${variant.name}: APPEND_SYSTEM.md has no section ${missing.join(", ")}`);
    writeFileSync(appendPath, text);
  }
}

/** Fake Anthropic endpoint: records request bodies and always answers "ok". */
async function startEndpoint() {
  const requests: MessagesRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      if (req.method !== "POST") return void res.writeHead(404).end();
      requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (type: string, data: object) =>
        res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      const usage = { input_tokens: 1, output_tokens: 1 };
      send("message_start", {
        message: { id: "msg", type: "message", role: "assistant", model: "fake", content: [], stop_reason: null, usage },
      });
      send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      send("content_block_delta", { index: 0, delta: { type: "text_delta", text: "ok" } });
      send("content_block_stop", { index: 0 });
      send("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage });
      send("message_stop", {});
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}

/** Only what pi and npx need: the caller's API keys and PI_* variables must not leak in. */
function piEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    ANTHROPIC_API_KEY: "unused",
    PI_OFFLINE: "1",
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
    npm_config_cache: join(cache, "npm"),
  };
  for (const name of ["PATH", "TMPDIR", "LANG", "HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "NODE_EXTRA_CA_CERTS"]) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  return env;
}

async function measure(variant: Variant, model: string, dir: string): Promise<Sizes> {
  const home = join(dir, "home");
  const work = join(dir, "work");
  mkdirSync(work, { recursive: true });
  const endpoint = await startEndpoint();
  try {
    writeAgentDir(variant, join(home, ".pi", "agent"), endpoint.url);
    const args = [join(piDir, readJson(join(piDir, "package.json")).bin.pi)];
    args.push("--no-session", "--provider", "anthropic", "--model", model, "--print", PROMPT);
    const output = await new Promise<string>((resolve, reject) => {
      const options = { cwd: work, env: piEnv(home), timeout: PI_TIMEOUT_MS };
      const child = execFile(process.execPath, args, options, (error, stdout, stderr) =>
        error ? reject(new Error(`${variant.name}: pi failed: ${stderr || error.message}`)) : resolve(stdout + stderr),
      );
      child.stdin?.end();
    });
    // Extensions may send their own requests; the session's first one carries the prompt.
    const request = endpoint.requests.find((body) => JSON.stringify(body.messages ?? []).includes(PROMPT));
    if (!request) throw new Error(`${variant.name}: pi sent no request. Output:\n${output}`);
    // A package that fails to load would make the variant look smaller than it is.
    if (/failed to load|extension error/i.test(output)) throw new Error(`${variant.name}: an extension failed:\n${output}`);
    return measureRequest(request, {
      [piDir]: "/pi",
      [join(cache, "node_modules")]: "/packages",
      [variant.source]: "/dotpi",
      [home]: "/home/user",
      [work]: "/work",
    });
  } finally {
    endpoint.close();
  }
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  };
  // Let running workers finish before reporting a failure, so none still writes to the temp dir during cleanup.
  const settled = await Promise.allSettled(Array.from({ length: limit }, worker));
  for (const outcome of settled) if (outcome.status === "rejected") throw outcome.reason;
  return results;
}

function parseCli() {
  try {
    return parseArgs({
      options: {
        ref: { type: "string", multiple: true, default: [] },
        model: { type: "string" },
        details: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        update: { type: "boolean", default: false },
      },
    }).values;
  } catch (error) {
    fail(`${(error as Error).message}\n${usage}`);
  }
}

const cli = parseCli();
if (!existsSync(piDir)) fail("pi is not installed here, run npm ci first");
const model = cli.model ?? readJson(join(root, "dotfiles", "settings.json")).defaultModel;
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "dotpi-bench-")));

try {
  const sources = [
    { label: "", source: root },
    ...cli.ref.map((ref, i) => ({ label: `@${ref}`, source: checkoutRef(ref, join(tmp, `ref-${i}`)) })),
  ];
  installThirdParty([...new Set(sources.flatMap(({ source }) => thirdPartyPackages(source)))], cli.update);

  const variants: Variant[] = [{ name: "vanilla", profile: "vanilla", source: root }];
  for (const { label, source } of sources) {
    for (const profile of ["package", "headless", "full"] as const) {
      variants.push({ name: `${profile}${label}`, profile, source });
    }
  }
  const sizes = await mapLimit(variants, CONCURRENCY, (variant, i) => measure(variant, model, join(tmp, `run-${i}`)));

  const versions: Record<string, string> = { pi: readJson(join(piDir, "package.json")).version };
  for (const name of new Set(sources.flatMap(({ source }) => thirdPartyPackages(source)))) {
    versions[name] = readJson(join(cache, "node_modules", name, "package.json")).version;
  }

  if (cli.json) {
    const results = variants.map((variant, i) => ({ variant: variant.name, ...sizes[i] }));
    console.log(JSON.stringify({ model, versions, results }, null, 2));
  } else {
    const n = (value: number) => value.toLocaleString("en-US");
    const rows = variants.map(({ name }, i) => {
      const s = sizes[i];
      const factor = `${(s.total / sizes[0].total).toFixed(1)}x`;
      return [name, n(s.system), n(s.tools), String(s.toolCount), n(s.messages), n(s.total), n(Math.round(s.total / CHARS_PER_TOKEN)), factor];
    });
    console.log(`First request in characters, model ${model}`);
    console.log(`${Object.entries(versions).map(([name, version]) => `${name} ${version}`).join(", ")}\n`);
    console.log(formatTable([["variant", "system", "tool defs", "tools", "messages", "total", "~tokens", "vs vanilla"], ...rows]));
    if (cli.details) {
      for (const [i, { name }] of variants.entries()) {
        const parts = (record: Record<string, number>) =>
          Object.entries(record).sort(([, a], [, b]) => b - a).map(([key, value]) => `${key} ${n(value)}`).join(", ");
        console.log(`\n${name}\n  system: ${parts(sizes[i].bySection)}\n  tools:  ${parts(sizes[i].byTool)}`);
      }
    }
  }
} catch (error) {
  console.error(`bench:context: ${(error as Error).message}`);
  process.exitCode = 1;
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
