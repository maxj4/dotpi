---
name: code-smells
description: Reference baseline of Fowler code smells used by the review skills. Not invoked directly - the code-review skill cites this file, and reviewer subagents can be told to read it. Read it when you need a concrete, named rubric for "is this code well-shaped?" instead of vague best-practice hand-waving.
disable-model-invocation: true
---

<!-- Adapted from mattpocock/skills (the Fowler smell baseline of the review skill), https://github.com/mattpocock/skills. Copyright (c) 2026 Matt Pocock, MIT License; see THIRD_PARTY_NOTICES.md. -->

# Code Smell Baseline

A fixed set of code smells (Fowler, _Refactoring_, ch. 3) that applies to any
review, **even when the repo documents no standards of its own**.

Three rules bind it:

1. **The repo overrides.** A documented repo standard (`CODING_STANDARDS.md`,
   `CONTRIBUTING.md`, `AGENTS.md`, `CLAUDE.md`, ADRs, existing dominant patterns)
   always wins. Where the repo endorses something this baseline would flag,
   suppress the smell.
2. **Always a judgement call.** Every entry here is a labelled heuristic
   ("possible Feature Envy"), never a hard violation. Documented-standard
   breaches can be hard findings; baseline smells never are.
3. **Skip anything tooling already enforces.** If pi-lens, the linter,
   the formatter, the type checker, or CI already catches it, do not spend
   review budget on it. Review is for what tools cannot see.

## The smells

Each reads _what it is_ -> _how to fix_. Match against the diff, not the whole
codebase.

- **Mysterious Name** - a function, variable, or type whose name doesn't reveal what it does or holds. -> rename it; if no honest name comes, the design's murky.
- **Duplicated Code** - the same logic shape appears in more than one hunk or file in the change. -> extract the shared shape, call it from both.
- **Long Function** - a function doing several things at several levels of abstraction at once. -> extract the steps until the outer function reads like a summary.
- **Feature Envy** - a method that reaches into another object's data more than its own. -> move the method onto the data it envies.
- **Data Clumps** - the same few fields or params keep travelling together (a type wanting to be born). -> bundle them into one type, pass that.
- **Primitive Obsession** - a primitive or string standing in for a domain concept that deserves its own type. -> give the concept its own small type.
- **Repeated Switches** - the same `switch`/`if`-cascade on the same type recurs across the change. -> replace with polymorphism, or one map both sites share.
- **Shotgun Surgery** - one logical change forces scattered edits across many files in the diff. -> gather what changes together into one module.
- **Divergent Change** - one file or module is edited for several unrelated reasons. -> split so each module changes for one reason.
- **Speculative Generality** - abstraction, parameters, config, or hooks added for needs the spec doesn't have. -> delete it; inline back until a real need shows.
- **Message Chains** - long `a.b().c().d()` navigation the caller shouldn't depend on. -> hide the walk behind one method on the first object.
- **Middle Man** - a class or function that mostly just delegates onward. -> cut it, call the real target direct.
- **Refused Bequest** - a subclass or implementer that ignores or overrides most of what it inherits. -> drop the inheritance, use composition.
- **Insider Trading** - two modules trading private details behind the interface's back. -> move the shared thing into one place, or introduce an explicit intermediary.
- **Loose Ends** - dead code, commented-out blocks, unused exports, or TODOs introduced by the diff itself. -> delete them; the diff is the wrong place to leave litter.

## Reporting

For each hit: **name the smell**, **quote the hunk** (file + line), and give the
one-line fix. Do not restate the smell definition back to the user.

If the diff is clean against the baseline, say so in one line - do not invent
findings to fill the report.
