Owns: Tool-neutral review runtime contracts — writer-vs-reviewer isolation, fail-closed execution, exact content-snapshot and governing-input binding/invalidation, and mandatory re-green gate ordering.
Excludes: State-root layout, external zero-footprint mode, sandbox fallbacks, rules.md discovery/integrity/precedence, and prep/runtime retention boundaries (see workspace-state.md), pre-code sizing and provenance methodology (see ../references/basis-practice.md), audit rubrics (see ../references/logic-closure-audit.md), review lenses and scoping rules (see ../references/whitebox-review.md), and finding evaluation rules (see ../references/finding-evaluation.md).
Recheck when: Changing reviewer isolation guarantees, snapshot or governing-input invalidation semantics, or re-green gate ordering.

# Review Runtime & Isolation Contracts

Methodology alone fails if the author grades their own homework, edits files underneath an active review, or re-runs review on broken code. These runtime contracts keep execution fail-closed while remaining neutral to specific hosts, executors, and gate runners. For state-root layout, external zero-footprint mode, `rules.md` integrity, and `prep/`/`runtime/` boundaries, see [Workspace, State-Root & External Mode Contracts](workspace-state.md).

## 1. Writer-vs-Reviewer Separation (Fail-Closed)

- **Single writer**: The active implementation session owns all edits to the repository.
- **Independent read-only reviewer**: Delegate white-box review to an isolated, fresh-context, read-only reviewer session (preferring a distinct model or independent execution profile when available).
- **Never fabricate a pass**: If the independent reviewer crashes, is unavailable, returns malformed output, or reports incomplete coverage, treat the run as **incomplete / blocked** — never as zero findings, and never silently substitute self-review as equivalent to independent review.

## 2. Exact Content-Snapshot & Governing-Input Binding

Every review verdict binds exclusively to the exact repository snapshot inspected (base commit, current committed revision, staged changes, unstaged working-tree edits, and unignored untracked files belonging to the change) plus the governing out-of-snapshot inputs resolved under [Workspace, State-Root & External Mode Contracts](workspace-state.md) (untracked/external `prep/` alignment basis documents, external `rules.md` and its linked rule docs, and the explicit checked absence of optional rule paths):

1. Capture the repository snapshot fingerprint — and validate/record the complete governing state and out-of-snapshot input digest (active mode, exact paths plus SHA-256 digests of present governing `rules.md`/linked rule docs and alignment basis files, **plus the explicit checked absence** of optional rule paths) — immediately **before** invoking the independent reviewer, and pause writer edits until the reviewer returns.
2. Immediately **after** the reviewer returns, recompute both the repository snapshot fingerprint and the governing out-of-snapshot input digest (re-discovering optional rule paths and checking zero target-repo footprint in external mode) to verify every recorded digest and checked absence still matches.
3. **Invalidate on any change**: If any tracked or unignored untracked repository content changed during or after review — or if any governing basis or rule input changed, disappeared, newly appeared, or became invalid — the prior pass is stale; never transfer an earlier pass to unseen edits. Select full-scope vs. focused re-review scope per [White-Box Review §2](../references/whitebox-review.md#2-multi-round-convergence-discipline).
4. Keep scratch artifacts and disposable reviewer logs strictly inside the active worktree's `runtime/` directory — or session-only in memory in a zero-config in-repo repository without `.truth-lines/` — per [Workspace, State-Root & External Mode Contracts §4](workspace-state.md#4-ephemeral-workspace-prep--runtime-retention--retirement) (never as unignored untracked files inside the target repository, never creating `.truth-lines/` mid-review without pre-established `.truth-lines/.gitignore`, and with zero target-repository files in external mode) so review bookkeeping never pollutes the target snapshot.

## 3. Mandatory Re-Green Precondition (Fix → Verify → Re-Review)

Never waste a review round on broken code, and never allow a review fix to regress verified behavior:

1. **Before Round 1**: Confirm applicable deterministic verification gates (tests, typechecks, linters, locked per-change gates) are **green** on the exact snapshot, and applicable black-box acceptance checks pass when behavior changed.
2. **After every repair round**: After evaluating findings per [Finding Evaluation](../references/finding-evaluation.md) and applying authorized in-scope fixes, **re-run deterministic verification gates to green** (plus any affected black-box acceptance cases if external behavior or UI changed) **before** launching the next review round.
3. **Final convergence**: A change is review-complete only when **both** deterministic verification and independent white-box review pass on the **same final exact snapshot** and matching governing-input digest.
