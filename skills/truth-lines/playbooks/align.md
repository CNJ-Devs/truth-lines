# `align` — Prepare & Converge Pre-Code Basis *(Optional, Progressive)*

Load [Pre-Code Basis Practice](../references/basis-practice.md) and [Workspace & State-Root Contracts](../harness/workspace-state.md).

Goal: Turn an ambiguous request or rough draft into a crisp, unambiguous pre-code baseline (scaled proportionately from 0 to 3 dimensions) so downstream implementation, deterministic gate derivation, and post-code white-box consistency review all share one authoritative truth.

## Workflow

1. **Resolve Workspace State & Size the Alignment Effort First**
   - Inspect the request and relevant live code/schemas read-only.
   - Run [`resolve-state.mjs`](../scripts/resolve-state.mjs) read-only (`node <truth-lines-skill-dir>/scripts/resolve-state.mjs --repo <target> [--in-repo | --external] [--external-dir <dir>] [--remote <name>]`) to resolve the active `<state-root>` (in-repo `.truth-lines/` vs. zero-footprint external workspace), confirm `state: "ready"` (fail closed on `broken` or `blocked` per [Workspace & State-Root Contracts §§1–3](../harness/workspace-state.md#1-unified-active-state-root-state-root--mode-precedence)), and inspect any active `rules.md` for an explicit override to progressive alignment thresholds before applying the default sizing table.
   - Apply the progressive sizing table in [Pre-Code Basis Practice §1](../references/basis-practice.md#1-progressive-sizing-when-to-prepare-which-dimension) (as adjusted by any explicit repository override):
     - If the task is a small, unambiguous fix or local refactor with no new product rules or architectural shifts, **skip creating alignment docs** and confirm scope directly from the existing task/issue.
     - Otherwise pick only the active dimension(s) needed — **Functional Specification**, **Tech Plan**, and/or **UI/UX Anchor** — combining them into one concise doc for medium changes or splitting them cleanly for complex changes.
   - Place any newly written alignment materials inside the resolved active worktree's `prep/` directory per [Workspace & State-Root Contracts §4](../harness/workspace-state.md#4-ephemeral-workspace-prep--runtime-retention--retirement) (or the calling workflow's active `prep/` directory — e.g., `.ofidd/prep/` in-repo or its validated external `prep/` directory — keeping zero files in the target repository in external mode, and copying [`truth-lines.gitignore`](../assets/templates/truth-lines.gitignore) to `.truth-lines/.gitignore` before writing under `.truth-lines/prep/` in-repo unless the adopting repository explicitly tracks specs by policy).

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
