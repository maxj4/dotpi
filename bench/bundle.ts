// Write everything a container needs for one pi setup into a directory. Called by harbor/dotpi_agent.py.
//   node --experimental-strip-types bench/bundle.ts --profile headless --out <dir> --install-dir <dir in the container>
//     [--ref <git-ref>] [--anthropic-base-url <url>]
//
//   agent/             goes to ~/.pi/agent
//   verify-gate.json   goes there too, if the task is a TypeScript project ("@ROOT@" is the project path)
//   dotpi/             this package, only the parts that are published
//   packages/          package.json and lockfile of the third-party packages, for `npm ci`

import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { cache, checkoutRef, installThirdParty, PROFILES, type Profile, root, thirdPartyPackages, writeAgentDir } from "./setup.ts";

const { values } = parseArgs({
  options: {
    profile: { type: "string" },
    out: { type: "string" },
    "install-dir": { type: "string" },
    ref: { type: "string" },
    "anthropic-base-url": { type: "string" },
  },
});
const { out, "install-dir": installDir } = values;
const profile = values.profile as Profile;
if (!PROFILES.includes(profile) || !out || !installDir) {
  console.error(`bundle: needs --profile ${PROFILES.join("|")}, --out and --install-dir`);
  process.exit(1);
}

const tmp = mkdtempSync(join(tmpdir(), "dotpi-bundle-"));
try {
  const source = values.ref ? checkoutRef(values.ref, join(tmp, "ref")) : root;
  mkdirSync(out, { recursive: true });
  writeAgentDir(join(out, "agent"), {
    profile,
    source,
    installed: { dotpi: `${installDir}/dotpi`, packages: `${installDir}/packages/node_modules` },
    anthropicBaseUrl: values["anthropic-base-url"],
  });

  if (profile !== "vanilla") {
    for (const part of ["package.json", "extensions", "skills", "prompts", "themes"]) {
      if (existsSync(join(source, part))) cpSync(join(source, part), join(out, "dotpi", part), { recursive: true });
    }
  }
  if (profile === "headless" || profile === "full") {
    installThirdParty(thirdPartyPackages(source), false);
    mkdirSync(join(out, "packages"));
    for (const file of ["package.json", "package-lock.json"]) cpSync(join(cache, file), join(out, "packages", file));
    // In real use every project has its own checks; these are the ones any TypeScript project has.
    const checks = [
      { name: "types", command: "npx", args: ["--no-install", "tsc", "--noEmit"] },
      { name: "tests", command: "npm", args: ["test", "--if-present"] },
    ];
    const gate = { headless: true, projects: { "@ROOT@": { checks, ignore: [".md"] } } };
    writeFileSync(join(out, "verify-gate.json"), JSON.stringify(gate, null, 2));
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
