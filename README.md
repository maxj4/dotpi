# dotpi

My personal setup for the [pi coding agent](https://github.com/earendil-works/pi),
built around two goals: low token use and safety. It's tuned for TypeScript web
apps and Anthropic models only. It has safety guards, a verify gate, session
handoff, review skills, a prompt template and a theme. You can install all of it
or just the parts you want.

Token savers: `handoff` (fresh, focused sessions instead of ever-growing ones),
`trim-tool-descriptions` (shorter repeated tool descriptions),
`path-instructions` (instructions load only when a matching file is touched) and
`env_keys` (key names instead of `.env` contents).

> **Guards are best-effort, not a sandbox.** The safety extensions parse shell
> commands and ask before risky ones. They don't see what scripts or programs do
> by themselves (`node -e`, `python`, `make`, npm scripts). Don't rely on them
> to contain untrusted code; use a container or VM for that.

## What's included

| Type | Name | What it does |
| --- | --- | --- |
| Extension | `dangerous-command-guard` | Asks before destructive bash (`rm -rf` outside temp dirs, `sudo`, force-push, `curl \| sh`, printing secrets, ...); parses commands instead of regex-matching text |
| Extension | `git-safety` | Asks before branch switches, history rewrites, pushes and `gh pr merge` (skips the push/new-branch dialog when your prompt asks for it); never pushes to `main`/`master` |
| Extension | `protected-paths` | Keeps `.env` contents and other secret files out of the conversation (`env_keys` tool lists names only) |
| Extension | `bash-watchdog` | Default timeout for bash calls without one; calls in a message with bash run in order instead of all at once |
| Extension | `compaction-check` | Warns when the current model has no context limit of its own, so a new model version doesn't silently grow sessions to ~1M tokens |
| Extension | `verify-gate` | Runs a project's checks after the agent edited files, before it may finish |
| Extension | `handoff` | `/handoff <goal>`: new focused session with a generated prompt and a suggested model; extends pi's example |
| Extension | `path-instructions` | Applies `.github/instructions/*.instructions.md` (`applyTo` globs) when a matching file is touched |
| Extension | `plan-mode` | Read-only planning mode (`/plan`), from pi's examples |
| Extension | `questionnaire` | Multiple-choice questions to the user, from pi's examples |
| Extension | `bookmark` | `/bookmark` entries for `/tree`, from pi's examples |
| Extension | `trim-tool-descriptions` | Shortens repeated `pi-hermes-memory` tool descriptions (only useful with that package) |
| Skill | `code-review` | Read-only review with severity-rated findings; fixes only after approval |
| Skill | `plan-review` | Review of a markdown implementation plan before work starts |
| Skill | `security-audit` | Security/privacy audit of a web app, incl. mismatches with the privacy policy |
| Skill | `tdd` | Test-driven development reference |
| Skill | `grilling` | Sustained pushback on a plan ("grill me" or `/skill:grilling`) |
| Skill | `code-smells` | Code-smell rubric used by `code-review` |
| Skill | `diagnosing-bugs` | Feedback-loop-first diagnosis of hard bugs and perf regressions |
| Skill | `wizard` | Generates a bash wizard for manual setup steps; secrets never pass through the agent |
| Skill | `prototype` | Throwaway logic demo or switchable UI variants to settle a design question |
| Skill | `retro` | Session retrospective: suggests improvements to instructions, skills, memory and checks (`/skill:retro`) |
| Skill | `writing-for-agents` | Style guide for skills and agent instruction files (`/skill:writing-for-agents`) |
| Prompt | `/next-batch <plan> [batch]` | Continue a multi-batch plan in a fresh session |
| Theme | `catppuccin-mocha` | Catppuccin Mocha colors |

Details: [docs/extensions.md](docs/extensions.md). Configuration:
[docs/configuration.md](docs/configuration.md).

## Install

Requires pi ≥ 1.7 (the extensions use 1.7 APIs such as
`agent_before_settle`; tested with pi 1.10.x) and Node.js ≥ 22.19 (pi's own requirement). No
runtime dependencies.

```bash
pi install npm:@maxj4/dotpi@0.5.0
```

Alternatively from git (pinned to the release tag): `pi install git:github.com/maxj4/dotpi@v0.5.0`.

Or ask your agent:

```text
Read https://github.com/maxj4/dotpi, install it with `pi install npm:@maxj4/dotpi@0.5.0`, and tell me which of its extensions, skills and settings overlap with what I already have.
```

Try it for one session without installing:

```bash
pi -e npm:@maxj4/dotpi@0.5.0
```

Review the source before installing: extensions run with your user's
permissions.

### Selective install

Load only some parts by replacing the package entry in
`~/.pi/agent/settings.json` with the object form (see "Select package
resources" in pi's `docs/packages.md`):

```json
{
  "packages": [
    {
      "source": "npm:@maxj4/dotpi@0.5.0",
      "extensions": ["!extensions/trim-tool-descriptions.ts", "!extensions/bookmark.ts"],
      "skills": ["skills/code-review", "skills/code-smells"],
      "prompts": [],
      "themes": []
    }
  ]
}
```

Or ask your agent:

```text
Read https://github.com/maxj4/dotpi and install it into my pi settings, but only the extensions <x> and <y> and the skills <a> and <b>. Use the selective install format from its README and show me the settings.json diff before writing.
```

Omit a key to load everything of that type, use `[]` for none, `!pattern` to
exclude. `pi config` toggles single resources interactively.

Notes:

- `git-safety` and `protected-paths` import the guard's parser from
  `extensions/dangerous-command-guard/`; that works even if the guard extension
  itself is excluded.
- `plan-mode` uses `web_search`/`fetch_content` from
  [`pi-web-access`](https://www.npmjs.com/package/pi-web-access) for research
  when available.
- `code-review` reads `skills/code-smells/SKILL.md`; keep both together.
- If you already have pi's example `questionnaire`, `plan-mode` or `bookmark`
  extensions installed, exclude one copy to avoid duplicate tools/commands.

## My full configuration (`dotfiles/`)

`dotfiles/` holds sanitized copies of my `~/.pi/agent` config: `settings.json`
(models, compaction, the third-party packages I use), `mcp.json`,
`hermes-memory-config.json`, `subagent-config.json` (installed as
`extensions/subagent/config.json`), a generic `APPEND_SYSTEM.md` and example configs
for `verify-gate` and `handoff`. They are not loaded by `pi install`.

What applying them changes in your setup:

- **Third-party packages:** `settings.json` lists
  [`pi-web-access`](https://www.npmjs.com/package/pi-web-access),
  [`pi-subagents`](https://www.npmjs.com/package/pi-subagents) and
  [`pi-hermes-memory`](https://www.npmjs.com/package/pi-hermes-memory)
  (unpinned). Pi installs them on the next start, and they run code with your
  user's permissions. They are not part of this repo; review them and check
  their licenses.
- **Models and compaction:** Anthropic models only. The per-model compaction
  `reserveTokens` (800k-900k) assume 1M-token context windows; on smaller
  windows pi would compact far too often, so adjust or remove
  `compaction.modelOverrides`.
- **Subagents:** `subagents.agentOverrides` sets tool-call budgets on the
  read-only agents (`scout`, `reviewer`, `researcher`, `evidence-auditor`,
  `oracle`) and disables `codex-exec`, `cursor-agent` and their `-writer`
  variants. `subagent-config.json` keeps forked subagent context within
  64 KiB (Haiku summarizes the overflow) and caps spawns at 12 per session.
  Every child counts (parallel tasks, chain steps, council advisors), so
  fan-out workflows hit the cap quickly; raise `maxSubagentSpawnsPerSession`
  (`0` = unlimited) or grant more with `subagent({ action: "grant-spawn-budget" })`.
- **System prompt:** `APPEND_SYSTEM.md` adds my working rules (short answers,
  batch checkpoints, questions via the `questionnaire` tool, subagent
  delegation rules, handoff hints).
- **MCP:** `mcp.json` adds a Playwright browser server that runs via `npx` and
  uses Chrome.

To copy them into `~/.pi/agent` (or `$PI_CODING_AGENT_DIR` if set; existing
files are never overwritten without `--force`, which backs them up first;
`extensions/subagent/config.json` is merged instead, keeping its local keys):

```bash
git clone https://github.com/maxj4/dotpi && cd dotpi && scripts/install-dotfiles.sh --dry-run
```

Run it again without `--dry-run` to apply. The `verify-gate` and `handoff`
examples are only installed as live configs with `--with-examples`.
`dotfiles/settings.json` doesn't list dotpi itself; add it with `pi install`
afterwards, or merge the `packages` entries into your existing `settings.json`
by hand.

`scripts/export-dotfiles.sh` is how I refresh `dotfiles/` from my live setup.
It drops volatile keys and local package paths, replaces the home directory
with `~`, and refuses to write anything if it finds secret-looking values or
leftover personal paths. The check is best-effort; review the diff before
committing.

## Development

```bash
npm install && npm run typecheck && npm test
```

The dev dependencies (pi's type definitions, TypeScript, esbuild) are only for
these checks; pi installs git packages without them.

Releases: see [docs/releasing.md](docs/releasing.md).

## License

MIT, see [LICENSE](LICENSE). Some files are derived from pi's examples and from
[mattpocock/skills](https://github.com/mattpocock/skills), both MIT; see
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
