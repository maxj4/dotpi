/**
 * Confirmation-dialog formatting shared by dangerous-command-guard and git-safety.
 *
 * Agent commands are often long multi-line chains; repeating them verbatim hides the one part
 * that triggered the dialog. The dialog therefore shows the flagged part(s) (finding.source)
 * and only a one-line, truncated preview of the full command for context.
 */

export const MAX_FLAGGED = 400;
export const MAX_PREVIEW = 200;

function truncate(text: string, max: number): string {
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

function indent(text: string, prefix: string): string {
  return text.split("\n").map((line) => prefix + line).join("\n");
}

/** Normalized form used to tell whether a flagged part is the whole command. */
function squash(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

/** The flagged part, indented; falls back to the full command when the finding has no source. */
export function flaggedText(source: string | undefined, command: string, prefix = "  "): string {
  return indent(truncate((source ?? command).trim(), MAX_FLAGGED), prefix);
}

/**
 * Context block for the dialog. When the flagged parts already are the whole command, the command
 * is not repeated; otherwise a squashed one-line preview with the line count is shown.
 */
export function fullCommandPreview(sources: (string | undefined)[], command: string): string | null {
  const whole = squash(command);
  if (sources.length === 0 || sources.every((s) => s === undefined || squash(s) === whole)) return null;
  const lines = command.trim().split("\n");
  const size = lines.length > 1 ? `${lines.length} lines` : `${whole.length} chars`;
  const oneLine = lines.map(squash).filter(Boolean).join(" ↵ ");
  return `Full command (${size}):\n  ${truncate(oneLine, MAX_PREVIEW)}`;
}
