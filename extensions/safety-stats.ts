import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Session-local visibility into the safety extensions. */
export default function (pi: ExtensionAPI) {
  pi.registerCommand("safety-stats", {
    description: "Show dangerous-command and Git-safety decisions for this session",
    handler: async (_args, ctx) => {
      const stats = (globalThis as any).__piSafetyStats ?? {};
      const lines = [
        "PI safety stats (current session)",
        "",
        `Dangerous-command matches : ${stats.guardMatches ?? 0}`,
        `Dangerous-command blocked  : ${stats.guardBlocked ?? 0}`,
        `Dangerous-command approved : ${stats.guardApproved ?? 0}`,
        "",
        `Git-safety matches         : ${stats.gitMatches ?? 0}`,
        `Git-safety blocked         : ${stats.gitBlocked ?? 0}`,
        `Git-safety approved        : ${stats.gitApproved ?? 0}`,
        "",
        `Protected-path matches     : ${stats.protectedMatches ?? 0}`,
        `Protected-path blocked     : ${stats.protectedBlocked ?? 0}`,
        `Protected-path approved    : ${stats.protectedApproved ?? 0}`,
      ];
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}
