# Extensions

Short reference for each extension. The header comment of each file has the
full design notes. Configuration files are described in
[configuration.md](configuration.md).

> The safety extensions are best-effort guards that parse shell commands. They
> are **not a sandbox**: a script or program that reads or writes files itself
> (`node -e`, `python`, `make`, npm scripts) is not inspected. Run untrusted
> work in a container or VM.

## Safety

### dangerous-command-guard

Asks before destructive bash commands, and only then. Commands are lexed into
real argv tokens, so `rg 'rm -rf' docs/` or a commit message containing
"shutdown" don't trigger it, while `sh -c "..."`, `eval`, `$(...)`, backticks and
heredocs fed to a shell are analyzed recursively.

- Always asks: `sudo`/`su`/`doas`, disk tools (`mkfs`, `fdisk`, `shred`, `dd of=`),
  force-push (`--force-with-lease`/`--force-if-includes` to a non-protected
  branch passes the guard; `git-safety` still asks for every push),
  `curl`/`wget` piped into a shell (`curl ... | sh`; not `sh -c "$(curl ...)"` or
  `bash <(curl ...)`), environment piped to the network, private keys or cloud
  credentials passed as arguments to common readers (`cat`, `less`, `head`,
  `tail`, `cp`, `xxd`, ...) or network tools (`curl`, `scp`, `nc`, ...; other
  commands such as `grep`, `awk`, `base64` and `< file` redirects are not
  checked), printing env values (`env`, `printenv SECRET`),
  destructive SQL, shutdown/reboot, `git reset --hard` / `git clean -f`, writes
  into system directories.
- Recursive/forced deletes (`rm -rf`, `find -delete`) and `chmod 777` are silent
  only when every target provably resolves inside a temp dir (or a root from
  `PI_GUARD_ROOTS`); everything else asks. `rm -rf node_modules` asks by default;
  set `PI_GUARD_CONTAIN_CWD=1` to treat the session cwd/repo as safe too.
  Paths are checked as written: symlinks are not resolved, so a link inside a
  temp dir that points elsewhere counts as "inside". `rm -rf /tmp` asks, but
  `find /tmp -delete` (the temp root itself as search root) is silent.
- Delete targets the parser cannot resolve (`~`, `.`, `..`, `*`, an unknown
  `$VAR`, `xargs rm -rf`) are blocked without a prompt; the agent is
  told to retry with literal paths.
- Without a UI (print mode, subagents) a command that would ask is blocked.
- Commands: `/guard-status`, `/guard-toggle`, `/guard-explain <cmd>` (dry run),
  `/guard-forget` (clear "don't ask again" approvals), `/safety-history`.
- Tests: `node extensions/dangerous-command-guard/test.mjs` (run by `npm test`).

### git-safety

Asks before switching branches, history rewrites (`commit --amend`, `rebase`,
`branch -D`), commit-creating commands (`merge`, `cherry-pick`, `revert`, `am`),
worktree discards (`restore`, `checkout -- <paths>`), every `git push` and
`gh pr merge`. Pushes to `main`/`master` are always blocked. Plain `git commit` is
not gated - leave that to your own instructions.

If your typed prompt explicitly asks for it ("push", "open a PR", "... on a
feature branch"), pushes to non-main branches and creating a new branch
(`switch -c`, `checkout -b`) run without the dialog for that run; a notification
shows instead. Negated requests ("don't push", "no PR") don't count, only
interactive input counts (not the model or other extensions), and the next prompt
resets it. Everything else keeps its dialog. Uses the guard's lexer, so
`git -C dir ...`, chains and `bash -c` are seen. Needs `dangerous-command-guard/` on disk (imports its
analysis), but not the guard extension itself enabled.

### protected-paths

- Secret files (`.env`, `.env.local`, ... but not `.env.example`, pi's
  `auth.json`, private keys in `~/.ssh`, `~/.aws/credentials`, `.netrc`): `read`/`grep` are blocked, `write`/`edit` ask, bash commands that
  mention or glob them ask, recursive searches ask when a search root actually
  contains a `.env*` file or pi's `auth.json`.
  `grep -R` and `rg -L` also walk symlinked dirs and files; `grep -r` and plain
  `rg` do not follow them. `$HOME` at the start of a search root is expanded;
  other variables are not (pattern-based, not a sandbox).
- The `grep` tool over a directory (or with no path) asks when the search root
  contains a `.env*` file (gitignored ones too) or pi's `auth.json` that its `glob`
  would include (blocked without UI); pass `glob: "!.env*"` to skip `.env*` files.
- Tool `env_keys`: lists the variable names in a `.env` file and whether each is
  set, never the values.
- Command: `/protected-paths`.

### bash-watchdog

Gives every bash call without an explicit `timeout` a default one (30 s plus any
`sleep N` / `timeout N` in the command), so a hung command can't block a session
or subagent forever. Adds a prompt guideline so the model knows about it.

## Workflow

### verify-gate

After the agent changed files (via `write`/`edit`) in a configured project, runs
that project's checks before the agent may finish. Passing checks add a short
note; failing checks give the agent up to `maxFixRounds` turns to fix them.
Interactive sessions only, unless the config sets `"headless": true` (then also
print, JSON and RPC mode and subagents). Inert until
`~/.pi/agent/verify-gate.json` lists projects (see
[configuration.md](configuration.md); the agent can add a project for you). Commands: `/verify`, `/verify status`, `/verify on|off`.

### handoff

`/handoff <goal>` writes a focused prompt for a new session from the current
conversation (instead of lossy compaction) and preselects a model and thinking
level for the next step. A footer hint suggests `/handoff` once the context
grows large. The model guide defaults to Anthropic Opus/Sonnet/Haiku and is
configurable in `~/.pi/agent/handoff.json`.

### path-instructions

Supports GitHub Copilot-style `.github/instructions/*.instructions.md` files
with an `applyTo` glob: the first time a tool touches a matching file, the
instruction file is appended to that tool result (once per session, size
capped). Commands: `/instructions`, `/instructions-reset`.

### plan-mode

Read-only planning mode from pi's examples: `/plan` or `Ctrl+Alt+P` toggles it,
write tools are disabled and bash is limited to read-only commands; numbered
plan steps are tracked during execution (`/todos`). This copy asks clarifying
questions before finalizing a plan and uses `web_search`/`fetch_content` (from
`pi-web-access`) for research.

### questionnaire

Tool for asking the user one or several multiple-choice questions (tabbed for
several). From pi's examples; this copy requires a `context` field (what you need
to know to answer, since the model's reasoning is not visible to you), shown above
the questions and kept in the transcript, and emits `herdr:blocked` events while
the dialog is open (no effect unless another extension listens for them).

### bookmark

`/bookmark [label]` labels the last assistant message for `/tree` navigation,
`/unbookmark` removes it. Unchanged from pi's examples.

### trim-tool-descriptions

Only useful with [`pi-hermes-memory`](https://www.npmjs.com/package/pi-hermes-memory):
its three memory tools repeat the same ~2 KB description, and the long
`skill_manage` description mostly repeats its own parameters and guidelines.
This shortens two of the memory tools and `skill_manage` in the provider request,
about 6,600 characters less per request. Does nothing without that package.
Exclude it if you don't use it.
