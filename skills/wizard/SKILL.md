---
name: wizard
description: Generate an interactive bash wizard that walks the user through manual steps only they can perform - third-party dashboards, API keys, credentials, CI secrets, one-off migrations or cutovers - capturing values into the env file and GitHub secrets without the agent ever seeing them. Use when setup or a transition needs human clicks; not for steps the agent can do itself.
---

<!-- Adapted from mattpocock/skills (skills/engineering/wizard), https://github.com/mattpocock/skills. Copyright (c) 2026 Matt Pocock, MIT License; see THIRD_PARTY_NOTICES.md. -->

# Wizard

A **wizard** is a bash script that walks the user, step by step, through a
manual procedure that's tedious to do by hand and tedious to re-explain to an
AI every time. It opens each URL, says exactly what to click and copy, captures
the values, writes them where they belong (env file, GitHub secrets), confirms
at every stage, and shows how many stages are left.

The UX is already solved by [template.sh](template.sh) (next to this file):
stage-by-stage progress, confirmation gates, cross-platform URL opening
(including WSL), hidden secret entry, idempotent env-file upserts,
`gh secret` / `gh variable` writes, and a closing summary. **Your job is only to
scope the procedure and author its stages.** The library above the `STAGES`
marker is identical in every wizard: never hand-edit it.

**Secrets never pass through you.** The user types them into the wizard in
their own terminal; you never ask for, read, print or store secret values.

A wizard is ephemeral by default: built for one run, saved to a scratch path or
`scripts/`, deleted when the job's done (ask before deleting). It is kept in
the repo only when the user wants a repeatable setup path, and committed only
when the user asks for a commit.

## Process

### 1. Scope the procedure

Work out every manual step and every value captured along the way. Read the
repo first, don't ask cold:

- For setup: `.env.example` / `.env.sample`, `README`, `docker-compose*`,
  framework config, and `.github/workflows/*` (every `secrets.*` / `vars.*`
  reference is a value the wizard must produce). For the real env files
  (`.env`, `.env.local`, ...) use `env_keys` to see which variables exist and
  are set - never read them.
- For a migration or transition: the current state, the target state, and the
  irreversible actions between them.
- Pick the env file the project actually uses (e.g. `.env.local` for Next.js)
  and confirm it is gitignored: `git check-ignore -q <file>`. If it isn't,
  stop and tell the user instead of writing secrets to it.

Then show the ordered list of stages and the values each produces, and confirm
via `questionnaire`: the user may add, drop or reorder.

**Done when:** every stage is named in order, and for each captured value you
know (a) where the user gets it, (b) where it's written (env file, a GitHub
secret, both, or nowhere; some stages are pure actions), and (c) whether it's
secret (hidden entry) or public.

### 2. Map each stage's journey

For each stage, write the precise path the user follows: which URL to open,
what to do there, where a value is shown, which variable it fills, e.g.
"Dashboard -> Developers -> API keys -> Reveal test key -> copy". Where you
don't know the current UI or exact command, check the provider's docs
(`web_search` / `fetch_content`) or ask: never invent steps that may not exist.

Targets without a helper (e.g. hosting-provider env vars) become plain
`open_url` + `step` instructions telling the user exactly where to paste.

**Done when:** every stage traces to concrete instructions a stranger could
follow.

### 3. Author the wizard

Copy `template.sh` to the target path. Set `ENV_FILE` (top of `run_wizard`)
to the env file from step 1. Replace the example stage with one `stage` per
step, in dependency order. Use the library helpers: `stage`, `say` / `step`,
`open_url`, `ask` / `ask_secret`, `write_env`, `set_secret` / `set_var`,
`pause` / `confirm`. Set `TOTAL_STAGES` to the number of stages.

Hold the bar the template sets: open the URL before asking for its value, use
`ask_secret` for anything secret, `write_env` every persisted value,
`set_secret` only the values CI actually needs, and `confirm` before any
irreversible action. Keep a stage to one focused task, since each `stage`
clears the screen. Don't touch the library above the marker, and never add
`echo`/`printf` of a secret value.

Production systems (live dashboards, production databases, live payment keys):
mark those stages clearly and put a `confirm` gate before every irreversible
action.

### 4. Verify and hand off

- `bash -n <script>`; run `shellcheck` if available.
- `chmod +x <script>`.
- Don't run it yourself: it opens browsers and blocks on input. Trace it
  statically: every value from step 1 is captured and lands where step 1
  said, every `set_secret` name exactly matches a `secrets.*` reference in CI,
  and no secret is ever printed.
- Give the user a single-line command to run it in their own terminal, e.g.
  `bash scripts/setup-stripe.sh`. Afterwards, verify with `env_keys` that the
  expected variables are set.
- If it's a repeatable setup path the user wants to keep, link it from the
  README so the next person runs the script instead of asking an AI.
