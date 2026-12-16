---
name: wiki
description: Maintain a project's LLM-written knowledge wiki in docs/wiki/ (index.md, log.md, interlinked pages). Use when the user asks to set up a wiki, ingest/file a source or answer into the wiki, query it, or lint/health-check it.
---

<!-- Pattern from Andrej Karpathy's "LLM Wiki" idea file, https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f. Own wording. -->

# Wiki

A wiki is a **compiled** knowledge base: you read each source once and fold it
into interlinked pages, so knowledge **compounds** instead of being re-derived
from raw files on every question. The user curates sources and asks questions;
you write and maintain every page.

The wiki holds domain and product knowledge: architecture decisions and their
reasons, research, cost analyses, how a flow works and why. How the agent should
work belongs in `AGENTS.md`, skills and memory.

## Layout

Default root `docs/wiki/` (the project's `SCHEMA.md` may name another):

- `SCHEMA.md`: scope, page categories and conventions for this wiki. Co-evolve
  it with the user; it overrides this skill's defaults.
- `index.md`: catalog, every page as `- [Title](pages/<slug>.md) - one-line summary`,
  grouped by category.
- `log.md`: append-only timeline, one entry per operation:
  `## [YYYY-MM-DD] <ingest|query|lint> | <title>`, then the pages touched.
- `raw/`: sources, immutable once filed. Web sources are saved as markdown with
  the URL and fetch date on top.
- `pages/<slug>.md`: kebab-case slugs, one entity or concept per page. Link with
  relative markdown links (`[Title](other-slug.md)`), so pages render on GitHub
  and in Obsidian. Cite sources as links into `../raw/`.

Content stays fit for a git repo: secrets, credentials and customer personal data
stay out; summarise behaviour instead.

## Setup

When the wiki root is missing: ask the user (questionnaire) for the wiki's scope
and starting categories, then create `SCHEMA.md`, an empty `index.md` and
`log.md`. Propose one pointer line for the project's `AGENTS.md`, e.g.
"Project knowledge: `docs/wiki/index.md`; read it before answering domain
questions, update it via the `wiki` skill", and add it once the user approves.

## Ingest

1. Read `SCHEMA.md` and `index.md`, then the source in full. File it into `raw/`.
2. Tell the user the key takeaways in a few bullets and what you plan to touch;
   take their steer on emphasis.
3. Write a source page, then update every existing page the source bears on and
   create pages for new entities or concepts it introduces.
4. Where the source contradicts a page, keep both claims, mark the passage
   `> **Contradiction:** ...` with both citations, and tell the user.
5. Update `index.md` and append the log entry.

Done when every page the source bears on is updated, each touched page is listed
in the log entry, and every page in `pages/` appears in `index.md`.

## Query

Read `index.md`, then the relevant pages; follow links before falling back to
`raw/`. Answer with links to the pages you used. When the answer is a synthesis
worth keeping (comparison, analysis, a new connection), offer to file it as a
page and run the index and log updates for it.

## Lint

Check the whole wiki and report findings as a list, grouped by type:

- contradictions between pages, and open `Contradiction` marks
- stale claims superseded by newer sources
- orphans: pages with no inbound link (`rg -o '\(([a-z0-9-]+)\.md\)' pages/`
  against `ls pages/`)
- concepts mentioned on several pages without their own page
- missing cross-references; index entries out of sync with `pages/`
- gaps worth a new source or web search, as suggested questions

Fix only what the user approves, then append a `lint` log entry.
