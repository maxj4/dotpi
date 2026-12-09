// Pure helpers for scripts/release.ts and scripts/changelog-notes.ts.
// No I/O here so tests/release.test.ts can cover them directly.

export type Bump = "patch" | "minor" | "major";

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/** Next version for a bump keyword or an explicit X.Y.Z (must be greater). */
export function nextVersion(current: string, spec: string): string {
  const cur = parse(current);
  if (spec === "patch") return `${cur[0]}.${cur[1]}.${cur[2] + 1}`;
  if (spec === "minor") return `${cur[0]}.${cur[1] + 1}.0`;
  if (spec === "major") return `${cur[0] + 1}.0.0`;
  const next = parse(spec);
  if (compare(next, cur) <= 0) throw new Error(`version ${spec} must be greater than ${current}`);
  return spec;
}

function parse(v: string): [number, number, number] {
  const m = SEMVER.exec(v);
  if (!m) throw new Error(`not a plain X.Y.Z version: ${v}`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compare(a: number[], b: number[]): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Replace version pins of this package in README text. Only exact install
 * patterns are touched: `npm:@maxj4/dotpi@<old>` and `dotpi@v<old>`.
 */
export function updateReadmePins(readme: string, oldVersion: string, newVersion: string): { text: string; count: number } {
  const v = escape(oldVersion);
  const pattern = new RegExp(`(npm:@maxj4/dotpi@)${v}(?![\\w.-])|(github\\.com/maxj4/dotpi@v)${v}(?![\\w.-])`, "g");
  let count = 0;
  const text = readme.replace(pattern, (_m, npm: string | undefined, git: string | undefined) => {
    count++;
    return `${npm ?? git}${newVersion}`;
  });
  return { text, count };
}

const UNRELEASED = /^## \[Unreleased\][^\n]*\n/m;
const HEADING = /^## \[/m;

/** Body of a `## [name]` section (without heading), trimmed; null if absent. */
export function changelogSection(changelog: string, name: string): string | null {
  const heading = new RegExp(`^## \\[${escape(name)}\\][^\\n]*\\n`, "m");
  const m = heading.exec(changelog);
  if (!m) return null;
  const rest = changelog.slice(m.index + m[0].length);
  const next = HEADING.exec(rest);
  return (next ? rest.slice(0, next.index) : rest).trim();
}

/**
 * Turn `## [Unreleased]` into `## [version] - date` and add a fresh empty
 * `## [Unreleased]` above it. Throws if the section is missing or empty, or
 * the version already has a section.
 */
export function rollChangelog(changelog: string, version: string, date: string): string {
  if (changelogSection(changelog, version) !== null) throw new Error(`CHANGELOG.md already has a section for ${version}`);
  const body = changelogSection(changelog, "Unreleased");
  if (body === null) throw new Error("CHANGELOG.md has no ## [Unreleased] section");
  if (body === "") throw new Error("## [Unreleased] in CHANGELOG.md is empty; add the release notes there first");
  return changelog.replace(UNRELEASED, `## [Unreleased]\n\n## [${version}] - ${date}\n`);
}
