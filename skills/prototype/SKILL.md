---
name: prototype
description: Build a throwaway prototype to answer a design question that talking can't settle - a clickable single-file HTML demo for logic / state models, or switchable UI variants for "what should this look like". Use when the user wants to sanity-check whether a state model or logic feels right, compare layouts, or explore what a UI should look like before building it.
---

<!-- Adapted from mattpocock/skills (skills/engineering/prototype), https://github.com/mattpocock/skills. Copyright (c) 2026 Matt Pocock, MIT License; see THIRD_PARTY_NOTICES.md. -->

# Prototype

A prototype is **throwaway code that answers a question**. The question decides
the shape.

## Pick a branch

Identify which question is being answered, from the user's prompt, the
surrounding code, or by asking (via `questionnaire`):

- **"Does this logic / state model feel right?"** -> read [LOGIC.md](LOGIC.md).
- **"What should this look like?"** -> read [UI.md](UI.md).

The two branches produce very different artifacts, so getting this wrong wastes
the whole prototype. If the question is genuinely ambiguous, ask.

## Rules that apply to both

1. **Throwaway from day one, and clearly marked as such.** Put the prototype
   close to where it will be used (next to the module or page it's for), but
   name it so a casual reader sees it's a prototype (e.g. `prototype` in the
   path or filename). For throwaway UI routes, follow the project's routing
   convention; don't invent a new top-level structure.
2. **Never on `main`, never in production.** Prototype code that touches the
   app lives on a non-main branch; UI variants and switchers are gated out of
   production builds. A logic demo is a standalone HTML file and needs no
   branch until the user wants to keep it.
3. **Trivial to run.** A UI prototype starts from one command in the project's
   task runner (`pnpm dev`, `npm run <name>`, ...); give the user that single
   line plus the URL. A logic demo is a single HTML file the user
   double-clicks.
4. **No persistence by default.** State lives in memory. If the question
   explicitly involves a database, use a scratch DB or local file named
   "PROTOTYPE, wipe me" - never a production or shared database.
5. **Skip the polish.** No tests, no error handling beyond what makes it
   runnable, no abstractions. The point is to learn something fast.
6. **Surface the state.** After every action (logic) or on every variant
   switch (UI), print or render the full relevant state so the user can see
   what changed.
7. **Capture the answer, then ask what to keep.** When done, state the verdict
   (the question and what it settled) in your summary, and fold any validated
   decision into the real code only as a normal, reviewed change. Then ask via
   `questionnaire`: keep the prototype on a prototype branch for reference
   (committed only once the user agrees), or delete it. Do neither without
   that answer.

## Pairs well with

- `grilling` skill - when a grilling question can't be answered by talking
  ("how should this feel?"), prototype it, then come back with a one-line
  answer
- `tdd` skill - for writing the real implementation once the prototype has
  settled the design
