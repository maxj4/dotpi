<!-- Adapted from mattpocock/skills (skills/productivity/writing-for-agents/SKILL-MECHANICS.md), https://github.com/mattpocock/skills. Copyright (c) 2026 Matt Pocock, MIT License; see THIRD_PARTY_NOTICES.md. -->

# Skill mechanics (pi)

The skill-specific branch of [`writing-for-agents`](SKILL.md): what changes when the document is a skill (frontmatter, the invocation choice, and router skills). Everything else about writing it is the universal reference in `SKILL.md`.

## How pi loads skills

- Pi lists every model-invoked skill as `name` + `description` + file path in the system prompt (`<available_skills>`). The **description is the only index**: the agent decides from it alone whether to `read` the SKILL.md. Body text never helps discovery.
- `disable-model-invocation: true` removes the skill from that list. The user can still run it with `/skill:<name>`.
- Any document can point at a skill file **by path** ("read `<skills dir>/foo/SKILL.md`"), and the agent will read it, whether or not the skill is model-invoked. Relative paths inside a skill resolve against the skill's own directory.
- Skills shipped in this repo live in `skills/<name>/SKILL.md`; `skill_manage`-created skills live under `~/.pi/agent/pi-hermes-memory/skills/` (global) or `~/.pi/agent/projects-memory/<project>/skills/` (project). See pi's `docs/skills.md` for the full frontmatter reference.

## Invocation

Two choices, trading the two loads:

- A **model-invoked** skill keeps its description in the system prompt, so the agent can fire it autonomously. The user can still type `/skill:<name>`: model-invocation only ever adds agent discovery. The description is the skill's top-level context pointer, loaded on every turn: permanent context load in exchange for discoverability. A model-invoked skill whose content is all reference is also one home for shared reference. Mechanics: omit `disable-model-invocation`, and write a model-facing description carrying the trigger branches (the pointer-writing rules in `SKILL.md` apply in full).
- A **user-invoked** skill (`disable-model-invocation: true`) is hidden from the agent's skill list: zero context load, but it spends cognitive load: you are the index that must remember it exists. Its `description` becomes human-facing: a one-line summary, trigger lists stripped. Other documents can still reach it through an explicit path pointer.

Pick model-invocation only when the agent must reach the skill on its own, from the user's wording. If it only ever fires by hand or from another document's path pointer, make it user-invoked and pay no context load.

## Splitting by invocation

The invocation cut of splitting (the sequence cut lives in `SKILL.md`): split off a model-invoked skill when you have a distinct leading word that should trigger it on its own (a trigger word you actually use in your prompts). You pay context load for the new always-loaded description, so that independent reach has to be worth it.

## Router skills

When user-invoked skills multiply past what you can remember, that piled-up cognitive load is cured by a **router skill**: one user-invoked skill that names the others, their paths, and when to reach for each, so the human has one skill to remember instead of many. The README skill table plays the same role for humans.
