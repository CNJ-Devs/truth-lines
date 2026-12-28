# `review` — Independent White-Box Logic & Consistency Review

Load [White-Box Review](../references/whitebox-review.md), [Finding Evaluation](../references/finding-evaluation.md), [Review Runtime Contracts](../harness/review-runtime.md), and [Workspace & State-Root Contracts](../harness/workspace-state.md).

Goal: Run a fail-closed, snapshot-bound independent read-only review across all changed artifacts (code, schemas/configs, and normative docs/comments) to catch deep logic defects and bidirectional design/plan drift before opening or updating a PR.

## Workflow

1. **Verify Preconditions & Lock the Exact Snapshot**
   - If you intend to store disposable review scratch under in-repo `.truth-lines/runtime/` in a zero-config repository that lacks `.truth-lines/`, establish tracked `.truth-lines/.gitignore` (from [`truth-lines.gitignore`](../assets/templates/truth-lines.gitignore)) **before** running gates and locking fingerprints; otherwise keep review bookkeeping session-only per [Workspace & State-Root Contracts §4](../harness/workspace-state.md#4-ephemeral-workspace-prep--runtime-retention--retirement).
   - Confirm applicable deterministic verification gates (e.g., `trust-gates verify` or repository test/lint/build checks) are **green** on the current tree, and applicable black-box acceptance checks pass per [Review Runtime §3](../harness/review-runtime.md#3-mandatory-re-green-precondition-fix--verify--re-review). If gates are red, fix them before starting review.
   - Gather the primary review inputs:
     - **Original confirmed basis** (raw Functional Spec / Tech Plan / UI-UX Anchor / Issue / task agreement + any explicit revisions and decision index — never substitute a PR description or summary).
     - **Stated goal, threat model, and explicit non-goals**.
   - Run [`resolve-state.mjs`](../scripts/resolve-state.mjs) read-only (`node <truth-lines-skill-dir>/scripts/resolve-state.mjs --repo <target> [--in-repo | --external] [--external-dir <dir>] [--remote <name>] [--prep-dir <dir>]`), passing `--prep-dir <dir>` whenever governing alignment materials live outside the active worktree's default `prep/` directory (which is automatically bound into `inputs_hash`). Confirm `state: "ready"` (fail closed on `broken`, `blocked`, or external `footprintLeaks` per [Workspace & State-Root Contracts §§1–3](../harness/workspace-state.md#1-unified-active-state-root-state-root--mode-precedence)), read the resolved `rules.md` + linked rule docs and canonical agent instructions, and capture `inputs_hash`.
   - Compute and record the exact pre-review repository snapshot fingerprint using a deterministic snapshot provider (default: [`snapshot-hash.mjs`](../scripts/snapshot-hash.mjs) via `node <truth-lines-skill-dir>/scripts/snapshot-hash.mjs --repo <target> --base <resolved-base-commit>` for committed branch/PR reviews, omitting `--base` only for working-tree-only reviews against `HEAD`, capturing `snapshot_hash`) alongside `inputs_hash` per [Review Runtime §2](../harness/review-runtime.md#2-exact-content-snapshot--governing-input-binding), and pause all edits until the reviewer returns.

2. **Invoke an Independent Read-Only Reviewer (Fail-Closed)**
   - Dispatch a fresh, read-only reviewer session — preferring a heterogeneous model/executor when available (e.g., an external multi-CLI review runner or host-native read-only subagent). Never silently substitute self-review if the reviewer fails or is unavailable.
   - Supply the base ref, exact scope boundary (goal, threat model, explicit non-goals), paths to the raw confirmed basis and repository rules, and (on Round 2+) prior finding dispositions with evidence.
   - Instruct the reviewer to inspect **all changed artifacts** across both tracks in [White-Box Review §3–§4](../references/whitebox-review.md#3-all-artifact-semantic-logic-lenses):
     - **All-artifact semantic logic** (code logic bugs + non-code doc/comment factual truth and config/rule soundness), and
     - **Bidirectional basis ↔ deliverable consistency & repair-drift check** (`Conforms / Staged / Discretion / Deviation / Uncertain`),
     reporting **In-Scope** vs. **Out-of-Scope** findings separately under [White-Box Review §1](../references/whitebox-review.md#1-goal--threat-model-scoping-no-arbitrary-round-caps).
   - Upon return, verify both the repository snapshot and governing inputs are still unchanged using the **same providers, mode flags, and base ref** used before dispatch: with `snapshot-hash.mjs`, run `--verify-hash <snapshot_hash>` (requiring exit `0` and `matched: true`), and with `resolve-state.mjs`, run `--verify-inputs-hash <inputs_hash>` (requiring exit `0`, `state: "ready"`, and `matched: true`). Treat exit `2` (`snapshot_changed` / `inputs_changed`), any non-zero error, or missing output as invalid/blocked — never pass another tool's hash into `--verify-hash` or `--verify-inputs-hash`, and re-check per [Review Runtime §2](../harness/review-runtime.md#2-exact-content-snapshot--governing-input-binding).

3. **Evaluate Every Finding Before Touching Code**
   - Follow [`evaluate`](evaluate.md) to classify every reported finding along all four axes and dispositions defined in [Finding Evaluation §2](../references/finding-evaluation.md#2-four-axis-pre-repair-assessment) (`fix`, `decline`, `defer`, `await decision`).
   - When applying authorized `fix` repairs, preserve locked design and scan the full diff for same-class siblings; carry recorded `decline` counterevidence into subsequent rounds so settled non-issues are not re-litigated; leave `defer` debt out of the active diff; stop dependent edits and escalate any `await decision` item or `Deviation` to the human owner.

4. **Mandatory Re-Green Gate Before Re-Review**
   - After any repair edit, **re-run deterministic verification gates to green** (plus any affected black-box acceptance cases if behavior/UI changed) before starting the next review round per [Review Runtime §3](../harness/review-runtime.md#3-mandatory-re-green-precondition-fix--verify--re-review).
   - Run the next review round on the new green snapshot using the full-baseline vs. focused re-review scope rules in [White-Box Review §2](../references/whitebox-review.md#2-multi-round-convergence-discipline).
   - Apply the full stall / plateau and recurring-variant escalation rules in [White-Box Review §1](../references/whitebox-review.md#1-goal--threat-model-scoping-no-arbitrary-round-caps).
   - For high-stakes changes after scoped convergence, optionally run one final pure blind discovery pass per [White-Box Review §2](../references/whitebox-review.md#2-multi-round-convergence-discipline).

5. **Close With a Compact Handoff Summary**
   - Declare review complete only when the **same final exact snapshot** holds both green deterministic verification and an independent pass with zero unresolved in-scope defects or unconfirmed deviations.
   - Emit a concise summary modeled on [review-handoff.md](../assets/templates/review-handoff.md) (for either a completed pass or a blocked escalation) covering: status, final `snapshot_hash`, basis conformance verdict, resolved in-scope fixes, declined/deferred findings with reasons, consequential discretion or open decisions, and any real code-logic bugs caught by review that should be hardened into permanent deterministic gates (e.g., via `trust-gates harden` or the repository's test suite).
