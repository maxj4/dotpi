/**
 * pi's agent config directory: PI_CODING_AGENT_DIR (pi's `--agent-dir` flag sets it too) or
 * ~/.pi/agent. Mirrors pi's getAgentDir() without importing pi at runtime, so the pure helpers
 * stay testable with plain node. Not an extension itself: this folder has no index.ts, so pi
 * doesn't load it.
 */
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function agentDir(home: string = homedir()): string {
  const env = process.env.PI_CODING_AGENT_DIR;
  if (!env) return join(home, ".pi", "agent");
  if (env === "~") return home;
  return resolve(env.startsWith("~/") ? join(home, env.slice(2)) : env);
}
