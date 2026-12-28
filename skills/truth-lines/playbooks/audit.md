# `audit` — Two-Stage No-Invention Logic-Closure Audit *(Optional, Pre-Code)*

Load [Logic-Closure Audit](../references/logic-closure-audit.md), [Pre-Code Basis Practice](../references/basis-practice.md), and [Workspace & State-Root Contracts](../harness/workspace-state.md).

Goal: Stress-test pre-code alignment materials (Functional Spec, Tech Plan, UI/UX Anchor, or any confirmed design draft) before coding to uncover missing rules, cross-dimension contradictions, and combinatorial logic deadlocks — asking the responsible owner on every unresolved gap without inventing rules.

## Workflow

1. **Ground Against Primary Sources & Live Code**
   - Run [`resolve-state.mjs`](../scripts/resolve-state.mjs) read-only (`node <truth-lines-skill-dir>/scripts/resolve-state.mjs --repo <target> [--in-repo | --external] [--external-dir <dir>] [--remote <name>] [--rule-doc <path>]...`) to confirm `state: "ready"` and discover any active `rules.md` (following any linked companion rule documents semantically, and passing `--rule-doc <path>` to validate split rule documents deterministically when present) per [Workspace & State-Root Contracts §3](../harness/workspace-state.md#3-repository-local-rule-extensions-rulesmd--non-overreach).
   - Read the complete primary alignment material(s) directly (never summaries), active repository rules, and the relevant live code, schemas, and callers.
   - Identify which dimension rubrics apply (Functional Spec, Tech Plan, UI/UX Anchor, and Cross-Dimension Consistency when 2+ dimensions are present).

2. **Run Stage 1 — Structural Completeness & Rule Inventory**
   - Audit every applicable rubric item in [Logic-Closure Audit §3](../references/logic-closure-audit.md#3-dimension-rubrics) and extract the source-anchored atomic rule and technical-decision inventory (`R-01` / `D-01`) per [Logic-Closure Audit §2](../references/logic-closure-audit.md#2-unified-two-stage-audit-engine).

3. **Run Stage 2 — Combinatorial Logic-Closure Reasoning**
   - Stress-test interacting rules across all combinatorial axes in [Logic-Closure Audit §2](../references/logic-closure-audit.md#2-unified-two-stage-audit-engine) and attempt to falsify every candidate counterexample (`J-01`, ...) against the full draft and live code before reporting it.
   - When 2+ dimensions exist, run the Cross-Dimension Consistency check in [Logic-Closure Audit §3.D](../references/logic-closure-audit.md#d-cross-dimension-consistency-check-when-2-dimensions-exist) so active dimensions never contradict each other or live system contracts.

4. **Escalate Gaps Without Inventing Rules**
   - Present only verified, concrete gaps and counterexamples grouped by severity (`Blocker / Logic Conflict`, `Missing Rule`, `Cross-Dimension Mismatch`, `Clarification`), naming exact source anchors and concrete options.
   - **Never** invent default product/architecture rules or silently edit the author's draft.
   - After the owner confirms revisions, synchronize the active basis (and separate [decision-index.md](../assets/templates/decision-index.md) when used), then re-check every rule and combination affected by the revision until no unresolved logic blockers remain.
