# Benchmarks

Not part of the npm package. Two parts: the [context overhead](#context-overhead)
check is free and takes seconds, the [task benchmark](#task-benchmark) lets the
setups solve real tasks and costs API money.

Both compare these setups:

| Setup | What is loaded |
| --- | --- |
| `vanilla` | pi without any configuration |
| `package` | this package only, like `pi install npm:@maxj4/dotpi` |
| `full` | package, `dotfiles/` and the third-party packages and MCP server they list |
| `headless` | `full` without the parts that wait for a person (see [below](#headless-profile)) |

## Context overhead

How much each setup sends to the model before any work starts:

```bash
npm ci
npm run bench:context                                  # working tree
npm run bench:context -- --ref v0.3.0 --ref v0.4.0     # plus older versions (tag, branch or commit)
npm run bench:context -- --details                     # size of each prompt section and tool
```

It starts pi once per setup with a temporary home directory and a local fake
Anthropic endpoint, and measures the first request. It needs no API key and
doesn't touch `~/.pi`.

Other options: `--model <id>` (default: `defaultModel` in `dotfiles/settings.json`;
pi adapts the request to the model), `--json`, and `--update`.

Reading the numbers:

- Sizes are characters. `~tokens` is characters / 4, a rough estimate.
- They cover the first request only: no caching, no skill bodies, no tool results.
- Tools that are declared as deferred are left out, because the model doesn't see
  them until they are loaded.
- pi's version comes from `package-lock.json`. The third-party packages are not
  pinned in `dotfiles/`, so the first run installs their latest versions into
  `bench/.cache`, and later runs reuse them. `--update` gets the latest again. Every
  run uses the same versions for all refs, so older refs show what changed in this
  repo, not what the setup measured back then.

## Task benchmark

Runs each setup on real coding tasks in Docker with
[Harbor](https://github.com/harbor-framework/harbor), and grades the result with
hidden tests.

Needs Docker, `uv tool install harbor==0.31.0`, an `ANTHROPIC_API_KEY` in the
environment (and no `ANTHROPIC_BASE_URL`), and tasks in `bench/tasks/`.

```bash
bench/harbor/run.sh                     # everything in harbor/pilot.yaml, once
bench/harbor/run.sh -i <task>           # one task
bench/harbor/run.sh -k 3                # three runs per task and setup
bench/harbor/run.sh my-config.yaml      # other setups, refs, models or harnesses
npm run bench:report -- bench/jobs/*    # compare several jobs
```

`harbor/pilot.yaml` has commented examples for older versions of this setup and
for OpenCode. Compare `$/solved` first: it includes the cost of failed runs. With few
tasks, small differences in the number of solved tasks are noise.

Good to know:

- `verify-gate` is on for `headless` and `full` (type check and tests, only in
  projects with a `tsconfig.json`). Versions up to v0.4.0 can't run it headless, so
  with `ref: v0.4.0` or older it stays off.
- Use the `dotpi_agent` adapter for vanilla pi too, not Harbor's `pi` agent. Harbor's
  agent leaves out what subagents and cache warming cost.
- `run.sh` turns off Harbor's telemetry. If you call `harbor` directly, set
  `HARBOR_TELEMETRY=0`. `harbor upload` publishes results, including task code.

### Tasks

`bench/tasks` and `bench/jobs` are gitignored, because tasks can be based on
private code and this repo is public. Keep tasks in a private place; `bench/tasks`
may be a symlink.

A task is a real fix from a repo's history: the agent gets the state before it.

```text
bench/tasks/<name>/
  source.json             { "fix": "<commit>", "solution": ["src/a.ts"], "exclude": ["uploads"] }
  instruction.md          what the agent is asked to do
  task.toml               timeouts and resources
  environment/Dockerfile  unpacks repo.tar and installs dependencies
  solution/solve.sh       applies fix.patch
  tests/test.sh           writes {"reward": 0 or 1} to /logs/verifier/reward.json
```

`npm run bench:tasks -- <clone of that repo>` generates `repo.tar` (without git history)
and `fix.patch`. Then check that the task is fair: the real fix must score 1, doing
nothing must score 0.

```bash
HARBOR_TELEMETRY=0 harbor run -p bench/tasks -o bench/jobs -a oracle
HARBOR_TELEMETRY=0 harbor run -p bench/tasks -o bench/jobs -a nop
```

Test behavior, not the structure of your own fix, and state every requirement the
tests check in `instruction.md`.

## Headless profile

Nobody answers questions in a benchmark run, so `headless` removes the rules that
make the agent stop and wait: the sections "Implementation checkpoints",
"Clarification", "Questions and user input" and "Handoff hints" of
`APPEND_SYSTEM.md`, and the `questionnaire` extension. It adds no instructions of
its own, so this setup gets no hint that other harnesses lack. The list is in
`lib.ts`.
