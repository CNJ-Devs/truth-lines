Owns: Tool-neutral runtime contracts for white-box review — writer-vs-reviewer isolation, fail-closed execution, exact snapshot binding and invalidation, mandatory re-green gate precondition, repository rule extension hooks, and untracked alignment workspace boundaries.
Excludes: Pre-code sizing and provenance methodology (see basis-practice.md), audit rubrics (see logic-closure-audit.md), review lenses and scoping rules (see whitebox-review.md), and finding evaluation rules (see finding-evaluation.md).
Recheck when: Changing reviewer isolation guarantees, snapshot invalidation semantics, re-green gate ordering, or repository-extension discovery boundaries.

# Review Runtime & Isolation Contracts

Methodology alone fails if the author grades their own homework, edits files underneath an active review, or re-runs review on broken code. These runtime contracts keep execution fail-closed while remaining completely neutral to specific hosts, executors, and gate runners.

## 1. Writer-vs-Reviewer Separation (Fail-Closed)

- **Single writer**: The active implementation session owns all edits to the repository.
- **Independent read-only reviewer**: Delegate white-box review to an isolated, fresh-context, read-only reviewer session (preferring a distinct model or independent execution profile when available).
- **Never fabricate a pass**: If the independent reviewer crashes, is unavailable, returns malformed output, or reports incomplete coverage, treat the run as **incomplete / blocked** — never as zero findings, and never silently substitute self-review as equivalent to independent review.

## 2. Exact Content-Snapshot Binding

Every review verdict binds exclusively to the exact repository snapshot inspected (base commit, current committed revision, staged changes, unstaged working-tree edits, and unignored untracked files belonging to the change) plus any out-of-snapshot inputs that govern conformance or rule evaluation (ignored alignment basis documents and external rule files):

1. Capture the repository snapshot fingerprint — and record the exact paths plus immutable revisions or content digests (e.g., SHA-256) of any out-of-snapshot basis or rule inputs — immediately **before** invoking the independent reviewer, and pause writer edits until the reviewer returns.
2. Recompute the repository snapshot fingerprint and verify that recorded out-of-snapshot basis/rule inputs remain unchanged immediately **after** the reviewer returns.
3. **Invalidate on any change**: If any tracked or unignored untracked repository content changed during or after review — or if any recorded out-of-snapshot basis or rule input changed — the prior pass is stale; never transfer an earlier pass to unseen edits. If no valid full baseline review completed on an unmutated snapshot, re-run a **full-scope review**; once a valid full baseline exists, run a focused re-review covering repairs, their regression blast radius, and every artifact changed since the prior reviewed snapshot.
4. Keep scratch artifacts and disposable reviewer logs strictly in an ignored or external temporary location (never as unignored untracked files inside the repository) so review bookkeeping never pollutes the target snapshot.

## 3. Mandatory Re-Green Precondition (Fix → Verify → Re-Review)

Never waste a review round on broken code, and never allow a review fix to regress verified behavior:

1. **Before Round 1**: Confirm applicable deterministic verification gates (tests, typechecks, linters, locked per-change gates) are **green** on the exact snapshot, and applicable black-box acceptance checks pass when behavior changed.
2. **After every repair round**: After evaluating findings per [Finding Evaluation](../references/finding-evaluation.md) and applying authorized in-scope fixes, **re-run deterministic verification gates to green** (plus any affected black-box acceptance cases if external behavior or UI changed) **before** launching the next review round.
3. **Final convergence**: A change is review-complete only when **both** deterministic verification and independent white-box review pass on the **same final exact snapshot**.

## 4. Repository-Local Rule Extensions & Non-Overreach

- **Optional auto-discovery**: Before aligning, auditing, or reviewing, read the target repository's canonical agent instructions (e.g., `AGENTS.md`), active coding/architecture guidelines, and an optional project rule-extension file at `.truth-lines/rules.md` (or `<ext-dir>/rules.md` when using an external alignment workspace); if no extension file exists, skip it silently with zero configuration required. When an ignored or external rule file governs a review, record its path and revision or content digest under §2 so mid-review rule edits invalidate stale verdicts.
- **Explicit-override precedence**: Project extension rules layer on top of universal methodology. Overriding a default preference or progressive alignment threshold requires an explicit override statement naming what is overridden and why; an undeclared contradiction is a rule conflict to resolve, not a silent override.
- **Non-overridable safety floors**: Repository-local extensions must never disable writer-vs-reviewer isolation, skip exact content-snapshot binding and invalidation on change, bypass the mandatory deterministic re-green precondition before review, or permit shipping with unresolved blocking defects.
- **Non-overreach**: Treat team-level PR policies, cloud bot workflows, branch protection, and deployment approvals as strictly owned by the adopting repository and team — never hardcode or override them from universal review rules.

## 5. Untracked Alignment Workspace & Retention Boundary

- Keep pre-code alignment materials (Functional Spec, Tech Plan, UI/UX Anchor, and optional decision index) **outside version-control tracking** in an ignored local directory or an external workspace unless the adopting repository explicitly tracks specs by policy.
- Retain active alignment inputs and per-round finding dispositions throughout review so every round can reread the raw primary baseline directly without relying on compacted summaries; retire temporary files once the change lands.
