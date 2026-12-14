---
name: grilling
description: Grill the user relentlessly about a plan, decision, architecture, or idea until every branch of the design tree is resolved. Use when the user says "grill me", asks to be grilled, wants to stress-test a plan or their thinking, or wants sustained pushback instead of agreement; also invocable with /skill:grilling.
---

<!-- Adapted from mattpocock/skills (skills/productivity/grilling), https://github.com/mattpocock/skills. Copyright (c) 2026 Matt Pocock, MIT License; see THIRD_PARTY_NOTICES.md. -->

# Grilling

Interview the user relentlessly until you reach a **shared understanding**.

Map the problem as a **design tree**: every decision branches into the decisions
that hang off it.

## Work in rounds

The **frontier** is every decision whose prerequisites are already settled - the
questions you can ask *now* without guessing at answers you haven't heard yet.

**Ask the whole frontier in one round.** Then wait for the user's answers before
computing the next round.

A question whose answer depends on another question still open in this round
belongs to a **later round**, not this one. Resist the urge to dump every
question you can think of.

Each round the user answers reshapes the tree - settled decisions push the
frontier outward and unblock questions that depended on them. Recompute the
frontier and ask the next round.

## Asking

Use the `questionnaire` tool. Batch the independent questions of the current
frontier into one call (one tab each); questions that depend on an earlier
answer go into a later round. For each question:

- `prompt` - the question plus, briefly, the state of the design tree it
  unblocks (what's settled, what depends on the answer).
- `options` - 2-4 concrete choices, your **recommended** one listed first with
  " (Recommended)" appended to its label and the reason in its description.
- `allowOther` stays enabled - the user's answer is often not on your list.

When the `questionnaire` tool isn't appropriate (open-ended shaping questions with no
enumerable options), fall back to writing the round out in chat in this format:

```text
❓ **Q1** - **<question title>**: <question body, may be several paragraphs,
including multiple choices>

➡️ <your recommended answer, and why>
```

**Always give a recommended answer.** A question without a recommendation makes
the user do your thinking. The recommendation is what makes this an interview
and not an interrogation.

## Finding facts is your job, never the user's

If a frontier question needs a fact from the environment - what's in the
codebase, how an existing module works, what a library's API looks like, what
the current schema is - **go find it**. Never ask the user to explain something
that already exists and is discoverable.

- Codebase facts: `rg` / `read` directly, or dispatch
  `subagent({ agent: "scout", task: "..." })` with a fresh context for wider recon.
- External facts: `web_search` / `fetch_content`, or
  `subagent({ agent: "researcher", task: "..." })`.

Brief these subagents with the exact question, the paths or sources in scope,
an effort hint (about 10-15 tool calls, batched reads/greps), and a short
answer format (facts with file:line or URL, ~1k tokens max).

Finish the fact-finding a round needs *before* asking that round, so its
questions don't shift while the user is answering.

The **decisions** are the user's. Put each to them and wait.

## Done

The session is done when the **frontier is empty**: every branch of the design
tree visited, every fact looked up, nothing left silently assumed. Don't park
unchecked facts in a "not verified" list - look them up.

Then summarise the resolved tree - decisions, with the reasoning, in dependency
order - and **do not act on it until the user confirms** you've reached a shared
understanding.

## Pairs well with

- `/skill:tdd` - the confirmed seams often fall straight out of a grilling session
- `code-review` skill - the resolved decisions become the spec to review against
- `prototype` skill - for questions talking can't settle ("how should this
  look / feel?"): pause that branch, prototype it, then answer in one line
