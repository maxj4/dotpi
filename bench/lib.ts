// Pure helpers for the benchmark scripts (tested in tests/bench.test.ts).

/**
 * Headless profile: my setup minus the rules that make the agent stop and wait
 * for a person, because nobody answers in a benchmark run. It only removes
 * things; adding instructions would give this setup a hint that others lack.
 */
export const HEADLESS_DROPPED_SECTIONS = [
  "Implementation checkpoints",
  "Clarification",
  "Questions and user input",
  "Handoff hints",
];
/** `questionnaire` can only return an error outside the terminal UI. */
export const HEADLESS_EXCLUDED_EXTENSIONS = ["!extensions/questionnaire.ts"];

/** Remove `## <title>` sections; `missing` lists titles that were not found. */
export function dropSections(markdown: string, titles: string[]): { text: string; missing: string[] } {
  const found = new Set<string>();
  const parts = markdown.split(/^(?=## )/m).filter((part) => {
    const title = /^## (.+)/.exec(part)?.[1].trim();
    if (title === undefined || !titles.includes(title)) return true;
    found.add(title);
    return false;
  });
  return { text: `${parts.join("").trimEnd()}\n`, missing: titles.filter((t) => !found.has(t)) };
}

/** Replace machine-specific paths, so sizes don't depend on where things are installed. */
export function normalizePaths(text: string, paths: Record<string, string>): string {
  const entries = Object.entries(paths).sort(([a], [b]) => b.length - a.length);
  return entries.reduce((out, [from, to]) => out.replaceAll(from, to), text);
}

export interface MessagesRequest {
  model?: string;
  system?: string | { text?: string }[];
  tools?: { name: string; defer_loading?: boolean }[];
  messages?: unknown[];
}

export interface Sizes {
  system: number;
  tools: number;
  messages: number;
  total: number;
  toolCount: number;
  bySection: Record<string, number>;
  byTool: Record<string, number>;
}

/** Character sizes of an Anthropic Messages request. Deferred tools are not in the model's context, so they don't count. */
export function measureRequest(body: MessagesRequest, paths: Record<string, string> = {}): Sizes {
  const size = (value: unknown) =>
    normalizePaths(typeof value === "string" ? value : JSON.stringify(value), paths).length;

  const systemText =
    typeof body.system === "string" ? body.system : (body.system ?? []).map((block) => block.text ?? "").join("");
  const system = size(systemText);
  const bySection: Record<string, number> = {};
  for (const [block, tag] of systemText.matchAll(/^<([a-z_]+)>\n[\s\S]*?^<\/\1>/gm)) {
    bySection[tag] = (bySection[tag] ?? 0) + size(block);
  }
  bySection["(other)"] = system - Object.values(bySection).reduce((a, b) => a + b, 0);

  const byTool: Record<string, number> = {};
  for (const tool of body.tools ?? []) if (!tool.defer_loading) byTool[tool.name] = size(tool);
  const tools = Object.values(byTool).reduce((a, b) => a + b, 0);

  const messages = size(body.messages ?? []);
  return {
    system,
    tools,
    messages,
    total: system + tools + messages,
    toolCount: Object.keys(byTool).length,
    bySection,
    byTool,
  };
}

/** Plain-text table: first column left-aligned, the others right-aligned. */
export function formatTable(rows: string[][]): string {
  const widths = rows[0].map((_, col) => Math.max(...rows.map((row) => row[col].length)));
  return rows
    .map((row) => row.map((cell, col) => (col === 0 ? cell.padEnd(widths[col]) : cell.padStart(widths[col]))).join("  "))
    .join("\n");
}

export interface Trial {
  setup: string;
  task: string;
  solved: boolean;
  /** The run ended with an error, e.g. a timeout; it can still be solved. */
  error: boolean;
  cost: number | null;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  minutes: number;
}

/** Read one Harbor trial result.json. */
export function trialFromResult(result: any): Trial {
  const { agent } = result.config;
  const { profile = "headless", ref } = agent.kwargs ?? {};
  const isDotpi = result.agent_info.name === "dotpi";
  const name = isDotpi ? `pi ${profile}${ref ? `@${ref}` : ""}` : result.agent_info.name;
  const model = agent.model_name ? ` (${agent.model_name.split("/").pop()})` : "";
  const usage = result.agent_result ?? {};
  const run = result.agent_execution;
  return {
    setup: name + model,
    task: result.task_name.split("/").pop(),
    solved: result.verifier_result?.rewards?.reward === 1,
    error: result.exception_info != null,
    cost: usage.cost_usd ?? null,
    inputTokens: usage.n_input_tokens ?? 0,
    cachedTokens: usage.n_cache_tokens ?? 0,
    outputTokens: usage.n_output_tokens ?? 0,
    minutes: run?.started_at && run?.finished_at ? (Date.parse(run.finished_at) - Date.parse(run.started_at)) / 60_000 : 0,
  };
}

/** One row per setup. Failed trials count towards the cost of the solved ones. */
export function summarizeTrials(trials: Trial[]) {
  return [...new Set(trials.map((trial) => trial.setup))].map((setup) => {
    const own = trials.filter((trial) => trial.setup === setup);
    const sum = (pick: (trial: Trial) => number) => own.reduce((total, trial) => total + pick(trial), 0);
    const solved = own.filter((trial) => trial.solved).length;
    const unpriced = own.filter((trial) => trial.cost === null).length;
    // A partly missing cost would make a setup look cheaper than it is.
    const cost = unpriced ? null : sum((trial) => trial.cost ?? 0);
    const input = sum((trial) => trial.inputTokens);
    return {
      setup,
      trials: own.length,
      solved,
      errors: own.filter((trial) => trial.error).length,
      unpriced,
      costPerSolved: cost === null || solved === 0 ? null : cost / solved,
      costPerTrial: cost === null ? null : cost / own.length,
      inputTokens: input / own.length,
      cachedShare: input ? sum((trial) => trial.cachedTokens) / input : 0,
      outputTokens: sum((trial) => trial.outputTokens) / own.length,
      minutes: sum((trial) => trial.minutes) / own.length,
    };
  });
}
