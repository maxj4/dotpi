/**
 * bash-watchdog.ts
 *
 * DEFAULT TIMEOUT — every bash call without an explicit `timeout` gets one, so
 * a runaway command (`find /` into a mounted drive, a hung server) can't block the
 * session or a subagent indefinitely. Applies to codemode's nested bash calls
 * too (they pass through the same tool_call hooks).
 *
 * The default is DEFAULT_TIMEOUT_SEC plus any waiting the command announces
 * itself: every `sleep N` and every `timeout N cmd` in the command text is
 * added on top (capped at MAX_TIMEOUT_SEC). Without this, `sleep 45; tail log`
 * or `timeout 280 npm install` were killed at 30s (2026-11-24 audit: ~20 of 46
 * watchdog kills were legitimate waits/installs). Matching is textual, so
 * `echo "sleep 99"` also extends the limit — harmless, it only lengthens it.
 * Sleeps inside loops count once.
 *
 * The bash tool's own schema says "no default timeout", so a prompt guideline
 * tells the model about the watchdog up front.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";

const DEFAULT_TIMEOUT_SEC = 30;
const MAX_TIMEOUT_SEC = 3600;
const GUIDELINE =
  "bash calls without an explicit timeout are killed after 30s (plus any `sleep N` / `timeout N` in the command); pass a timeout for installs, builds, test runs and polling loops.";

const UNIT_SEC: Record<string, number> = { "": 1, s: 1, m: 60, h: 3600, d: 86400 };
const SLEEP = /(?:^|[\s;&|(`])sleep\s+(\d+(?:\.\d+)?)([smhd]?)(?=[\s;&|)`]|$)/g;
// `timeout [-s SIG|-k DUR|--flag[=v]]... DURATION cmd`
const TIMEOUT =
  /(?:^|[\s;&|(`])timeout\s+(?:(?:-s|--signal|-k|--kill-after)\s+\S+\s+|-\S+\s+)*(\d+(?:\.\d+)?)([smhd]?)\s/g;

/** Seconds of waiting the command declares via `sleep N` / `timeout N`. */
export function declaredWaitSec(command: string): number {
  let total = 0;
  for (const re of [SLEEP, TIMEOUT]) {
    for (const m of command.matchAll(re)) total += Number(m[1]) * UNIT_SEC[m[2]];
  }
  return total;
}

export default function (pi: ExtensionAPI) {
  pi.on("before_agent_start", async (event) => {
    const guidelines = event.systemPromptOptions?.promptGuidelines;
    if (guidelines && !guidelines.includes(GUIDELINE)) guidelines.push(GUIDELINE);
  });

  pi.on("tool_call", async (event) => {
    if (!isToolCallEventType("bash", event)) return;

    if (event.input.timeout == null) {
      const wait = declaredWaitSec(event.input.command ?? "");
      event.input.timeout = Math.min(MAX_TIMEOUT_SEC, Math.ceil(DEFAULT_TIMEOUT_SEC + wait));
    }
  });
}
