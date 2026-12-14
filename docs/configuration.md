# Configuration

Most extensions need no configuration. The ones below read optional files from
pi's agent directory: `~/.pi/agent/` by default, or the directory set with
`PI_CODING_AGENT_DIR` / `pi --agent-dir`. An example of each file is in `dotfiles/`.

| Extension | Reads | Default without the file | Example |
| --- | --- | --- | --- |
| `verify-gate` | `~/.pi/agent/verify-gate.json` (path override: `PI_VERIFY_GATE_CONFIG`) | inert (no projects configured) | `dotfiles/verify-gate.example.json` |
| `handoff` | `~/.pi/agent/handoff.json` (path override: `PI_HANDOFF_CONFIG`) | built-in Anthropic model guide (Opus / Sonnet / Haiku) | `dotfiles/handoff.example.json` |
| `dangerous-command-guard` | env `PI_GUARD_ROOTS` (extra containment roots for forced deletes, `:`-separated), `PI_GUARD_CONTAIN_CWD=1` (session cwd/repo also counts as containment root) | containment roots are temp dirs only | - |
| `path-instructions` | `.github/instructions/*.instructions.md` in the current repo | inactive in repos without that folder | - |
| `protected-paths` | `.env*` files only to list their key names (`env_keys` tool); protects `auth.json` in `~/.pi/agent/` and in the agent directory | always on | - |

Copy an example to the agent directory without the `.example` part and edit it, then
run `/reload` in pi. For `verify-gate` you can also ask the agent, e.g. "add this
repo to `~/.pi/agent/verify-gate.json` with its typecheck and lint scripts"; the
file is read on every check, so no `/reload` is needed.

## Development

`npm install` installs the dev dependencies (pi's type definitions, TypeScript,
esbuild). `npm run typecheck` and `npm test` need no global pi install. Pi
installs git packages with `--omit=dev`, so these are never installed for users.
