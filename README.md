# truth-lines

An independent agent skill for **pre-code design/logic alignment** and **post-code white-box review** — sharpening requirements and architecture into an unambiguous baseline before coding, then independently auditing code, configs, and docs for deep logic defects, design fidelity, and evidence-backed finding evaluation.

## Why `truth-lines`

Deterministic tests and black-box acceptance verify **observable outcomes** and scripted invariants, not **semantic architecture or full logic closure**. A change can pass every happy-path test while quietly swapping the agreed technical path, leaving combinatorial state/permission deadlocks for future stages, contradicting updated documentation, or introducing subtle concurrency and failure-handling bugs. `truth-lines` complements deterministic checks by guarding the white-box half: establishing clear lines before building, and independently verifying the finished work holds those lines afterward.

## What it does

- **`align` *(Pre-code, optional & progressive)*** — Decide how much upfront alignment a change actually needs (0, 1, 2, or 3 flexible dimensions: Functional Spec, Tech Plan, UI/UX Anchor), challenge hidden assumptions instead of rubber-stamping, separate locked contracts & future-extensibility invariants from implementation freedom and non-goals, and keep decision provenance in an optional separate index.
- **`audit` *(Pre-code, optional)*** — Run a two-stage, no-invention logic-closure audit across business behavior, technical architecture, UI state boundaries, and cross-dimension consistency — surfacing combinatorial deadlocks and escalating missing rules to the owner rather than inventing defaults.
- **`review` *(Post-code)*** — Run an independent, fail-closed, read-only white-box review bound to an exact working-tree snapshot. Checks all changed artifacts (code, schemas/configs, and normative docs/comments) for deep logic soundness and bidirectional fidelity against the raw confirmed baseline — isolating out-of-scope legacy debt, enforcing a mandatory deterministic re-green check after every repair, and emitting a compact handoff summary.
- **`evaluate` *(Anytime, stateless)*** — Apply a 4-axis verification protocol to review findings from any source (local reviewers, human peers, or external tools): treat comments as claims to verify against primary code and confirmed scope rather than blind orders to obey.

`truth-lines` works completely standalone in any repository with zero required configuration (`skills/truth-lines/` has zero third-party runtime dependencies; root `devDependencies` are used solely by this repository's verification scripts). It supports symmetrical in-repo state (`.truth-lines/` with optional tracked `rules.md` and `.truth-lines/.gitignore` ignoring `prep/` and `runtime/`) as well as zero-footprint external workspaces (`TRUTH_LINES_HOME` / `$XDG_CONFIG_HOME/truth-lines`, with linked-worktree isolation and zero files inside the target repository), composing cleanly with deterministic gate runners, governance frameworks, and optional heterogeneous multi-model executors. Cloud PR bot orchestration, background PR daemons, and team approval workflows stay outside `truth-lines`.

## Install

```sh
npx skills add CNJ-Devs/truth-lines
```

Or in Claude Code:

```text
/plugin marketplace add CNJ-Devs/truth-lines
/plugin install truth-lines@cnj-devs-truth-lines
```

## Usage

Ask your agent directly:

- *"Use truth-lines to align the scope, tech plan, and boundaries before we implement this feature."*
- *"Audit this functional spec and tech plan for logic deadlocks and missing rules with truth-lines."*
- *"Run an independent white-box review of my changes against the confirmed plan with truth-lines."*
- *"Evaluate these PR review comments with truth-lines before changing any code."*

## License

[MIT](LICENSE)
