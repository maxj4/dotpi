# Changelog

## [Unreleased]

- `dotfiles/APPEND_SYSTEM.md`: multi-batch plans are tracked in git in private repos and
  stay local in public ones. A tracked plan starts with a "Working rules" block, so a
  Claude Code cloud session can continue it; the checkpoint asks once whether to commit
  and push code and plan together.
- `/next-batch`: pulls first if the plan is tracked in git, because another session may
  have finished a batch.

## [0.5.0] - 2027-01-01

- `compaction-check` (new): warns when the current model has no context limit in
  `compaction.modelOverrides` and pi would summarise long sessions only close to 1M
  tokens, which happens silently after switching to a new model version.
- `bash-watchdog`: tool calls in a message that contains a bash call run one after the
  other, in the order written, instead of all at once. Messages without bash stay
  parallel; a bash tool from another extension is left alone.
- `dangerous-command-guard`: blocks `pkill -f` / `kill $(pgrep -f ...)` calls that would
  also kill the shell running them and shows the agent a version that works; looking at
  pi's own variables (`env | grep '^PI_'`) no longer asks.
- `protected-paths`: a command containing a reversed character range (`[z-a]`, often by
  accident in inline scripts) no longer fails with "Invalid regular expression".
- `code-review`, `security-audit`: ask once per list whether to fix all findings or one
  at a time, instead of always pausing after each fix.
- `handoff` and `dotfiles/`: Opus 5.6 and Sonnet 5.6 instead of 5.5; Opus summarises
  from 400k tokens and defaults to high thinking.

## [0.4.0] - 2026-12-18

- `dangerous-command-guard`, `git-safety`: confirmation dialogs show the part of the
  command that triggered them (also inside `bash -c`, `$(...)`, heredocs) and only a
  one-line, truncated preview of a long multi-line command; `rm` details show the
  resolved path after a `cd`.
- `git-safety`: no confirmation dialog for pushes to non-main branches or creating a
  new branch when your typed prompt explicitly asks for it (e.g. "commit and push",
  "open a PR", "on a feature branch"); negated requests still ask, pushes to
  `main`/`master` stay blocked. `gh pr merge` now asks for confirmation.
- `protected-paths`: the bash confirmation names the secret at stake (e.g. "can match
  pi's auth.json" for a glob), block hints fit the file type, and a prompt guideline
  tells the model not to glob or search `~/.pi/agent` broadly.
- `questionnaire`: new required `context` field, shown above the questions and in the
  transcript, so questions no longer refer to things that were only in the model's
  hidden reasoning; `APPEND_SYSTEM.md` spells out the rule.

## [0.3.0] - 2026-12-14

- `dotfiles/settings.json`: subagent token-efficiency defaults: read-only tool budgets
  (scout 15/25, reviewer 30/45, researcher/evidence-auditor/oracle 20/35; past the
  hard limit each agent's search tools are blocked, including web tools and `bash`) and
  `codex-exec`/`cursor-agent` (+ writer) agents disabled.
- `dotfiles/subagent-config.json`: pi-subagents config (`forkContext: pruned`,
  `maxSubagentSpawnsPerSession: 12`); `install-dotfiles.sh` installs it as
  `extensions/subagent/config.json` (an existing file is merged with `--force`, so
  local keys are kept), `export-dotfiles.sh` exports only these keys.
- Subagent delegation rules: `dotfiles/APPEND_SYSTEM.md` gains a "Delegating to
  subagents" section (scope, effort hint, return size, batched reads), and the
  `code-review`, `plan-review` and `grilling` skills add scope and size limits
  to their subagent briefs.

## [0.2.0] - 2026-12-13

- `dangerous-command-guard`: `rm` of paths this session created (write tool,
  mkdir, touch, `>`/`>>`/`tee` targets) no longer prompts; pre-existing paths,
  parents, protected components, globs and dynamic targets still do. A bare `*`
  is allowed when the cwd is strictly inside a temp or session-created dir.
- `protected-paths`: negated bracket globs starting or ending with a hyphen or
  plus no longer throw and block harmless commands.

- New skill `diagnosing-bugs`, adapted from mattpocock/skills: build a
  red-capable feedback loop first, then reproduce, minimise, hypothesise,
  instrument, fix and clean up. Includes a human-in-the-loop script template.
- New skill `wizard`, adapted from mattpocock/skills: generates a bash script
  that walks you through manual setup steps and writes captured values to a
  gitignored env file and GitHub secrets, without the agent seeing them.
- New skills `retro` and `writing-for-agents`, adapted from mattpocock/skills:
  a session retrospective that proposes (and, after approval, applies)
  improvements to the agent setup, and the style guide it follows.
- New skill `prototype`, adapted from mattpocock/skills: a throwaway
  single-file logic demo or switchable UI variants (non-main branch only,
  gated out of production) to settle a design question; asks whether to keep
  or delete the prototype afterwards. Linked from `grilling`.

- `grilling`: synced with upstream mattpocock/skills (finish fact-finding
  before each round, a session is done only when every fact is looked up)
  and can now be loaded by the model when the user says "grill me".
- `grilling`, `tdd`: replaced references to nonexistent
  `symbol_search` / `module_report` / `read_symbol` tools.

## [0.1.1] - 2026-12-08

Security hardening of `protected-paths`. Upgrading is recommended.

- grep/rg searches are now checked like bash, GNU grep and rg evaluate them
  (brace and glob expansion, quoted roots, `$HOME` roots, include/exclude and
  rg glob rules) and ask before they can reach `.env*` or `auth.json`.
- `grep -R` and `rg -L` follow symlinks during the check; credential lookups
  resolve symlinks and check every candidate location.
- Searches with more than 256 paths always ask. Some searches prompt more
  often than strictly needed.
- Known limits documented in `docs/extensions.md`: only `$HOME` is expanded in
  search roots, and the guard is pattern-based, not a sandbox.
- Added `SECURITY.md` for private vulnerability reporting.

## [0.1.0] - 2026-12-07

First public release.

- Extensions: `dangerous-command-guard`, `git-safety`, `protected-paths`
  (with `env_keys` tool), `bash-watchdog`, `verify-gate`,
  `handoff` (configurable model guide via `~/.pi/agent/handoff.json`),
  `path-instructions`, `trim-tool-descriptions`, and adapted copies of pi's
  `plan-mode`, `questionnaire` and `bookmark` examples.
- Skills: `code-review`, `plan-review`, `security-audit`, plus `tdd`,
  `grilling` and `code-smells` adapted from mattpocock/skills.
- Prompt `/next-batch`, theme `catppuccin-mocha`.
- `dotfiles/` with sanitized example config and `scripts/install-dotfiles.sh`.
