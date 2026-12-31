# AGENTS.md

This repository is the canonical home of **`truth-lines`**, an independent Agent Skill for pre-code design/logic alignment and post-code white-box logic and consistency review (`skills/truth-lines/`).

## Documentation & Governance Rules (`ofidd`)

This repository follows [OFIDD](https://github.com/CNJ-Devs/ofidd). When writing changes, updating docs, comments, or code anchors, managing Issues, preparing PR evidence, or checking for drift, load and follow the `ofidd` skill as the sole authoritative rule source. If it is not installed locally, install it (e.g., `npx skills add CNJ-Devs/ofidd`) or read the canonical specification under `skills/ofidd/` at the link above.

## Self-Hosted White-Box Alignment & Review (`truth-lines`)

This repository is the canonical source of `truth-lines`. For pre-code alignment, logic-closure auditing, independent white-box review, and finding evaluation in this repository, load and follow [`skills/truth-lines/SKILL.md`](skills/truth-lines/SKILL.md) directly rather than an external installed copy.

## Repository Invariants

1. **Single-Owner Specs (One-Way DAG)**:
   - `skills/truth-lines/assets/templates/` owns optional lightweight templates (`*.md` and `truth-lines.gitignore`, zero relative outgoing links).
   - `skills/truth-lines/scripts/` owns zero-dependency Node >= 20 deterministic helpers (no rule prose).
   - `skills/truth-lines/references/*.md` owns pure, tool-, host-, stack-, and VCS-neutral methodology, linking only to `references/` or `assets/templates/` (never referencing `harness/`, `playbooks/`, `scripts/`, or specific external tools).
   - `skills/truth-lines/harness/*.md` owns vendor-, host-, and framework-neutral engineering runtime contracts (reviewer isolation, snapshot/input binding, re-green gate precondition, unified in-repo/external `<state-root>`, `rules.md` integrity, and `prep/`/`runtime/` boundaries), linking only to `harness/`, `references/`, or `assets/templates/`.
   - `skills/truth-lines/playbooks/*.md` owns thin execution workflows (`align`, `audit`, `review`, `evaluate`), linking only to `playbooks/`, `harness/`, `references/`, `assets/templates/`, or `scripts/` (acyclic, never linking upward to `SKILL.md` or duplicating rules from `references/` or `harness/`).
   - `skills/truth-lines/SKILL.md` is the self-contained top-level routing entrypoint (zero links outside `skills/truth-lines/`).
2. **Portable Self-Contained Skill**: `skills/truth-lines/` (including `skills/truth-lines/scripts/`) is distributed directly to downstream repositories without running `npm install`, so files under `skills/truth-lines/` must use only Node >= 20 built-ins and must not depend on this repository's `.ofidd/` files, `.trust-gates/` files, or root `package.json`. Root `package.json` `devDependencies` exist solely for this repository's local and CI verification scripts (`scripts/verify-hygiene.mjs`); runtime `dependencies` in root `package.json` are forbidden.
3. **Non-Overreach Boundary**: Keep `truth-lines` focused strictly on pre-code design/logic basis preparation and post-code local white-box logic/consistency review and finding evaluation. Do not add cloud PR bot polling, team approval state machines, or host-specific tool hacks.
4. **High-Level `README.md`**: Keep `README.md` concise and focused on purpose, boundaries, installation, and usage rather than mirroring internal rule files.

## Verification Checks

Before opening or updating a PR—and after any subsequent edits before merge—install verification devDependencies (`npm ci`) if needed, then run deterministic verification on final `HEAD` via the zero-copy `trust-gates` runner pinned in [`.trust-gates/config.json`](.trust-gates/config.json) (see [`.github/workflows/verify.yml`](.github/workflows/verify.yml) for CI parity):

- Clean-tree / CI parity run: `node <trust-gates-skill-dir>/scripts/run-gates.mjs --repo .` (or `npm run verify` via the pinned zero-copy package runner; executes the verification gates and receipt path declared in `.trust-gates/config.json`)
- Local pre-PR branch ratchet: `node <trust-gates-skill-dir>/scripts/run-gates.mjs --repo . --branch --base "$(git merge-base main HEAD)"` (checks committed branch weakening against `main` in addition to the clean-tree gates)
