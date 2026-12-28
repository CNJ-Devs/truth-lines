# `align` — Prepare & Converge Pre-Code Basis *(Optional, Progressive)*

Load [Pre-Code Basis Practice](../references/basis-practice.md) and [Review Runtime Contracts](../harness/review-runtime.md).

Goal: Turn an ambiguous request or rough draft into a crisp, unambiguous pre-code baseline (scaled proportionately from 0 to 3 dimensions) so downstream implementation, deterministic gate derivation, and post-code white-box consistency review all share one authoritative truth.

## Workflow

1. **Size the Alignment Effort First**
   - Inspect the request and relevant live code/schemas read-only.
   - Inspect active repository rules per [Review Runtime §4](../harness/review-runtime.md#4-repository-local-rule-extensions--non-overreach) for any explicit override to progressive alignment thresholds before applying the default sizing table.
   - Apply the progressive sizing table in [Pre-Code Basis Practice §1](../references/basis-practice.md#1-progressive-sizing-when-to-prepare-which-dimension) (as adjusted by any explicit repository override):
     - If the task is a small, unambiguous fix or local refactor with no new product rules or architectural shifts, **skip creating alignment docs** and confirm scope directly from the existing task/issue.
     - Otherwise pick only the active dimension(s) needed — **Functional Specification**, **Tech Plan**, and/or **UI/UX Anchor** — combining them into one concise doc for medium changes or splitting them cleanly for complex changes.
   - Place any newly written alignment materials per [Review Runtime §5](../harness/review-runtime.md#5-untracked-alignment-workspace--retention-boundary) (e.g., `.ofidd/prep/` if the repo uses it, another ignored local folder, or an external workspace, unless the adopting repository explicitly tracks specs by policy).

2. **Converge Adversarially Without Inventing Rules**
   - Read live code, schemas, and callers directly before proposing technical paths or constraints.
   - Challenge hidden assumptions, unstated failure modes, and weak boundaries rather than rubber-stamping the initial request.
   - Maintain strict four-way separation (author proposal vs. verified current state vs. traceable owner decision vs. inferred analysis) per [Pre-Code Basis Practice §2](../references/basis-practice.md#2-adversarial-convergence--four-way-separation).
   - Make all four boundary buckets in [Pre-Code Basis Practice §3](../references/basis-practice.md#3-contract-freedom-and-boundary-taxonomy) explicit (`Locked Contracts & Technical Path`, `Implementation Discretion`, `Staged / Deferred Scope`, and `Explicit Non-Goals & Non-Guarantees`).

3. **Record Provenance Separately When Revisions Accumulate**
   - Keep the working basis document clean and directly readable for implementers and reviewers.
   - When non-trivial trade-offs or owner revisions occur across rounds, track them in a separate index modeled on [decision-index.md](../assets/templates/decision-index.md) rather than cluttering the basis document.

4. **Hand Off Cleanly**
   - Confirm the final basis and its exact file path(s) / version with the owner.
   - For complex or multi-rule designs, offer [`audit`](audit.md) next to run a two-stage logic-closure audit before coding.
   - Remind the downstream session (and any pre-code deterministic gate derivation step such as `trust-gates define`) to read the raw primary basis directly and escalate immediately if any locked rule proves inaccurate or blocked before implementation finishes.
