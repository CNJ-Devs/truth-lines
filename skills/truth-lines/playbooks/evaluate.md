# `evaluate` — Stateless Four-Axis Finding Evaluation

Load [Finding Evaluation](../references/finding-evaluation.md).

Goal: Investigate review comments or findings from **any source** (an independent local reviewer, a human peer, or an external review tool on a PR) before editing code or docs — catching real bugs even when framed with a flawed explanation while refusing false positives and unauthorized scope creep.

## Workflow

1. **Treat Every Comment as an Unverified Claim**
   - Read each finding alongside primary sources across files (live implementation, runtime validators, schemas, callers, tests, version-control history, and the original confirmed task/plan basis).
   - Apply [Finding Evaluation §1](../references/finding-evaluation.md#1-core-epistemic-rules) (separating the underlying concern from the stated explanation) and check the traps in [Finding Evaluation §3](../references/finding-evaluation.md#3-common-assessment-traps).

2. **Score All Four Axes & Choose Disposition**
   - Evaluate every finding against all four axes and disposition rules in [Finding Evaluation §2](../references/finding-evaluation.md#2-four-axis-pre-repair-assessment) (`Technical Validity`, `Origin & Changed Impact`, `Independent Scope Judgment`, `Disposition`), recording the compact traceability entry from [Finding Evaluation §4](../references/finding-evaluation.md#4-compact-traceability-record).

3. **Act Only Under Evidence & Authority**
   - Present the finding-by-finding table and proposed dispositions clearly before making unapproved edits (or execute authorized in-scope `fix` items directly inside an approved repair loop).
   - After any `fix`, scan the diff for same-class siblings and re-verify deterministic gates before declaring the repair complete; never mutate code solely to appease a `decline`, absorb `defer` debt into the active diff, or proceed past an unresolved `await decision`.
