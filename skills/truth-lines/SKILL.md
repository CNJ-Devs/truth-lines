---
name: truth-lines
description: >-
  Independent white-box alignment and adversarial review for AI coding
  workflows: prepare proportionate pre-code design/logic bases (Functional
  Spec, Tech Plan, UI/UX Anchor), run two-stage no-invention logic-closure
  audits before coding, conduct fail-closed snapshot-bound independent
  white-box code/config/doc and bidirectional plan-consistency reviews after
  deterministic checks pass, and evaluate review findings from any source with
  4-axis anti-sycophancy verification.
---

# Truth Lines — White-Box Alignment & Independent Review

Guard the white-box half that black-box tests and deterministic gates alone cannot see: establish unambiguous design and logic lines before coding, then independently verify that code, schemas/configs, and normative docs remain logically sound and faithful to those lines without blind sycophancy or scope drift.

Works **completely standalone** in any repository with zero required configuration files — supporting both default in-repo state (`.truth-lines/`) and symmetrical zero-footprint external workspaces (`TRUTH_LINES_HOME` / `$XDG_CONFIG_HOME/truth-lines`) per [harness/workspace-state.md](harness/workspace-state.md) — and composes cleanly alongside deterministic gate runners and repository governance frameworks (including external-mode workflows with zero target-repository footprint). Cloud PR bot orchestration, background PR polling daemons, and team-level approval policies stay strictly outside `truth-lines`.

## Four Operating Principles

1. **Proportionate Pre-Code Clarity (Zero Bureaucracy)**: Scale upfront alignment to the change (0 new docs for clear small fixes; 1–3 flexible dimensions — Functional Spec, Tech Plan, UI/UX Anchor — for complex behavioral, architectural, or UI changes). Never invent missing product or architecture rules; escalate unresolved gaps and combinatorial logic deadlocks to the owner before coding.
2. **Independent, Snapshot-Bound White-Box Review**: Never grade your own homework. Run an isolated, read-only reviewer against an exact working-tree snapshot (fail-closed on crashes, missing coverage, or mid-review edits) across **all changed artifacts** — code logic, configs/schemas, and normative docs/comments — checking both semantic soundness and bidirectional fidelity to raw confirmed sources.
3. **Goal-Bounded Convergence & Re-Green Discipline**: Resolve every genuine in-scope defect regardless of round count (no arbitrary round caps; escalate on stall/plateau), strictly isolate out-of-scope legacy debt on touched files, and **always re-pass deterministic verification gates after any repair before starting the next review round**.
4. **Claims-Not-Orders Finding Evaluation**: Treat every review comment (local or external) as a claim to verify across primary sources along four axes — technical validity, origin/reachability, original scope, and disposition — separating the concern from the stated explanation so neither real bugs nor false positives slip through.

## Choose Your Mode

Load the matching playbook plus its linked runtime contract and methodology references:

| Mode | When to Use | Playbook |
| :--- | :--- | :--- |
| **`align`** *(Pre-code, optional)* | Decide alignment size (0–3 dimensions), challenge assumptions, and lock contracts, extensibility invariants, implementation freedom, and non-goals before coding | [playbooks/align.md](playbooks/align.md) |
| **`audit`** *(Pre-code, optional)* | Run a two-stage, no-invention combinatorial logic-closure audit on a Functional Spec, Tech Plan, UI/UX Anchor, or multi-dimension design before coding | [playbooks/audit.md](playbooks/audit.md) |
| **`review`** *(Post-code)* | Run fail-closed, snapshot-bound independent white-box logic and bidirectional consistency review after deterministic checks pass | [playbooks/review.md](playbooks/review.md) |
| **`evaluate`** *(Anytime, stateless)* | Verify review findings or PR comments from any source along 4 axes before changing code or docs | [playbooks/evaluate.md](playbooks/evaluate.md) |
