# Security Policy

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub:
**Security → Report a vulnerability** on
[github.com/maxj4/dotpi](https://github.com/maxj4/dotpi/security/advisories/new).

Do not open a public issue for security problems. This includes ways around the
guard extensions (`protected-paths`, `dangerous-command-guard`, `git-safety`,
`plan-mode`), for example a command or tool call that reads a secret file
without a prompt.

## Supported versions

Only the latest published version of `@maxj4/dotpi` receives fixes.

## Scope

The guards are pattern-based safety nets, not a sandbox. Their documented limits
(see the header of each extension) are known and not treated as vulnerabilities,
but reports that show a realistic way around them are welcome.
