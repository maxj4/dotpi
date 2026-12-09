import assert from "node:assert/strict";
import { changelogSection, nextVersion, rollChangelog, updateReadmePins } from "../scripts/release-lib.ts";

// nextVersion
assert.equal(nextVersion("0.1.1", "patch"), "0.1.2");
assert.equal(nextVersion("0.1.1", "minor"), "0.2.0");
assert.equal(nextVersion("0.1.1", "major"), "1.0.0");
assert.equal(nextVersion("0.1.1", "0.3.0"), "0.3.0");
for (const bad of ["0.1.1", "0.1.0", "1.0", "v1.0.0", "1.0.0-beta.1", "01.0.0", "minorr"]) {
  assert.throws(() => nextVersion("0.1.1", bad), bad);
}
assert.throws(() => nextVersion("x", "patch"));

// updateReadmePins: only exact install patterns, other versions untouched.
const readme = [
  "pi install npm:@maxj4/dotpi@0.1.1",
  "pi install git:github.com/maxj4/dotpi@v0.1.1`.",
  'install it with `pi install npm:@maxj4/dotpi@0.1.1`, and',
  '"source": "npm:@maxj4/dotpi@0.1.1",',
  "Node.js ≥ 0.1.1 and pi 0.1.1",
  "npm:@maxj4/dotpi@0.1.10",
  "npm:@maxj4/other@0.1.1",
].join("\n");
const pins = updateReadmePins(readme, "0.1.1", "0.1.2");
assert.equal(pins.count, 4);
assert.equal(
  pins.text,
  [
    "pi install npm:@maxj4/dotpi@0.1.2",
    "pi install git:github.com/maxj4/dotpi@v0.1.2`.",
    'install it with `pi install npm:@maxj4/dotpi@0.1.2`, and',
    '"source": "npm:@maxj4/dotpi@0.1.2",',
    "Node.js ≥ 0.1.1 and pi 0.1.1",
    "npm:@maxj4/dotpi@0.1.10",
    "npm:@maxj4/other@0.1.1",
  ].join("\n"),
);

// changelogSection / rollChangelog
const changelog = `# Changelog

## [Unreleased]

- Fixed a thing.
- Added another.

## [0.1.1] - 2026-12-08

Old notes.

## [0.1.0] - 2026-12-07

First.
`;
assert.equal(changelogSection(changelog, "Unreleased"), "- Fixed a thing.\n- Added another.");
assert.equal(changelogSection(changelog, "0.1.1"), "Old notes.");
assert.equal(changelogSection(changelog, "0.1.0"), "First.");
assert.equal(changelogSection(changelog, "0.1"), null);
assert.equal(changelogSection(changelog, "9.9.9"), null);

const rolled = rollChangelog(changelog, "0.1.2", "2026-12-20");
assert.equal(
  rolled,
  changelog.replace("## [Unreleased]\n", "## [Unreleased]\n\n## [0.1.2] - 2026-12-20\n"),
);
assert.equal(changelogSection(rolled, "Unreleased"), "");
assert.equal(changelogSection(rolled, "0.1.2"), "- Fixed a thing.\n- Added another.");
assert.equal(changelogSection(rolled, "0.1.1"), "Old notes.");

assert.throws(() => rollChangelog(rolled, "0.1.3", "2026-12-21"), /empty/);
assert.throws(() => rollChangelog(changelog, "0.1.1", "2026-12-21"), /already has a section/);
assert.throws(() => rollChangelog("# Changelog\n\n## [0.1.1] - x\n", "0.1.2", "d"), /no ## \[Unreleased\]/);

console.log("release helpers: all tests passed");
