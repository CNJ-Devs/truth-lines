# `review` — Independent White-Box Logic & Consistency Review

Load [White-Box Review](../references/whitebox-review.md), [Finding Evaluation](../references/finding-evaluation.md), and [Review Runtime Contracts](../harness/review-runtime.md).

Goal: Run a fail-closed, snapshot-bound independent read-only review across all changed artifacts (code, schemas/configs, and normative docs/comments) to catch deep logic defects and bidirectional design/plan drift before opening or updating a PR.

## Workflow

1. **Verify Preconditions & Lock the Exact Snapshot**
   - Confirm applicable deterministic verification gates (e.g., `trust-gates verify` or repository test/lint/build checks) are **green** on the current tree, and applicable black-box acceptance checks pass per [Review Runtime §3](../harness/review-runtime.md#3-mandatory-re-green-precondition-fix--verify--re-review). If gates are red, fix them before starting review.
   - Gather the primary review inputs:
     - **Original confirmed basis** (raw Functional Spec / Tech Plan / UI-UX Anchor / Issue / task agreement + any explicit revisions and decision index — never substitute a PR description or summary).
     - **Stated goal, threat model, and explicit non-goals**.
     - **Target repository rules** per [Review Runtime §4](../harness/review-runtime.md#4-repository-local-rule-extensions--non-overreach).
   - Compute and record the exact pre-review snapshot fingerprint using a deterministic snapshot provider (default: [`snapshot-hash.mjs`](../scripts/snapshot-hash.mjs) via `node <truth-lines-skill-dir>/scripts/snapshot-hash.mjs --repo <target> --base <resolved-base-commit>` for committed branch/PR reviews, omitting `--base` only for working-tree-only reviews against `HEAD`, capturing `snapshot_hash`). Also record exact paths and immutable revisions or content digests (e.g., SHA-256) for any ignored alignment basis documents or external rule files per [Review Runtime §2](../harness/review-runtime.md#2-exact-content-snapshot-binding), and pause all edits until the reviewer returns.

2. **Invoke an Independent Read-Only Reviewer (Fail-Closed)**
   - Dispatch a fresh, read-only reviewer session — preferring a heterogeneous model/executor when available (e.g., an external multi-CLI review runner or host-native read-only subagent). Never silently substitute self-review if the reviewer fails or is unavailable.
   - Supply the base ref, exact scope boundary (goal, threat model, explicit non-goals), paths to the raw confirmed basis and repository rules, and (on Round 2+) prior finding dispositions with evidence.
   - Instruct the reviewer to inspect **all changed artifacts** across both tracks in [White-Box Review §3–§4](../references/whitebox-review.md#3-all-artifact-semantic-logic-lenses):
     - **All-artifact semantic logic** (code logic bugs + non-code doc/comment factual truth and config/rule soundness), and
     - **Bidirectional basis ↔ deliverable consistency & repair-drift check** (`Conforms / Staged / Discretion / Deviation / Uncertain`),
     reporting **In-Scope** vs. **Out-of-Scope** findings separately under [White-Box Review §1](../references/whitebox-review.md#1-goal--threat-model-scoping-no-arbitrary-round-caps).
   - Upon return, verify the snapshot is still unchanged using the **same snapshot provider and base ref** used before dispatch (with `snapshot-hash.mjs`, run `--verify-hash <hash>` and require exit `0` with structured `matched: true`; treat exit `2` (`snapshot_changed`), any non-zero error, or missing output as invalid/blocked — never pass another tool's hash into `snapshot-hash.mjs --verify-hash`), and confirm all recorded out-of-snapshot basis and rule inputs still match their pre-review revisions/digests.

3. **Evaluate Every Finding Before Touching Code**
   - Follow [`evaluate`](evaluate.md) to classify every reported finding along all four axes and dispositions defined in [Finding Evaluation §2](../references/finding-evaluation.md#2-four-axis-pre-repair-assessment) (`fix`, `decline`, `defer`, `await decision`).
   - When applying authorized `fix` repairs, preserve locked design and scan the full diff for same-class siblings; carry recorded `decline` counterevidence into subsequent rounds so settled non-issues are not re-litigated; leave `defer` debt out of the active diff; stop dependent edits and escalate any `await decision` item or `Deviation` to the human owner.

4. **Mandatory Re-Green Gate Before Re-Review**
   - After any repair edit, **re-run deterministic verification gates to green** (plus any affected black-box acceptance cases if behavior/UI changed) before starting the next review round per [Review Runtime §3](../harness/review-runtime.md#3-mandatory-re-green-precondition-fix--verify--re-review).
   - If Round 1 failed or was invalidated before a clean full baseline completed, re-run **full-scope review** on the new green snapshot; once a valid full baseline exists, run **Round 2+ Focused Re-Review** covering repairs, direct regressions, repair-induced drift, and every artifact changed since the prior reviewed snapshot while ignoring settled/declined non-issues.
   - Apply **stall / plateau escalation** per [White-Box Review §1](../references/whitebox-review.md#1-goal--threat-model-scoping-no-arbitrary-round-caps): never impose an arbitrary round cap on real in-scope defects, yet stop and escalate to the owner if identical findings repeat with zero substantive progress.
   - For high-stakes changes after scoped convergence, optionally run one final pure blind discovery pass per [White-Box Review §2](../references/whitebox-review.md#2-multi-round-convergence-discipline).

5. **Close With a Compact Handoff Summary**
   - Declare review complete only when the **same final exact snapshot** holds both green deterministic verification and an independent pass with zero unresolved in-scope defects or unconfirmed deviations.
   - Emit a concise summary modeled on [review-handoff.md](../assets/templates/review-handoff.md) (for either a completed pass or a blocked escalation) covering: status, final `snapshot_hash`, basis conformance verdict, resolved in-scope fixes, declined/deferred findings with reasons, consequential discretion or open decisions, and any real code-logic bugs caught by review that should be hardened into permanent deterministic gates (e.g., via `trust-gates harden` or the repository's test suite).
