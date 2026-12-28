# AGENTS.md

## Documentation & Governance Rules (`ofidd`)

This repository follows [OFIDD](https://github.com/CNJ-Devs/ofidd). When writing changes, updating docs, comments, or code anchors, managing Issues, preparing PR evidence, or checking for drift, load and follow the `ofidd` skill as the sole authoritative rule source. If it is not installed locally, install it (e.g., `npx skills add CNJ-Devs/ofidd`) or read the canonical specification under `skills/ofidd/` at the link above.

## Verification Checks

Before opening or updating a PR—and after any subsequent edits before merge—run deterministic verification on final `HEAD` via the installed `trust-gates` runner:

- `node scripts/run-gates.mjs` (executes the verification gates and receipt path declared in `trust-gates.json`)
