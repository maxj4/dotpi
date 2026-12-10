# Third-party notices

This package contains files derived from the projects below. Each is used under
the MIT License; the original copyright notice and license text are reproduced
here as that license requires.

## pi (earendil-works/pi)

Source: https://github.com/earendil-works/pi (`packages/coding-agent/examples/extensions/`)

Derived files:

- `extensions/bookmark.ts` (unchanged)
- `extensions/questionnaire.ts` (small change: emits `herdr:blocked` events)
- `extensions/plan-mode/` (`index.ts`, `utils.ts`, `README.md`; planning prompt adjusted)
- `extensions/handoff.ts` (extended: model recommendation, configurable model guide, context-size hint)
- `extensions/protected-paths.ts` (largely rewritten)

```
MIT License

Copyright (c) 2026 Earendil Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## mattpocock/skills

Source: https://github.com/mattpocock/skills

Adapted files:

- `skills/tdd/` (`SKILL.md`, `tests.md`, `mocking.md`), from `skills/engineering/tdd`
- `skills/grilling/SKILL.md`, from `skills/productivity/grilling`
- `skills/code-smells/SKILL.md`, from the Fowler smell baseline of the review skill
- `skills/diagnosing-bugs/` (`SKILL.md`, `scripts/hitl-loop.template.sh`), from `skills/engineering/diagnosing-bugs`
- `skills/wizard/` (`SKILL.md`, `template.sh`), from `skills/engineering/wizard`
- `skills/prototype/` (`SKILL.md`, `LOGIC.md`, `UI.md`), from `skills/engineering/prototype`
- `skills/retro/SKILL.md`, from `skills/engineering/retro`
- `skills/writing-for-agents/` (`SKILL.md`, `SKILL-MECHANICS.md`), from `skills/productivity/writing-for-agents`

```
MIT License

Copyright (c) 2026 Matt Pocock

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
