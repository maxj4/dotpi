# Benchmarks

Not part of the npm package.

## Context overhead

How much each setup sends to the model before any work starts:

```bash
npm ci
npm run bench:context                                  # working tree
npm run bench:context -- --ref v0.3.0 --ref v0.4.0     # plus older versions (tag, branch or commit)
npm run bench:context -- --details                     # size of each prompt section and tool
```

It starts pi once per variant with a temporary home directory and a local fake
Anthropic endpoint, and measures the first request. It needs no API key and
doesn't touch `~/.pi`.

| Variant | What is loaded |
| --- | --- |
| `vanilla` | pi without any configuration |
| `package` | this package only, like `pi install npm:@maxj4/dotpi` |
| `full` | package, `dotfiles/` and the third-party packages and MCP server they list |
| `headless` | `full` without the parts that wait for a person (see below) |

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

## Headless profile

Nobody answers questions in a benchmark run, so `headless` removes the rules that
make the agent stop and wait: the sections "Implementation checkpoints",
"Clarification", "Questions and user input" and "Handoff hints" of
`APPEND_SYSTEM.md`, and the `questionnaire` extension. It adds no instructions of
its own, so this setup gets no hint that other harnesses lack. The list is in
`lib.ts`.
