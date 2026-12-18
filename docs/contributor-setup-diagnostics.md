# Contributor Setup Diagnostics

Run from the repository root:

```bash
node scripts/diagnostics.mjs
node scripts/diagnostics.mjs --json
node scripts/diagnostics.mjs --no-retry
```

## What it checks
- Node.js >= 18 (normal path)
- npm availability
- git availability
- repository-root markers (`api/package.json`, `frontend/package.json`, `contracts`)
- env template presence (`.env.example` or `api/.env.example`)
- Docker availability (optional warning)

## Failure / retry / recovery
- **Failure:** script exits non-zero and prints per-check remediation.
- **Retry:** fix the reported prerequisite and rerun the same command. `--no-retry` suppresses retry text for CI/non-interactive use.
- **Authorization/path issues:** run from a complete checkout root; ensure tools are on `PATH`.
- **Rollback:** diagnostics are read-only; no repository state is mutated. If a local tool install caused issues, revert the install using your OS/package-manager rollback.

## Edge cases
- Docker missing is a warning only unless containerized deps are required.
- Missing env template is blocking because runtime config cannot be safely inferred.
- Use `--json` for machine-readable CI/comment bots.
