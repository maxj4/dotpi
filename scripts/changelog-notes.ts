// Print the CHANGELOG.md section for one version (used as GitHub release notes).
// usage: node --experimental-strip-types scripts/changelog-notes.ts <X.Y.Z>

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { changelogSection } from "./release-lib.ts";

const version = process.argv[2];
if (!version) {
  console.error("usage: changelog-notes.ts <X.Y.Z>");
  process.exit(1);
}
const changelog = readFileSync(fileURLToPath(new URL("../CHANGELOG.md", import.meta.url)), "utf8");
const notes = changelogSection(changelog, version);
if (!notes) {
  console.error(`CHANGELOG.md has no non-empty section for ${version}`);
  process.exit(1);
}
console.log(notes);
