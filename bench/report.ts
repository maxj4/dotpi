// Compare the setups in one or more Harbor job directories.
//   npm run bench:report -- bench/jobs/<job>...

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { formatTable, summarizeTrials, type Trial, trialFromResult } from "./lib.ts";

const jobs = process.argv.slice(2);
if (jobs.length === 0) {
  console.error("usage: npm run bench:report -- bench/jobs/<job>...");
  process.exit(1);
}

const trials: Trial[] = [];
for (const job of jobs) {
  for (const entry of readdirSync(job, { withFileTypes: true })) {
    const path = join(job, entry.name, "result.json");
    if (entry.isDirectory() && existsSync(path)) trials.push(trialFromResult(JSON.parse(readFileSync(path, "utf8"))));
  }
}
if (trials.length === 0) {
  console.error("bench:report: no finished trials found");
  process.exit(1);
}

const dollars = (value: number | null) => (value === null ? "-" : `$${value.toFixed(2)}`);
const setups = summarizeTrials(trials);
console.log(
  formatTable([
    ["setup", "solved", "errors", "$/solved", "$/trial", "input tok", "cached", "output tok", "min/trial"],
    ...setups.map((s) => [
      s.setup,
      `${s.solved}/${s.trials}`,
      String(s.errors),
      dollars(s.costPerSolved),
      dollars(s.costPerTrial),
      Math.round(s.inputTokens).toLocaleString("en-US"),
      `${Math.round(s.cachedShare * 100)}%`,
      Math.round(s.outputTokens).toLocaleString("en-US"),
      s.minutes.toFixed(1),
    ]),
  ]),
);

const tasks = [...new Set(trials.map((trial) => trial.task))].sort();
console.log(`\nSolved per task\n${formatTable([
  ["task", ...setups.map((s) => s.setup)],
  ...tasks.map((task) => [
    task,
    ...setups.map((s) => {
      const own = trials.filter((trial) => trial.setup === s.setup && trial.task === task);
      return own.length ? `${own.filter((trial) => trial.solved).length}/${own.length}` : "-";
    }),
  ]),
])}`);
if (setups.some((s) => s.unpriced > 0)) {
  console.log(`\nNo cost was recorded for some trials: ${setups.filter((s) => s.unpriced).map((s) => `${s.setup} ${s.unpriced}`).join(", ")}. Their dollar columns are "-".`);
}
